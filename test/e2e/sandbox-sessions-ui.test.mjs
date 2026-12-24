import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const publicRoot = fileURLToPath(new URL('../../public/', import.meta.url)).replace(/\/$/, '');

const FIELDS = {
  'thread/list': ['limit', 'cursor', 'sortKey', 'sortDirection'],
  'thread/read': ['threadId', 'includeTurns'],
  'thread/resume': ['threadId', 'excludeTurns'],
  'thread/turns/list': ['threadId', 'cursor', 'limit', 'itemsView', 'sortDirection'],
  'thread/items/list': ['threadId', 'turnId', 'cursor', 'limit', 'sortDirection'],
  'thread/start': ['cwd', 'model'],
  'thread/name/set': ['threadId', 'name'],
  'thread/archive': ['threadId'],
  'thread/unarchive': ['threadId'],
  'thread/delete': ['threadId'],
  'turn/start': ['threadId', 'input', 'model', 'effort', 'summary'],
  'turn/interrupt': ['threadId', 'turnId'],
  'model/list': [],
  'account/read': [],
  'account/rateLimits/read': [],
  'account/usage/read': [],
  'config/read': [],
};

const METHODS = {
  requests: Object.entries(FIELDS).map(([method, parameterNames]) => ({
    method,
    parameterNames,
    paramsSchema: {
      type: 'object',
      properties: Object.fromEntries(parameterNames.map((k) => [k, {}])),
    },
  })),
  notifications: [],
  serverRequests: [],
  serverNotifications: [],
};

