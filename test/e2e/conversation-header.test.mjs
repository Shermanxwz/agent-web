import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// Exercise the actual UI and scroll/history handlers against an isolated,
// local fixture. This test never sends a model request or changes a real thread.
const publicRoot = fileURLToPath(new URL('../../public/', import.meta.url));
const output = process.env.CWEB_UI_ARTIFACT_DIR
  || await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-conversation-header-'));
await fs.mkdir(output, { recursive: true });
const server = http.createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://fixture').pathname;
    const target = path.resolve(publicRoot, pathname === '/' ? 'index.html' : `.${pathname}`);
    if (!target.startsWith(publicRoot)) throw new Error('path');
    const extension = path.extname(target);
    response.setHeader('content-type', ({ '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' })[extension] || 'text/html');
    response.end(await fs.readFile(target));
  } catch { response.writeHead(404); response.end('not found'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  executablePath: process.env.CWEB_CHROMIUM_PATH || chromium.executablePath(),
  args: ['--no-sandbox'],
});
const fields = {
  'thread/list': ['limit', 'cursor'], 'thread/read': ['threadId', 'includeTurns'],
  'thread/settings/update': ['threadId','collaborationMode'],
  'thread/resume': ['threadId', 'excludeTurns'], 'thread/loaded/list': [],
  'thread/turns/list': ['threadId', 'limit', 'cursor', 'itemsView', 'sortDirection'],
  'thread/items/list': ['threadId', 'turnId', 'limit', 'cursor', 'sortDirection'],
  'turn/start': ['threadId', 'input', 'model'], 'turn/interrupt': ['threadId', 'turnId'],
  'model/list': [], 'config/read': [], 'account/read': [], 'account/rateLimits/read': [],
};
const methods = {
  requests: Object.entries(fields).map(([method, parameterNames]) => ({ method, parameterNames })),
  notifications: [], serverRequests: [], serverNotifications: [],
};
const scenarios = [
  { width: 1440, height: 900, theme: 'dark' },
  { width: 1440, height: 900, theme: 'light' },
  { width: 320, height: 568, theme: 'dark' },
  { width: 320, height: 568, theme: 'light' },
  { width: 390, height: 844, theme: 'dark' },
  { width: 390, height: 844, theme: 'light' },
  { width: 430, height: 932, theme: 'dark' },
  { width: 430, height: 932, theme: 'light' },
  { width: 1024, height: 768, theme: 'dark' },
  { width: 320, height: 568, theme: 'dark', language: 'en' },
];
const errors = [], report = [];

async function measureLayout(page) {
  return page.evaluate(() => {
    const rect = selector => {
      const node = document.querySelector(selector), box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      let clipped = false;
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        const bounds = parent.getBoundingClientRect(), overflow = getComputedStyle(parent).overflowX;
        if (/hidden|clip|auto|scroll/.test(overflow) && (box.left < bounds.left - 1 || box.right > bounds.right + 1)) clipped = true;
      }
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom, position: style.position, clipped };
    };
    return {
      viewport: { width: innerWidth, height: innerHeight },
      pageWidth: document.documentElement.scrollWidth,
      header: rect('.topbar'), title: rect('#threadTitle'), timeline: rect('#timeline'),
      composer: rect('.composer-wrap'), composerCard: rect('#composerCard'),
      jump: rect('#jumpBottom'), marker: rect('.quick-history-marker'),
      history: rect('#fullHistoryButton'), stop: rect('#interrupt'), more: rect('#openProtocolTop'),
      menu: innerWidth <= 760 ? rect('#menuToggle') : null,
    };
  });
}

function assertLayout(layout) {
  const { viewport, header, timeline, composer, composerCard, title } = layout;
  assert.ok(layout.pageWidth <= viewport.width + 1, 'no horizontal page overflow');
  for (const key of ['jump', 'marker', 'history', 'stop', 'more', ...(layout.menu ? ['menu'] : [])]) {
    const box = layout[key];
    assert.ok(box.width > 0 && box.height > 0 && box.x >= -1 && box.right <= viewport.width + 1 && !box.clipped, `${key} remains visible: ${JSON.stringify(box)}`);
    assert.ok(box.y >= header.y && box.bottom <= header.bottom + 1, `${key} belongs entirely to the header`);
    if (viewport.width <= 760 && key !== 'marker') assert.ok(box.width >= 44 && box.height >= 44, `${key} has a 44px touch target`);
  }
  assert.equal(layout.jump.position, 'static', 'jump is not floating over messages');
  assert.equal(layout.marker.position, 'static', 'quick history is not sticky over messages');
  assert.ok(timeline.y >= header.bottom - 1, 'header does not overlap the conversation');
  assert.ok(timeline.bottom <= composer.y + 1, 'conversation does not overlap the composer');
  assert.ok(composer.bottom <= viewport.height + 1 && viewport.height - composerCard.bottom <= 26, 'no unused bottom strip is introduced');
  assert.ok(title.width >= (viewport.width <= 360 ? 64 : viewport.width <= 760 ? 110 : 180), `long thread title keeps meaningful space: ${title.width}`);
  assert.ok(title.right <= layout.stop.x + 1, 'running controls do not overlap the title');
  assert.ok(header.height <= (viewport.width <= 760 ? 62 : 80), 'mobile navigation shares the title row without a second toolbar');
  if (viewport.width <= 760) {
    for (const key of ['jump', 'history', 'stop', 'more', 'menu']) assert.ok(Math.abs(layout[key].y - layout.menu.y) <= 1, `${key} aligns with the top row`);
    assert.ok(layout.marker.x >= layout.history.x && layout.marker.right <= layout.history.right, 'recent count shares the history touch target');
  }
  assert.ok(timeline.height >= (viewport.height === 568 ? 245 : 300), 'messages retain a useful reading area');
}