async function startFixtureUiHarness(t) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://fixture');
      const target = path.resolve(publicRoot, url.pathname === '/' ? 'index.html' : `.${decodeURIComponent(url.pathname)}`);
      if (!target.startsWith(publicRoot + path.sep) && target !== path.join(publicRoot, 'index.html')) {
        throw new Error('path');
      }
      const bytes = await fs.readFile(target);
      const ext = path.extname(target);
      const ctype = ext === '.js'
        ? 'text/javascript'
        : ext === '.css'
          ? 'text/css'
          : ext === '.png'
            ? 'image/png'
            : ext === '.svg'
              ? 'image/svg+xml'
              : ext === '.json'
                ? 'application/json'
                : 'text/html';
      res.setHeader('content-type', ctype);
      res.end(bytes);
    } catch {
      res.statusCode = 404;
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const browser = await chromium.launch({
    executablePath: process.env.CWEB_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  t.after(() => browser.close());

  const makeThread = (id, name, { sandbox = null, cwd = `/fixture/workspaces/${id}`, updatedAt = 1794700000 } = {}) => ({
    id,
    name,
    cwd,
    createdAt: updatedAt - 100,
    updatedAt,
    status: { type: 'idle' },
    turns: [],
    ephemeral: false,
    ...(sandbox ? { sandbox } : {}),
  });

  const threads = new Map([
    ['user-cycle-1', makeThread('user-cycle-1', 'User', {
      sandbox: { mode: 'cycle', createdAt: 1794600000000, lastActiveAt: 1794700000000, idleMs: 86400000, expiresAt: 1794786400000 },
      cwd: '/root',
      updatedAt: 1794700200,
    })],
    ['sb-long-1', makeThread('sb-long-1', '这是一个超级超级长的日清沙箱会话标题用于验证省略号与徽标布局边界测试', {
      sandbox: { mode: 'ephemeral', createdAt: 1794600000000, lastActiveAt: 1794700100000, idleMs: 86400000, expiresAt: 1794786500000 },
      cwd: '/fixture/conversations/.sandbox/sandbox-long1',
      updatedAt: 1794700100,
    })],
    ['normal-1', makeThread('normal-1', '普通工作会话', { updatedAt: 1794700000 })],
  ]);
  const deletedRpcCalls = [];
  let seq = 0;
  const openPages = new Set();

  async function broadcast(type, payload) {
    const at = Date.now();
    for (const p of [...openPages]) {
      if (p.isClosed()) {
        openPages.delete(p);
        continue;
      }
      await p.evaluate(({ type, payload, at }) => {
        for (const es of window.__fixtureEvents || []) {
          if (!es.closed) es.onmessage?.({ data: JSON.stringify({ type, payload, at }) });
        }
      }, { type, payload, at });
    }
  }

  async function openPage({ viewport = { width: 1280, height: 800 }, lang = 'zh', lastThread = 'normal-1', mobile = false, query = '' } = {}) {
    const context = await browser.newContext({
      viewport,
      locale: lang === 'zh' ? 'zh-CN' : 'en-US',
      hasTouch: mobile,
      colorScheme: 'dark',
      isMobile: mobile,
      deviceScaleFactor: mobile ? 2 : 1,
    });
    t.after(() => context.close().catch(() => {}));
    await context.addInitScript(({ initialLang, initialLastThread }) => {
      localStorage.setItem('cweb_lang', initialLang);
      localStorage.setItem('cweb_theme', 'dark');
      if (initialLastThread) localStorage.setItem('cweb_last_thread', initialLastThread);
      window.__fixtureEvents = [];
      window.__toastHistory = [];
      document.addEventListener('DOMContentLoaded', () => {
        const reg = document.getElementById('toastRegion');
        if (reg) {
          new MutationObserver((recs) => {
            for (const r of recs) for (const n of r.addedNodes) window.__toastHistory.push(n.textContent);
          }).observe(reg, { childList: true });
        }
      });
      window.EventSource = class {
        static CLOSED = 2;
        constructor(url) {
          this.url = url;
          this.closed = false;
          this.readyState = 0;
          window.__fixtureEvents.push(this);
          setTimeout(() => {
            if (!this.closed) {
              this.readyState = 1;
              this.onmessage?.({
                data: JSON.stringify({
                  type: 'connected',
                  payload: { codexReady: true, runtimeBootId: 'fixture-boot', runtimeStartedAt: 1700000000000, pendingServerRequests: [], activePlans: [] },
                }),
              });
            }
          }, 30);
        }
        close() { this.closed = true; this.readyState = 2; }
        addEventListener() {}
        removeEventListener() {}
      };
    }, { initialLang: lang, initialLastThread: lastThread });

    const page = await context.newPage();
    openPages.add(page);
    page.on('close', () => openPages.delete(page));
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const collection = {
      id: 'c-demo',
      name: '测试集合',
      status: 'active',
      location: 'local',
      available: true,
      path: '/fixture/collections/c-demo',
      projectsPath: '/fixture/collections/c-demo/projects',
      projects: [{ id: 'p-demo', name: 'workspace', path: '/fixture/collections/c-demo/projects/workspace' }],
    };

    await page.route('**/api/**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      let payload = null;
      try { payload = req.postDataJSON(); } catch {}
      let body = {};
      if (url.pathname === '/api/session') body = { authenticated: true, authRequired: false };
      else if (url.pathname === '/api/meta') {
        body = {
          app: 'codex-app-server-web',
          version: 'fixture',
          status: 'ready',
          workspace: '/fixture/workspaces',
          runtime: { bootId: 'fixture-boot', startedAt: 1700000000000 },
          access: { profile: 'full' },
          control: { webWriteEnabled: true, autonomousMode: true },
          schema: { version: 'fixture', codexVersion: 'fixture', clientRequests: Object.keys(FIELDS).length, schemaDigest: 'fixture-digest' },
          capabilities: { experimentalApi: false, mcpAppsHost: false, fileUploads: { supported: true, sizeLimit: 50 * 1024 * 1024, maxConcurrent: 4 } },
          collection: url.searchParams.has('collection') ? collection : null,
        };
      } else if (url.pathname === '/api/methods') body = METHODS;
      else if (url.pathname === '/api/control') body = { control: { webWriteEnabled: true, autonomousMode: true } };
      else if (url.pathname === '/api/collections') {
        body = { root: '/fixture/collections', location: 'local', partial: false, capabilities: { supported: true }, locations: [{ id: 'local', root: '/fixture/local', available: true }], collections: [collection] };
      } else if (url.pathname === '/api/conversation-settings') body = { root: '/fixture/conversations' };
      else if (url.pathname === '/api/context-settings') body = { enabled: false, thresholdTokens: 200000 };
      else if (url.pathname === '/api/model-settings') body = { scopeKey: 'default', settings: { model: 'fixture-model', effort: 'high' }, scopes: {}, threads: {} };
      else if (url.pathname === '/api/external-auth') body = { codex: { authenticated: true, planType: 'pro' }, agy: { installed: true, authenticated: true }, models: [], usage: {}, capabilities: {} };
      else if (url.pathname === '/api/external-queue') body = { threadId: String(url.searchParams.get('threadId') || ''), queue: [] };
      else if (url.pathname === '/api/sandbox-sessions') {
        if (req.method() === 'POST' && payload?.action === 'create') {
          seq += 1;
          const id = `sb-created-${seq}`;
          const now = Date.now();
          const sb = { mode: 'ephemeral', createdAt: now, lastActiveAt: now, idleMs: 86400000, expiresAt: now + 86400000 };
          const next = makeThread(id, '新沙箱会话', { sandbox: sb, cwd: `/fixture/conversations/.sandbox/sandbox-${seq}`, updatedAt: Math.floor(now / 1000) });
          threads.set(id, next);
          body = { result: { thread: next } };
        } else {
          const sessions = {};
          for (const [tid, row] of threads) {
            if (row.sandbox) sessions[tid] = row.sandbox;
          }
          body = { sessions, idleMs: 86400000 };
        }
      } else if (url.pathname === '/api/rpc') {
        const method = payload?.method;
        const params = payload?.params || {};
        if (method === 'thread/list') {
          body = { result: { data: [...threads.values()] } };
        } else if (method === 'thread/read' || method === 'thread/resume') {
          const found = threads.get(params.threadId) || makeThread(params.threadId || 'normal-1', '会话');
          body = { result: { thread: found } };
        } else if (method === 'thread/turns/list') {
          const found = threads.get(params.threadId);
          body = { result: { data: found?.turns || [], nextCursor: null } };
        } else if (method === 'thread/delete') {
          deletedRpcCalls.push(String(params.threadId || ''));
          threads.delete(String(params.threadId || ''));
          body = { result: {} };
        } else if (method === 'model/list') {
          body = { result: { data: [{ id: 'fixture-model', model: 'fixture-model', displayName: 'Fixture model', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high' }] } };
        } else if (method === 'config/read') {
          body = { result: { config: { model: 'fixture-model', model_reasoning_effort: 'high' } } };
        } else if (method === 'account/read') {
          body = { result: { account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'pro' }, requiresOpenaiAuth: false } };
        } else {
          body = { result: {} };
        }
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });

    await page.goto(`${baseUrl}/${query}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.thread[data-thread-id]');
    return { page, pageErrors };
  }

  return { threads, deletedRpcCalls, makeThread, broadcast, openPage };
}

test('Desktop & Mobile UI: sandbox button layout, hourglass-only badges, no forbidden controls, SSE cycle/purge, scorched-earth delete', async (t) => {
  const h = await startFixtureUiHarness(t);

  // 1) Desktop zh: Home screen action row layout + create + long-title badge non-overlap + menu check + SSE cycle/purge + manual delete
  const { page, pageErrors } = await h.openPage({ viewport: { width: 1280, height: 800 }, lang: 'zh', lastThread: 'normal-1' });
  assert.equal(await page.locator('#headerSandboxBadge').isHidden(), true);
  assert.equal(await page.locator('#sidebar .new-chat-row').count(), 0);
  await page.click('#homeButton');
  await page.waitForSelector('#emptyState:not(.hidden) #newSandboxThread');
  const desktopRowBox = await page.evaluate(() => {
    const empty = document.querySelector('#emptyState').getBoundingClientRect();
    const nt = document.querySelector('#emptyNewThread').getBoundingClientRect();
    const st = document.querySelector('#newSandboxThread').getBoundingClientRect();
    return { empty, nt, st, overflow: document.documentElement.scrollWidth - window.innerWidth, text: document.querySelector('#newSandboxThread').textContent.trim() };
  });
  assert.equal(desktopRowBox.text, '日清沙箱');
  assert.ok(desktopRowBox.nt.height >= 42 && desktopRowBox.st.height >= 42);
  assert.ok(desktopRowBox.nt.right <= desktopRowBox.st.left + 1, 'home buttons must not overlap horizontally');
  assert.ok(desktopRowBox.st.right <= desktopRowBox.empty.right + 1, 'sandbox button must stay inside home view');
  assert.ok(desktopRowBox.overflow <= 1, 'desktop viewport must not scroll horizontally');

  await page.click('#newSandboxThread');
  await page.waitForSelector('#headerSandboxBadge:not(.hidden)');
  const zhHeaderText = (await page.locator('#headerSandboxBadge').textContent()).trim();
  assert.equal(zhHeaderText, '日清沙箱');
  assert.doesNotMatch(zhHeaderText, /24h/i);

  // Check hourglass-only sandbox badges on short ("User") and long titles without colliding with menu-wrap
  const longLayout = await page.evaluate(() => {
    const row = document.querySelector('.thread[data-thread-id="sb-long-1"]');
    const badge = row.querySelector('.thread-sandbox-badge');
    const menu = row.querySelector('.thread-menu-wrap');
    const rowBox = row.getBoundingClientRect();
    const badgeBox = badge.getBoundingClientRect();
    const menuBox = menu.getBoundingClientRect();
    const userRow = document.querySelector('.thread[data-thread-id="user-cycle-1"]');
    const userTitleText = userRow.querySelector('.thread-title-text').getBoundingClientRect();
    const userBadge = userRow.querySelector('.thread-sandbox-badge');
    const userBadgeBox = userBadge.getBoundingClientRect();
    return {
      text: badge.textContent.trim(),
      userText: userBadge.textContent.trim(),
      hasIcon: Boolean(badge.querySelector('.sandbox-hourglass-icon')),
      userHasIcon: Boolean(userBadge.querySelector('.sandbox-hourglass-icon')),
      badgeRight: badgeBox.right,
      menuLeft: menuBox.left,
      rowRight: rowBox.right,
      badgeWidth: badgeBox.width,
      badgeHeight: badgeBox.height,
      userGap: userBadgeBox.left - userTitleText.right,
    };
  });
  assert.equal(longLayout.text, '');
  assert.equal(longLayout.userText, '');
  assert.equal(longLayout.hasIcon, true);
  assert.equal(longLayout.userHasIcon, true);
  assert.ok(longLayout.badgeWidth >= 16 && longLayout.badgeWidth <= 24 && longLayout.badgeHeight >= 16);
  assert.ok(longLayout.userGap >= 0 && longLayout.userGap <= 10, `hourglass badge must sit right next to User title (gap=${longLayout.userGap})`);
  assert.ok(longLayout.badgeRight <= longLayout.menuLeft + 1, 'hourglass badge must not collide with ··· menu button');
  assert.ok(longLayout.badgeRight <= longLayout.rowRight + 1);

  // Check thread menu: NO "转为正式会话" and NO "立即结算"
  const longRow = page.locator('.thread[data-thread-id="sb-long-1"]');
  await longRow.locator('.thread-menu-button').click();
  const menuText = await longRow.locator('.thread-menu').textContent();
  assert.doesNotMatch(menuText, /转正|正式会话|立即结算|Convert to permanent|Settle now/i);

  // Click Delete in menu -> verifies scorched-earth sandbox confirmation wording & RPC delete
  await longRow.locator('.thread-menu-action.danger').click();
  await page.waitForSelector('.action-dialog');
  const dialogText = await page.locator('.action-dialog').textContent();
  assert.match(dialogText, /彻底删除日清沙箱会话/);
  await page.locator('.action-dialog button[type="submit"], .action-dialog .danger-button').first().click();
  await page.locator('.thread[data-thread-id="sb-long-1"]').waitFor({ state: 'detached' });
  assert.ok(h.deletedRpcCalls.includes('sb-long-1'));

  // Select cyclic User thread, then emit SSE sandboxSessionCycled -> switches cleanly and preserves sandbox badge
  await page.locator('.thread[data-thread-id="user-cycle-1"]').click();
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.currentThread?.id === 'user-cycle-1');
  const cycledReplacement = h.makeThread('user-cycle-2', 'User', {
    sandbox: { mode: 'cycle', createdAt: Date.now(), lastActiveAt: Date.now(), idleMs: 86400000, expiresAt: Date.now() + 86400000 },
    cwd: '/root',
    updatedAt: Math.floor(Date.now() / 1000) + 10,
  });
  h.threads.delete('user-cycle-1');
  h.threads.set('user-cycle-2', cycledReplacement);
  await h.broadcast('sandboxSessionCycled', { oldThreadId: 'user-cycle-1', newThreadId: 'user-cycle-2', thread: cycledReplacement });
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.currentThread?.id === 'user-cycle-2');
  assert.equal(await page.locator('.thread[data-thread-id="user-cycle-1"]').count(), 0);
  assert.equal(await page.locator('.thread[data-thread-id="user-cycle-2"] .thread-sandbox-badge').isVisible(), true);
  assert.equal(await page.locator('#headerSandboxBadge').isVisible(), true);

  // Emit SSE sandboxSessionPurged for background created thread -> disappears cleanly
  await h.broadcast('sandboxSessionPurged', { threadId: 'sb-created-1', manual: false });
  await page.locator('.thread[data-thread-id="sb-created-1"]').waitFor({ state: 'detached' });
  assert.deepEqual(pageErrors, []);

  // 2) Desktop en check: "Sandbox" fits cleanly on Home screen & header badge
  const { page: enPage, pageErrors: enErrors } = await h.openPage({ viewport: { width: 1024, height: 768 }, lang: 'en', lastThread: 'user-cycle-2' });
  const enHeaderLabel = (await enPage.locator('#headerSandboxBadge').textContent()).trim();
  assert.equal(enHeaderLabel, 'Sandbox');
  assert.doesNotMatch(enHeaderLabel, /24h/i);
  await enPage.click('#homeButton');
  await enPage.waitForSelector('#emptyState:not(.hidden) #newSandboxThread');
  const enLayout = await enPage.evaluate(() => {
    const empty = document.querySelector('#emptyState').getBoundingClientRect();
    const nt = document.querySelector('#emptyNewThread').getBoundingClientRect();
    const st = document.querySelector('#newSandboxThread').getBoundingClientRect();
    return { empty, nt, st, label: document.querySelector('#newSandboxThread').textContent.trim() };
  });
  assert.equal(enLayout.label, 'Sandbox');
  assert.ok(enLayout.nt.right <= enLayout.st.left + 1);
  assert.ok(enLayout.st.right <= enLayout.empty.right + 1);
  assert.deepEqual(enErrors, []);

  // 3) Mobile 390x844 check: Home actions & drawer fit cleanly with zero horizontal overflow
  const { page: mobPage, pageErrors: mobErrors } = await h.openPage({ viewport: { width: 390, height: 844 }, lang: 'zh', lastThread: 'user-cycle-2', mobile: true });
  await mobPage.waitForSelector('#headerSandboxBadge:not(.hidden)');
  await mobPage.click('#menuToggle');
  await mobPage.waitForSelector('#sidebar.open');
  await mobPage.waitForTimeout(220);
  await mobPage.click('#homeButton');
  await mobPage.waitForSelector('#emptyState:not(.hidden) #newSandboxThread');
  const mobMetrics = await mobPage.evaluate(() => {
    const empty = document.querySelector('#emptyState').getBoundingClientRect();
    const st = document.querySelector('#newSandboxThread').getBoundingClientRect();
    return { empty, st, docOverflow: document.documentElement.scrollWidth - window.innerWidth };
  });
  assert.ok(mobMetrics.docOverflow <= 1, `mobile scrollWidth overflow: ${mobMetrics.docOverflow}`);
  assert.ok(mobMetrics.st.height >= 42 && mobMetrics.st.left >= 0 && mobMetrics.st.right <= mobMetrics.empty.right + 1);
  assert.deepEqual(mobErrors, []);

  // Legacy collection links now expand the sidebar within the main workspace.
  const { page: colPage, pageErrors: colErrors } = await h.openPage({ viewport: { width: 1280, height: 800 }, lang: 'zh', lastThread: '', query: '?collection=c-demo' });
  assert.equal(new URL(colPage.url()).searchParams.has('collection'), false);
  assert.equal(await colPage.locator('#newSandboxThread').getAttribute('aria-hidden'), 'false');
  // Explicit embedded collection scopes still suppress sandbox creation.
  await colPage.evaluate(() => history.replaceState({}, '', '?collection=c-demo'));
  await colPage.locator('#homeButton').click();
  await colPage.waitForFunction(() => document.querySelector('#newSandboxThread').hidden);
  assert.deepEqual(colErrors, []);
});