async function showJump(page) {
  // Let any post-click scrollToBottom rAF and 90ms programmaticUntil window settle before scrolling upward.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 120))));
  await page.locator('#timeline').evaluate(node => {
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -320, bubbles: true }));
    node.scrollTop = Math.max(1, node.scrollHeight - node.clientHeight - 320);
    node.dispatchEvent(new Event('scroll'));
  });
  await page.locator('#jumpBottom').waitFor({ state: 'visible' });
}

try {
  for (const scenario of scenarios) {
    const { width, height, theme, language = 'zh' } = scenario;
    const key = `${width}-${theme}${language === 'en' ? '-en' : ''}`;
    const context = await browser.newContext({
      viewport: { width, height }, locale: language === 'zh' ? 'zh-CN' : 'en-US',
      isMobile: width <= 760, hasTouch: width <= 760, colorScheme: theme,
      reducedMotion: 'reduce', deviceScaleFactor: 1,
    });
    await context.addInitScript(({ theme, language }) => {
      localStorage.setItem('cweb_lang', language);
      localStorage.setItem('cweb_theme', theme);
      localStorage.setItem('cweb_last_thread', 'header-fixture');
      localStorage.setItem('cweb_auto_scroll_v1', '0');
      window.__fixtureEvents = [];
      window.EventSource = class {
        static CLOSED = 2;
        constructor() {
          this.readyState = 1; window.__fixtureEvents.push(this);
          setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected', payload: { codexReady: true, runtimeBootId: 'header-fixture', pendingServerRequests: [], activePlans: [] } }) }), 20);
        }
        close() { this.readyState = 2; } addEventListener() {} removeEventListener() {}
      };
    }, { theme, language });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push({ scenario: key, error: error.message }));
    const requests = [];
    const startedAt = Math.floor(Date.now() / 1000) - 9 * 180 - 64;
    const turns = Array.from({ length: 10 }, (_, index) => ({
      id: `turn-${index}`, status: index === 9 ? 'inProgress' : 'completed',
      startedAt: startedAt + index * 180,
      items: [
        { id: `user-${index}`, type: 'userMessage', content: [{ type: 'text', text: index === 9 ? '把最近 10 条和回到底部移到顶部，手机端不要遮挡正文。' : '请保留完整会话记录，让阅读与导航都更清晰。' }] },
        { id: `command-${index}`, type: 'commandExecution', command: '检查会话布局', status: 'completed', aggregatedOutput: '布局检查已完成', exitCode: 0 },
        { id: `answer-${index}`, type: 'agentMessage', text: '留白给内容，操作归位\n\n最近的会话保持轻量阅读；需要更早内容时，可以从顶部进入历史完整会话。\n\n导航与会话名称对齐，阅读区域不再叠加控件。保留原有滚动位置与工作过程折叠状态，浅色与深色主题共享清晰的视觉层级。' },
      ],
    }));
    const thread = {
      id: 'header-fixture', name: 'Agent-Web · 会话导航与移动端阅读体验', cwd: '/workspace/codex-web',
      model: 'fixture-model', createdAt: startedAt, updatedAt: startedAt + 9 * 180,
      status: { type: 'active' }, historyMode: 'paginated', turns,
    };
    const emit = (method, params) => page.evaluate(({ method, params }) => {
      for (const source of window.__fixtureEvents) if (source.readyState !== 2) source.onmessage?.({ data: JSON.stringify({ type: 'notification', payload: { method, params }, at: Date.now() }) });
    }, { method, params });
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url());
      let payload; try { payload = request.postDataJSON(); } catch {}
      let body = {};
      if (url.pathname === '/api/session') body = { authenticated: true, authRequired: false };
      else if (url.pathname === '/api/meta') body = { app: 'codex-app-server-web', version: 'fixture', status: 'ready', workspace: '/workspace/codex-web', runtime: { bootId: 'header-fixture' }, access: { profile: 'full' }, control: { webWriteEnabled: true, autonomousMode: false }, schema: { codexVersion: 'fixture', clientRequests: Object.keys(fields).length, schemaDigest: 'fixture-schema' }, capabilities: { experimentalApi: false, mcpAppsHost: false, fileUploads: { supported: true } } };
      else if (url.pathname === '/api/methods') body = methods;
      else if (url.pathname === '/api/control') body = { control: { webWriteEnabled: true, autonomousMode: false } };
      else if (url.pathname === '/api/model-settings') body = { scopes: {}, threads: {} };
      else if (url.pathname === '/api/context-settings') body = { enabled: false, thresholdTokens: 200000 };
      else if (url.pathname === '/api/collections') body = { collections: [], locations: [] };
      else if (url.pathname === '/api/external-queue') body = { threadId: thread.id, queue: [] };
      else if (url.pathname === '/api/rpc') {
        const { method, params = {} } = payload || {}; requests.push({ method, params });
        if (method === 'thread/list') body = { result: { data: [{ ...thread, turns: [] }] } };
        else if (method === 'thread/read' || method === 'thread/resume') body = { result: { thread: { ...thread, turns: params.includeTurns ? turns : [] } } };
        else if (method === 'thread/turns/list') body = { result: { data: [...turns].reverse().map(turn => ({ ...turn, itemsView: params.itemsView, items: params.itemsView === 'summary' ? turn.items.filter(item => ['userMessage', 'agentMessage'].includes(item.type)) : [] })), nextCursor: null } };
        else if (method === 'thread/items/list') body = { result: { data: [...(turns.find(turn => turn.id === params.turnId)?.items || [])].reverse(), nextCursor: null } };
        else if (method === 'thread/loaded/list') body = { result: { data: [thread.id] } };
        else if (method === 'model/list') body = { result: { data: [{ id: 'fixture-model', model: 'fixture-model', displayName: 'Codex', isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: null }] } };
        else if (method === 'config/read') body = { result: { config: { model: 'fixture-model' } } };
        else if (method === 'account/read') body = { result: { account: null, requiresOpenaiAuth: false } };
        else body = { result: {} };
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    try {
      await page.goto(base, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const state = window.__cwebAppBridge?.getState();
        return state?.currentThread?.id === 'header-fixture' && !state.composerSelectionPending && !state.runtimeSettingsLoading
          && state.historyItemsInFlight.size === 0 && document.querySelectorAll('#timeline .message.agent').length === 10;
      });
      await page.locator('#quickHistoryStatus .quick-history-marker').waitFor({ state: 'visible' });
      await page.locator('#interrupt').waitFor({ state: 'visible' });
      await showJump(page);
      assert.equal(await page.locator('#timeline .quick-history-marker, .main > #jumpBottom').count(), 0);
      assert.match(await page.locator('#quickHistoryStatus').innerText(), width <= 760 ? /10/ : (language === 'zh' ? /最近 10 条/ : /Latest 10/));
      assert.match(await page.locator('#quickHistoryStatus [role="note"]').getAttribute('aria-label'), language === 'zh' ? /更早内容/ : /older content/);
      const layout = await measureLayout(page);
      assertLayout(layout);
      assert.equal(await page.getByRole('button', { name: language === 'zh' ? '回到底部' : 'Jump to latest', exact: true }).count(), 1);
      await page.screenshot({ path: path.join(output, `header-${key}.png`), fullPage: true });
      const readingHeight = layout.timeline.height;
      const modelBefore = await page.locator('#modelSelect').inputValue();
      await page.locator('#jumpBottom').click();
      await page.waitForFunction(() => {
        const timeline = document.querySelector('#timeline');
        return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 2 && document.querySelector('#jumpBottom').classList.contains('hidden');
      });
      assert.equal(await page.locator('#timeline').evaluate(node => node.clientHeight), Math.round(readingHeight), 'hiding the jump button does not resize the reading pane');
      await showJump(page);
      await page.locator('#fullHistoryButton').focus();
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.locator('#jumpBottom').evaluate(node => node.matches(':focus-visible')), true);
      await page.keyboard.press('Enter');
      await page.locator('#jumpBottom').waitFor({ state: 'hidden' });
      await page.locator('#fullHistoryButton').click();
      await page.waitForFunction(() => window.__cwebAppBridge.getState().fullHistoryMode && !window.__cwebAppBridge.getState().composerSelectionPending);
      assert.equal(await page.locator('#quickHistoryStatus').isVisible(), false, 'full history clears the quick-view status');
      assert.equal(await page.locator('#fullHistoryButton').getAttribute('aria-pressed'), 'true');
      await page.locator('#fullHistoryButton').click();
      await page.locator('#quickHistoryStatus .quick-history-marker').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#fullHistoryButton').getAttribute('aria-pressed'), 'false');
      if (width <= 760) {
        // A tap can leave :hover matching on Edge/Chrome touch devices.
        await page.locator('#fullHistoryButton').hover();
        for (const selector of ['#fullHistoryButton', '#jumpBottom']) assert.equal(
          await page.locator(selector).evaluate(node => getComputedStyle(node).backgroundColor),
          'rgba(0, 0, 0, 0)', 'touch navigation does not retain a hover tile');
      }
      assert.equal(await page.locator('#modelSelect').inputValue(), modelBefore, 'navigation preserves model selection');
      assert.equal(requests.filter(request => ['turn/start', 'turn/interrupt'].includes(request.method)).length, 0, 'navigation does not send or stop work');

      if (width === 390 && theme === 'dark') {
        await showJump(page);
        await page.setViewportSize({ width, height: 320 });
        await page.waitForFunction(() => visualViewport.height <= 320 && document.documentElement.hasAttribute('data-compact-viewport'));
        const compact = await measureLayout(page);
        assert.ok(compact.timeline.y >= compact.header.bottom - 1);
        assert.ok(compact.composer.bottom <= 321 && compact.timeline.height > 25, 'keyboard viewport keeps composer and reading space');
        await page.screenshot({ path: path.join(output, 'header-390-keyboard.png') });
        await page.setViewportSize({ width, height });
        await page.waitForFunction(() => !document.documentElement.hasAttribute('data-compact-viewport'));
      }

      // Real navigation cleanup: terminal events followed by the existing home
      // action must not leave the old quick-view status in the header.
      turns.at(-1).status = 'completed'; thread.status = { type: 'idle' };
      await emit('turn/completed', { threadId: thread.id, turn: turns.at(-1) });
      await emit('thread/status/changed', { threadId: thread.id, status: thread.status });
      if (width === 390 && theme === 'dark') {
        await emit('thread/settings/updated',{threadId:thread.id,collaborationMode:{mode:'plan',settings:{model:'fixture-model'}}});
        await page.locator('#planModeToggle').waitFor({state:'visible'});
        await page.goto(base+'/?notificationThread='+thread.id);
        await page.waitForFunction(()=>window.__cwebAppBridge?.getState()?.currentThread?.id==='header-fixture' && !window.__cwebAppBridge.getState().composerSelectionPending);
        assert.equal(await page.locator('#planModeToggle').getAttribute('aria-pressed'),'true','reopening with omitted native mode keeps Plan');
        assert.equal(new URL(page.url()).searchParams.has('notificationThread'),false,'notification link is consumed after selection');
        await page.locator('#planModeToggle').click();
        await page.locator('#planModeToggle').waitFor({state:'hidden'});
        await page.reload();
        await page.waitForFunction(()=>window.__cwebAppBridge?.getState()?.currentThread?.id==='header-fixture' && !window.__cwebAppBridge.getState().composerSelectionPending);
        assert.equal(await page.locator('#planModeToggle').isVisible(),false,'explicit exit persists across reload');
      }
      await page.locator('#homeButton').evaluate(node => node.click());
      await page.waitForFunction(() => window.__cwebAppBridge.getState().homeView);
      assert.equal(await page.locator('#quickHistoryStatus').isVisible(), false, 'home clears the selected-thread status');
      assert.equal(await page.locator('#quickHistoryStatus .quick-history-marker').count(), 0);
      report.push({ scenario: key, layout, passed: ['header-only controls', 'no overflow', 'long title', 'touch targets', 'pointer jump', 'keyboard jump', 'history toggle', 'home cleanup', 'unchanged model/send behavior'] });
      console.log(`PASS ${key}: header layout, click/keyboard scroll, full/quick history, home cleanup`);
    } catch (error) {
      await page.screenshot({ path: path.join(output, `failure-${key}.png`), fullPage: true });
      await fs.writeFile(path.join(output, `failure-${key}.json`), JSON.stringify({ error: error.message, errors, requests, state: await page.evaluate(() => { const state = window.__cwebAppBridge?.getState(); return { currentThread: state?.currentThread?.id, historyPager: state?.historyPager, title: document.querySelector('#threadTitle')?.textContent, marker: document.querySelector('#quickHistoryStatus')?.outerHTML }; }) }, null, 2));
      throw error;
    } finally { await context.close(); }
  }
  assert.deepEqual(errors, []);
  await fs.writeFile(path.join(output, 'layout-report.json'), JSON.stringify({ scenarios: report, errors }, null, 2));
  console.log(`Browser artifacts: ${output}`);
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
