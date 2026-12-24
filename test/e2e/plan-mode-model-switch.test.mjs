import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const publicRoot = fileURLToPath(new URL('../../public/', import.meta.url));
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-plan-model-e2e-'));

const server = http.createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://fixture').pathname;
    const file = path.resolve(publicRoot, pathname === '/' ? 'index.html' : `.${pathname}`);
    if (!file.startsWith(publicRoot)) throw new Error('path');
    const contentType = file.endsWith('.js')
      ? 'text/javascript'
      : file.endsWith('.css')
        ? 'text/css'
        : file.endsWith('.svg')
          ? 'image/svg+xml'
          : 'text/html';
    response.setHeader('content-type', contentType);
    response.end(await fs.readFile(file));
  } catch {
    response.writeHead(404);
    response.end();
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  executablePath: process.env.CWEB_CHROMIUM_PATH || undefined,
  args: ['--no-sandbox'],
});

const methods = {
  requests: Object.entries({
    'thread/list': ['limit', 'cursor'],
    'thread/read': ['threadId', 'includeTurns'],
    'thread/resume': ['threadId', 'excludeTurns'],
    'thread/turns/list': ['threadId', 'limit', 'cursor', 'itemsView', 'sortDirection'],
    'thread/items/list': ['threadId', 'turnId', 'limit', 'cursor', 'sortDirection'],
    'thread/loaded/list': [],
    'thread/realtime/start': [],
    'thread/settings/update': ['threadId', 'model', 'effort', 'collaborationMode'],
    'review/start': ['threadId', 'target', 'delivery'],
    'turn/start': ['threadId', 'input', 'model', 'effort', 'collaborationMode', 'summary', 'clientUserMessageId', 'serviceTierForTurn'],
    'model/list': [],
    'config/read': [],
    'config/batchWrite': [],
    'account/read': [],
    'account/rateLimits/read': [],
  }).map(([method, parameterNames]) => ({ method, parameterNames })),
  notifications: [{ method: 'thread/settings/updated' }],
  serverRequests: [],
  serverNotifications: [],
};

const pageErrors = [];
try {
  const modelStore = { scopes: { default: { model: 'gpt-5.4', effort: 'high', updatedAt: 1000 } }, threads: { User: { model: 'custom/gateway/gpt-6-astra', effort: 'max', updatedAt: 1500 }, 'plan-thread': { model: 'agy/gemini-4-argon', effort: 'high', updatedAt: 1500 } } };
  const turnStarts = [];
  const reviewStarts = [];
  const queuedRequests = [];
  const settingsUpdates = [];
  const threads = {
    User: {
      id: 'User',
      name: 'User',
      cwd: '/fixture',
      model: 'custom/gateway/gpt-6-astra',
      reasoningEffort: 'max',
      historyMode: 'paginated',
      status: { type: 'idle' },
      createdAt: 1700000000,
      updatedAt: 1700000010,
      // Simulate historical bug shape: non-plan collaborationMode carried external model
      collaborationMode: { mode: 'default', settings: { model: 'custom/gateway/gpt-6-astra', reasoning_effort: 'max' } },
      turns: [],
    },
    'plan-thread': {
      id: 'plan-thread',
      name: 'Plan Thread',
      cwd: '/fixture',
      model: 'agy/gemini-4-argon',
      reasoningEffort: 'high',
      historyMode: 'paginated',
      status: { type: 'idle' },
      createdAt: 1700000000,
      updatedAt: 1700000010,
      collaborationMode: { mode: 'plan', settings: { model: 'agy/gemini-4-argon', reasoning_effort: 'high' } },
      turns: [],
    },
  };

  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
  await context.addInitScript(() => {
    localStorage.setItem('cweb_lang', 'zh');
    localStorage.setItem('cweb_last_thread', 'User');
    // Seed stale browser-only plan flag for User even though backend User is NOT in plan mode
    localStorage.setItem('cweb_plan_mode_by_thread_v1', JSON.stringify({ User: true }));
    window.__events = [];
    window.EventSource = class {
      static CLOSED = 2;
      constructor() {
        this.readyState = 1;
        window.__events.push(this);
        setTimeout(() => this.onmessage?.({
          data: JSON.stringify({
            type: 'connected',
            payload: { codexReady: true, runtimeBootId: 'fixture', pendingServerRequests: [], activePlans: [] },
          }),
        }), 20);
      }
      close() { this.readyState = 2; }
      addEventListener() {}
      removeEventListener() {}
    };
  });

  const page = await context.newPage();
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const methodHttp = route.request().method();
    let body = {};
    if (url.pathname === '/api/session') body = { authenticated: true, authRequired: false };
    else if (url.pathname === '/api/meta') body = { app: 'codex-app-server-web', version: 'fixture', status: 'ready', workspace: '/fixture', runtime: { bootId: 'fixture' }, access: { profile: 'full' }, control: { webWriteEnabled: true, autonomousMode: false }, schema: { codexVersion: 'fixture', clientRequests: methods.requests.length, schemaDigest: 'fixture' }, capabilities: { experimentalApi:true } };
    else if (url.pathname === '/api/methods') body = methods;
    else if (url.pathname === '/api/control') body = { control: { webWriteEnabled: true, autonomousMode: false } };
    else if (url.pathname === '/api/context-settings') body = { enabled: false };
    else if (url.pathname === '/api/collections') body = { collections: [], locations: [] };
    else if (url.pathname === '/api/model-settings') {
      if (methodHttp === 'PUT') {
        const reqBody = route.request().postDataJSON();
        const tid = String(reqBody.threadId || '');
        const entry = { model: String(reqBody.model || ''), effort: String(reqBody.effort || ''), updatedAt: Date.now() };
        if (tid) {
          modelStore.threads[tid] = entry;
          if (threads[tid]) {
            threads[tid].model = entry.model;
            if (entry.model === 'gpt-5.4') threads[tid].collaborationMode = null;
            else if (threads[tid].collaborationMode?.mode === 'plan') {
              threads[tid].collaborationMode = { mode: 'plan', settings: { model: entry.model, reasoning_effort: entry.effort || null } };
            }
          }
        } else {
          modelStore.scopes[reqBody.scopeKey || 'default'] = entry;
        }
        body = { scopeKey: reqBody.scopeKey || 'default', threadId: tid, settings: entry, ...modelStore };
      } else {
        body = { scopeKey: 'default', settings: modelStore.scopes.default, ...modelStore };
      }
    } else if (url.pathname === '/api/external-queue') {
      if (methodHttp === 'POST') {
        const qBody = route.request().postDataJSON();
        queuedRequests.push(qBody);
        body = { ok: true, threadId: qBody.threadId, entry: { id: qBody.clientUserMessageId }, queue: [{ id: qBody.clientUserMessageId }] };
      } else {
        body = { threadId: url.searchParams.get('threadId') || '', queue: [] };
      }
    } else if (url.pathname === '/api/rpc') {
      const { method, params = {} } = route.request().postDataJSON();
      let result = {};
      if (method === 'thread/list') result = { data: Object.values(threads).map((t) => ({ ...t, turns: [] })) };
      else if (method === 'thread/read' || method === 'thread/resume') {
        const t = threads[params.threadId] || threads.User;
        result = { thread: { ...t, turns: params.includeTurns ? t.turns : [] } };
      }
      else if (method === 'thread/turns/list') result = { data: [], nextCursor: null };
      else if (method === 'thread/loaded/list') result = { data: Object.keys(threads) };
      else if (method === 'thread/settings/update') {
        settingsUpdates.push(params);
        const t = threads[params.threadId];
        if (t) {
          if (params.model) t.model = params.model;
          if (Object.hasOwn(params, 'collaborationMode')) {
            t.collaborationMode = params.collaborationMode?.mode === 'plan' ? params.collaborationMode : null;
          }
        }
        result = { threadId: params.threadId, collaborationMode: t?.collaborationMode || { mode: 'default', settings: { model: t?.model || 'gpt-5.4' } } };
      } else if (method === 'review/start') {
        reviewStarts.push(params);
        result = { turn: { id: 'review-e2e-1', status: 'completed', items: [] }, reviewThreadId: params.threadId };
      } else if (method === 'turn/start') {
        turnStarts.push(params);
        if (String(params.threadId) === 'plan-thread') {
          threads['plan-thread'].status = { type: 'active' };
          threads['plan-thread'].turns = [{ id: 'ext-active-1', status: 'inProgress', items: [] }];
          const source = await page.evaluateHandle(() => window.__events.find((e) => e.readyState !== 2));
          void source;
        }
        result = { turn: { id: `turn-${turnStarts.length}`, status: 'completed', items: [] } };
      } else if (method === 'model/list') {
        result = {
          data: [
            { id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', serviceTiers: [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }], isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
            { id: 'custom/gateway/gpt-6-astra', model: 'custom/gateway/gpt-6-astra', displayName: 'GPT-6 Astra', engine: 'dsh', isDefault: false, defaultReasoningEffort: 'max', supportedReasoningEfforts: [{ reasoningEffort: 'max' }] },
            { id: 'agy/gemini-4-argon', model: 'agy/gemini-4-argon', displayName: 'Gemini 4 Argon', engine: 'agy', isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
            { id: 'dsh/deepseek-flash', model: 'dsh/deepseek-flash', displayName: 'DeepSeek Flash', engine: 'dsh', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
          ],
        };
      } else if (method === 'config/read') result = { config: { model: 'gpt-5.4' } };
      else if (method === 'account/read') result = { account: null, requiresOpenaiAuth: false };
      body = { result };
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });

  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.currentThread?.id === 'User' && !window.__cwebAppBridge.getState().composerSelectionPending);

  // 1. Stale localStorage Plan flag for User must have been cleared on renderThread
  assert.equal(await page.locator('#planModeToggle').getAttribute('aria-pressed'), 'false');
  assert.ok(await page.locator('#planModeToggle').evaluate((el) => el.classList.contains('hidden')), 'stale User plan pill must be hidden');

  // 2. Switching User from custom/gateway/gpt-6-astra -> gpt-5.4 sticks across reload & clears stale collaborationMode
  await page.locator('#modelSelect').selectOption('gpt-5.4');
  await page.waitForFunction(() => document.querySelector('#modelSelect')?.value === 'gpt-5.4' && window.__cwebAppBridge.getState().serverModelSettings?.threads?.User?.model === 'gpt-5.4');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.currentThread?.id === 'User');
  assert.equal(await page.locator('#modelSelect').inputValue(), 'gpt-5.4', 'User model switch to gpt-5.4 must stick across page reload');

  const speed=page.locator('#speedTierSelect');
  await speed.waitFor({state:'visible'});
  assert.deepEqual(await speed.locator('option').evaluateAll(options=>options.map(o=>o.value)), ['', 'priority', 'ultrafast']);
  await speed.selectOption('ultrafast');
  await page.locator('#voiceCallButton').waitFor({state:'visible'});
  await page.evaluate(()=>{
    const tokenUsage={last:{inputTokens:180821,totalTokens:180821},total:{totalTokens:180821},modelContextWindow:258400};
    for(const stream of window.__events.filter(stream=>stream.readyState!==2)){
      stream.onmessage?.({data:JSON.stringify({type:'notification',payload:{
        method:'thread/tokenUsage/updated',params:{threadId:'User',turnId:'previous-turn',tokenUsage},
      }})});
    }
  });
  await page.waitForFunction(()=>document.querySelector('#contextUsagePercent')?.textContent==='70%');
  assert.match(await page.locator('#contextUsageSummary').textContent(),/180,821/);
  for(const width of [320,350,390,760,761,820,1100,1280,2048,2560]){
    await page.setViewportSize({width,height:840});
    assert.ok(await page.locator('.composer-right > #autoScrollToggle').isVisible());
    assert.ok(await page.locator('#autoScrollState').isVisible());
    const layout = await page.evaluate(() => {
      // Include the queue indicator and an outstanding sync alongside a full context meter.
      const mode = document.querySelector('#composerMode'), sync = document.querySelector('#configSyncStatus');
      const percent = document.querySelector('#contextUsagePercent');
      const original = [mode.className, sync.dataset.state, percent.textContent];
      if (innerWidth <= 760) {
        mode.classList.remove('hidden');
        sync.dataset.state = 'configSyncFailed';
        percent.textContent = '100%';
      }
      const card = document.querySelector('#composerCard');
      const outer = card.getBoundingClientRect();
      const style = getComputedStyle(card);
      const left = outer.left + card.clientLeft + parseFloat(style.paddingLeft);
      const right = outer.left + card.clientLeft + card.clientWidth - parseFloat(style.paddingRight);
      const selectors = ['.model-select-control', '#effortSelect', '#speedTierControl', '#attachButton',
        '#composerMode', '#contextUsage > summary', '#configSyncStatus', '#autoScrollToggle', '#voiceCallButton', '#send'];
      const controls = selectors.map(selector => ({selector, rect:document.querySelector(selector).getBoundingClientRect()}))
        .filter(({rect}) => rect.width && rect.height);
      const overflow = controls.filter(({rect}) => rect.left < left - 1 || rect.right > right + 1);
      const collisions = [];
      for (const [i, a] of controls.entries()) {
        for (const b of controls.slice(i + 1)) {
          if (a.rect.left < b.rect.right && a.rect.right > b.rect.left && a.rect.top < b.rect.bottom && a.rect.bottom > b.rect.top) {
            collisions.push([a.selector,b.selector]);
          }
        }
      }
      const speed = document.querySelector('#speedTierControl').getBoundingClientRect();
      const voice = document.querySelector('#voiceCallButton').getBoundingClientRect();
      const send = document.querySelector('#send').getBoundingClientRect();
      const scroll = document.querySelector('#autoScrollToggle').getBoundingClientRect();
      const fullLabel = document.querySelector('#autoScrollLabel').getBoundingClientRect().width > 0;
      [mode.className, sync.dataset.state, percent.textContent] = original;
      return {overflow:overflow.map(c=>c.selector), collisions, speedHeight:speed.height,
        fullLabel,
        scrollTarget: Math.min(scroll.height, scroll.width),
        scrollAligned: Math.abs(scroll.top+scroll.height/2-send.top-send.height/2) <= 1,
        paired:voice.width > 0 && Math.abs(voice.top+voice.height/2-send.top-send.height/2) <= 1};
    });
    assert.deepEqual(layout.overflow, [], `composer padding at ${width}px`);
    assert.deepEqual(layout.collisions, [], `toolbar overlap at ${width}px`);
    assert.ok(layout.paired, `voice and send share a row at ${width}px`);
    if (width >= 390) assert.ok(layout.fullLabel, 'full auto-scroll label at ' + width);
    if (width <= 760) {
      assert.ok(layout.speedHeight >= 44);
      assert.ok(layout.scrollTarget >= 44 && layout.scrollAligned, 'accessible auto-scroll beside send at ' + width);
    }
  }
  await page.locator('#contextUsage > summary').click();
  assert.ok(await page.locator('#contextUsageUsed').isVisible());
  assert.match(await page.locator('#contextUsageUsed').textContent(),/180,821/);
  await page.locator('#contextUsage > summary').click();
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelector('#speedTierSelect')?.value==='ultrafast' && !window.__cwebAppBridge?.getState().composerSelectionPending);
  // 3. Submitting turn on User must send default mode (not stale localStorage plan), and review/start must succeed
  await page.locator('#prompt').fill('Verify default mode turn');
  await page.locator('#send').click();
  await page.waitForFunction(() => window.__cwebAppBridge.getState().currentThread?.id === 'User' && !window.__cwebAppBridge.getState().pendingSubmission);
  assert.equal(turnStarts.at(-1)?.collaborationMode?.mode, 'default');
  assert.equal(turnStarts.at(-1)?.serviceTierForTurn, 'ultrafast');
  assert.equal(turnStarts.at(-1)?.effort, 'high');
  // A refreshed catalog can revoke a tier remembered on this device.
  await page.evaluate(()=>{
    const model=window.__cwebAppBridge.getState().models.find(m=>m.id==='gpt-5.4');
    model.serviceTiers=model.serviceTiers.filter(tier=>tier.id==='priority');
    window.dispatchEvent(new Event('cweb:models-rendered'));
  });
  assert.deepEqual(await speed.locator('option').evaluateAll(options=>options.map(o=>o.value)), ['', 'priority']);
  assert.equal(await speed.inputValue(), '');
  await speed.selectOption('priority');
  await speed.selectOption('');
  await page.reload({waitUntil:'domcontentloaded'});
  await speed.waitFor({state:'visible'});
  const defaultTurn=page.waitForRequest(req=>req.url().endsWith('/api/rpc') && req.postDataJSON()?.method==='turn/start');
  await page.locator('#prompt').fill('Use the inherited speed');
  await page.locator('#send').click();
  assert.equal(Object.hasOwn((await defaultTurn).postDataJSON().params,'serviceTierForTurn'),false);

  await page.locator('#openProtocol').click();
  await page.locator('#extensionsView').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#developerTab, #developerView, .tools-tabs').count(), 0, 'Developer console tab and view must be removed');
  const reviewReply = await page.evaluate(async () => {
    const res = await fetch('/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'review/start', params: { threadId: 'User', target: { type: 'uncommittedChanges' } } }),
    });
    return { status: res.status, body: await res.json() };
  });
  assert.equal(reviewReply.status, 200);
  assert.equal(reviewStarts.length, 1, 'review/start must succeed after switching User away from external model');
  await page.locator('#closeProtocol').click();

  // 4. Open plan-thread -> Plan pill activates from thread.collaborationMode without localStorage, survives reload, and attaches to queued external prompt
  await page.locator('#threadList [data-thread-id="plan-thread"]').click();
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.currentThread?.id === 'plan-thread' && document.querySelector('#planModeToggle')?.getAttribute('aria-pressed') === 'true');
  assert.equal(await page.locator('#planModeToggle').getAttribute('aria-pressed'), 'true');

  // Test server notification thread/settings/updated(default) exits Plan pill in UI immediately, and switching to dsh/ keeps Plan pill too
  await page.evaluate(() => {
    for (const src of window.__events) {
      if (src.readyState !== 2) {
        src.onmessage?.({ data: JSON.stringify({ type: 'notification', payload: { method: 'thread/settings/updated', params: { threadId: 'plan-thread', collaborationMode: { mode: 'default', settings: { model: 'agy/gemini-4-argon' } } } } }) });
      }
    }
  });
  await page.waitForFunction(() => document.querySelector('#planModeToggle')?.getAttribute('aria-pressed') === 'false');

  // Re-enable Plan mode from server state & verify switching model to dsh/ keeps Plan pill
  await page.evaluate(() => {
    for (const src of window.__events) {
      if (src.readyState !== 2) {
        src.onmessage?.({ data: JSON.stringify({ type: 'notification', payload: { method: 'thread/settings/updated', params: { threadId: 'plan-thread', collaborationMode: { mode: 'plan', settings: { model: 'agy/gemini-4-argon' } } } } }) });
      }
    }
  });
  await page.waitForFunction(() => document.querySelector('#planModeToggle')?.getAttribute('aria-pressed') === 'true');

  // Enqueue external prompt while external turn appears active -> queue payload carries collaborationMode: plan
  await page.evaluate(() => {
    const s = window.__cwebAppBridge.getState();
    s.activeTurnId = 'turn-ext-active';
  });
  await page.locator('#prompt').fill('Queued plan follow-up');
  await page.locator('#send').click();
  for (let i = 0; i < 50 && queuedRequests.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(await speed.isVisible(), false);
  assert.equal(queuedRequests.length, 1);
  assert.equal(Object.hasOwn(queuedRequests[0],'serviceTierForTurn'), false);
  assert.equal(queuedRequests[0].collaborationMode?.mode, 'plan', 'queued external prompt must preserve plan mode');

  // Switching to dsh/ must preserve Plan pill in UI
  await page.evaluate(() => { window.__cwebAppBridge.getState().activeTurnId = null; });
  await page.locator('#modelSelect').selectOption('dsh/deepseek-flash');
  await page.waitForFunction(() => document.querySelector('#planModeToggle')?.getAttribute('aria-pressed') === 'true');

  assert.deepEqual(pageErrors, []);
  console.log('PASS e2e plan-mode & model-switch UI regressions');
  await context.close();
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tempDir, { recursive: true, force: true });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function runRealServerPlanSwitchE2E() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-plan-real-e2e-'));
  const stateDir = path.join(tmpDir, 'state');
  const workspaceDir = path.join(tmpDir, 'workspace');
  const geminiHome = path.join(tmpDir, '.gemini');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(path.join(geminiHome, 'antigravity-cli'), { recursive: true });
  await fs.writeFile(path.join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'tok' } }));

  const codexBin = path.join(tmpDir, 'codex');
  await fs.writeFile(codexBin, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.169.0-plan-e2e'); process.exit(0); }
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  const request = (method, ref) => ({ title: method, properties: { id: {}, method: { enum: [method] }, params: { $ref: '#/definitions/' + ref } }, required: ['id', 'method', 'params'] });
  const req = {
    definitions: {
      InitializeParams: { type: 'object' },
      ModelListParams: { type: 'object' },
      ConfigReadParams: { type: 'object' },
      ConfigBatchWriteParams: { type: 'object' },
      AccountReadParams: { type: 'object' },
      AccountRateLimitsReadParams: { type: 'object' },
      McpServerStatusListParams: { type: 'object' },
      McpServerResourceReadParams: { type: 'object' },
      McpServerToolCallParams: { type: 'object' },
      SkillsListParams: { type: 'object' },
      AppInstalledParams: { type: 'object' },
      ThreadListParams: { type: 'object' },
      ThreadReadParams: { type: 'object', properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } }, required: ['threadId'] },
      ThreadResumeParams: { type: 'object', properties: { threadId: { type: 'string' }, excludeTurns: { type: 'boolean' } }, required: ['threadId'] },
      ThreadTurnsListParams: { type: 'object' },
      ThreadLoadedListParams: { type: 'object' },
      ThreadSettingsUpdateParams: { type: 'object', properties: { threadId: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, collaborationMode: {} }, required: ['threadId'] },
      TurnStartParams: { type: 'object', properties: { threadId: { type: 'string' }, input: { type: 'array' }, model: { type: 'string' }, effort: { type: 'string' }, serviceTierForTurn: { type: 'string' }, collaborationMode: {} }, required: ['threadId', 'input'] },
    },
    oneOf: [
      request('initialize', 'InitializeParams'),
      request('model/list', 'ModelListParams'),
      request('config/read', 'ConfigReadParams'),
      request('config/batchWrite', 'ConfigBatchWriteParams'),
      request('account/read', 'AccountReadParams'),
      request('account/rateLimits/read', 'AccountRateLimitsReadParams'),
      request('mcpServerStatus/list', 'McpServerStatusListParams'),
      request('mcpServer/resource/read', 'McpServerResourceReadParams'),
      request('mcpServer/tool/call', 'McpServerToolCallParams'),
      request('skills/list', 'SkillsListParams'),
      request('app/installed', 'AppInstalledParams'),
      request('thread/list', 'ThreadListParams'),
      request('thread/read', 'ThreadReadParams'),
      request('thread/resume', 'ThreadResumeParams'),
      request('thread/turns/list', 'ThreadTurnsListParams'),
      request('thread/loaded/list', 'ThreadLoadedListParams'),
      request('thread/settings/update', 'ThreadSettingsUpdateParams'),
      request('turn/start', 'TurnStartParams'),
    ],
  };
  const snote = {
    definitions: {},
    oneOf: [
      { title: 'Thread/settings/updated', properties: { method: { enum: ['thread/settings/updated'] }, params: { type: 'object' } }, required: ['method', 'params'] },
    ],
  };
  for (const [n, d] of [['ClientRequest.json', req], ['ClientNotification.json', { definitions: {}, oneOf: [] }], ['ServerRequest.json', { definitions: {}, oneOf: [] }], ['ServerNotification.json', snote]]) {
    fs.writeFileSync(path.join(out, n), JSON.stringify(d));
  }
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  const methods = ['initialize', 'model/list', 'config/read', 'config/batchWrite', 'account/read', 'account/rateLimits/read', 'mcpServerStatus/list', 'mcpServer/resource/read', 'mcpServer/tool/call', 'skills/list', 'app/installed', 'thread/list', 'thread/read', 'thread/resume', 'thread/turns/list', 'thread/loaded/list', 'thread/settings/update', 'turn/start'];
  fs.writeFileSync(path.join(out, 'ClientRequest.ts'), 'export type ClientRequest = ' + methods.map(m => '{ "method": "' + m + '" }').join(' | ') + ';');
  for (const n of ['ClientNotification.ts', 'ServerRequest.ts']) fs.writeFileSync(path.join(out, n), 'export type Empty = never;');
  fs.writeFileSync(path.join(out, 'ServerNotification.ts'), 'export type ServerNotification = { "method": "thread/settings/updated" };');
  process.exit(0);
}
const collabMap = new Map();
const modelMap = new Map([['t-repro', 'gpt-5.4']]);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'linux' } });
  if (m.method === 'initialized') return;
  if (m.method === 'model/list') {
    return send({
      id: m.id,
      result: {
        data: [{
          id: 'gpt-5.4',
          model: 'gpt-5.4',
          displayName: 'GPT-5.4',
          isDefault: true,
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
        }],
      },
    });
  }
  if (m.method === 'config/read') return send({ id: m.id, result: { config: { model: 'gpt-5.4', model_reasoning_effort: 'high' } } });
  if (m.method === 'config/batchWrite') return send({ id: m.id, result: {} });
  if (m.method === 'account/read') return send({ id: m.id, result: { account: null, requiresOpenaiAuth: false } });
  if (m.method === 'account/rateLimits/read') return send({ id: m.id, result: { rateLimits: null } });
  if (m.method === 'mcpServerStatus/list') return send({ id: m.id, result: { data: [] } });
  if (m.method === 'skills/list') return send({ id: m.id, result: { data: [] } });
  if (m.method === 'app/installed') return send({ id: m.id, result: { apps: [] } });
  if (m.method === 'thread/list') {
    return send({
      id: m.id,
      result: {
        data: [{
          id: 't-repro',
          name: 'Agent-Web',
          cwd: ${JSON.stringify(workspaceDir)},
          model: modelMap.get('t-repro') || 'gpt-5.4',
          status: { type: 'idle' },
          createdAt: 1700000000,
          updatedAt: 1700000010,
        }],
      },
    });
  }
  if (m.method === 'thread/loaded/list') return send({ id: m.id, result: { data: ['t-repro'] } });
  if (m.method === 'thread/turns/list') return send({ id: m.id, result: { data: [], nextCursor: null } });
  if (m.method === 'thread/read') {
    const tid = m.params.threadId;
    return send({
      id: m.id,
      result: {
        thread: {
          id: tid,
          name: 'Agent-Web',
          cwd: ${JSON.stringify(workspaceDir)},
          path: ${JSON.stringify(path.join(tmpDir, 'rollout-repro.jsonl'))},
          model: modelMap.get(tid) || 'gpt-5.4',
          status: { type: 'idle' },
          createdAt: 1700000000,
          updatedAt: 1700000010,
          turns: [],
        },
      },
    });
  }
  if (m.method === 'thread/resume') {
    const tid = m.params.threadId;
    return send({
      id: m.id,
      result: {
        thread: {
          id: tid,
          name: 'Agent-Web',
          cwd: ${JSON.stringify(workspaceDir)},
          model: modelMap.get(tid) || 'gpt-5.4',
          status: { type: 'idle' },
          createdAt: 1700000000,
          updatedAt: 1700000010,
          turns: [],
        },
        collaborationMode: collabMap.get(tid) || null,
        model: modelMap.get(tid) || 'gpt-5.4',
      },
    });
  }
  if (m.method === 'thread/settings/update') {
    const tid = m.params.threadId;
    if ('collaborationMode' in m.params) {
      collabMap.set(tid, m.params.collaborationMode?.mode === 'plan' ? m.params.collaborationMode : null);
    }
    if (m.params.model) {
      modelMap.set(tid, m.params.model);
      const existing = collabMap.get(tid);
      if (existing?.mode === 'plan') {
        collabMap.set(tid, { ...existing, settings: { ...(existing.settings || {}), model: m.params.model } });
      }
    }
    send({
      method: 'thread/settings/updated',
      params: {
        threadId: tid,
        collaborationMode: collabMap.get(tid) || { mode: 'default', settings: { model: modelMap.get(tid) || 'gpt-5.4' } },
        threadSettings: { threadId: tid, model: modelMap.get(tid) || 'gpt-5.4', collaborationMode: collabMap.get(tid) || null },
      },
    });
    return send({ id: m.id, result: {} });
  }
  if (m.method === 'turn/start') {
    fs.writeFileSync(${JSON.stringify(path.join(tmpDir,'last-turn.json'))}, JSON.stringify(m.params));
    return send({id:m.id,result:{turn:{id:'queued-turn',status:'completed',items:[]}}});
  }
  send({ id: m.id, result: {} });
});
`, { mode: 0o755 });

  const dummyExternal = path.join(tmpDir, 'dummy-ext');
  await fs.writeFile(dummyExternal, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('1.5.9'); process.exit(0); }
process.exit(0);
`, { mode: 0o755 });

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const serverProc = spawn(process.execPath, ['src/server.mjs'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_REQUIRE_AUTH: '0',
      CWEB_CODEX_BIN: codexBin,
      CWEB_STATE_DIR: stateDir,
      CWEB_WORKSPACE: workspaceDir,
      CWEB_CONVERSATION_ROOT: path.join(tmpDir, 'conversations'),
      CWEB_COLLECTION_ROOT: path.join(tmpDir, 'collections'),
      CWEB_EXTERNAL_AGENTS: '1',
      CWEB_AGY_BIN: dummyExternal,
      CWEB_AGY_ACP: '0',
      CWEB_GEMINI_HOME: geminiHome,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverStderr = '';
  serverProc.stderr.on('data', (chunk) => { serverStderr = (serverStderr + chunk).slice(-4000); });
  const browser2 = await chromium.launch({
    executablePath: process.env.CWEB_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  const realPageErrors = [];
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Real server start timeout: ${serverStderr}`)), 15_000);
      serverProc.stdout.on('data', (chunk) => {
        if (String(chunk).includes('listening on')) { clearTimeout(timer); resolve(); }
      });
      serverProc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Real server exited ${code}: ${serverStderr}`)); });
    });

    const context = await browser2.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
    await context.addInitScript(() => {
      localStorage.setItem('cweb_lang', 'zh');
      localStorage.setItem('cweb_last_thread', 't-repro');
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => realPageErrors.push(err.message));

    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (
      window.__cwebAppBridge?.getState()?.currentThread?.id === 't-repro'
      && !window.__cwebAppBridge.getState().composerSelectionPending
      && Array.from(document.querySelectorAll('#modelSelect option')).some((o) => o.value === 'agy/gemini-4-argon')
    ));

    // Switch to AGY model and enable Plan Mode from the composer palette
    await page.locator('#modelSelect').selectOption('agy/gemini-4-argon');
    await page.waitForFunction(() => (
      document.querySelector('#modelSelect')?.value === 'agy/gemini-4-argon'
      && window.__cwebAppBridge.getState().serverModelSettings?.threads?.['t-repro']?.model === 'agy/gemini-4-argon'
      && document.querySelector('#configSyncStatus')?.dataset?.state === 'configSynced'
    ));

    await page.locator('#prompt').fill('@');
    const planItem = page.locator('#composerPaletteItems .composer-palette-item', { hasText: '计划模式' }).first();
    await planItem.waitFor({ state: 'visible' });
    await planItem.click();
    await page.waitForFunction(() => document.querySelector('#planModeToggle')?.getAttribute('aria-pressed') === 'true');

    // Exact reported crash repro: with Plan Mode enabled on AGY, switch back to native Codex (gpt-5.4)
    await page.locator('#modelSelect').selectOption('gpt-5.4');
    await page.waitForFunction(() => (
      document.querySelector('#modelSelect')?.value === 'gpt-5.4'
      && window.__cwebAppBridge.getState().serverModelSettings?.threads?.['t-repro']?.model === 'gpt-5.4'
      && document.querySelector('#configSyncStatus')?.dataset?.state === 'configSynced'
    ));
    await new Promise((r) => setTimeout(r, 250));

    const errorToasts = await page.locator('.toast.error').allTextContents();
    assert.deepEqual(errorToasts, [], `Unexpected error toast after AGY Plan -> Codex switch: ${JSON.stringify(errorToasts)}`);
    const syncState = await page.locator('#configSyncStatus').getAttribute('data-state');
    assert.equal(syncState, 'configSynced', `Expected configSynced status without red ! error badge, got ${syncState}`);
    assert.equal(await page.locator('#planModeToggle').getAttribute('aria-pressed'), 'true', 'Plan Mode chip must remain active when switching AGY -> Codex');

    // Reload page against real server and confirm both Codex model and Plan Mode chip persist
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (
      window.__cwebAppBridge?.getState()?.currentThread?.id === 't-repro'
      && !window.__cwebAppBridge.getState().composerSelectionPending
    ));
    assert.equal(await page.locator('#modelSelect').inputValue(), 'gpt-5.4');
    assert.equal(await page.locator('#planModeToggle').getAttribute('aria-pressed'), 'true');

    // Switch to agy/* with Plan Mode active -> preserves Plan Mode cleanly without error toast
    await page.locator('#modelSelect').selectOption('agy/gemini-4-argon');
    await page.waitForFunction(() => (
      document.querySelector('#modelSelect')?.value === 'agy/gemini-4-argon'
      && document.querySelector('#planModeToggle')?.getAttribute('aria-pressed') === 'true'
      && document.querySelector('#configSyncStatus')?.dataset?.state === 'configSynced'
    ));
    assert.deepEqual(await page.locator('.toast.error').allTextContents(), []);
    const queued=await context.request.post(origin+'/api/external-queue',{headers:{origin},data:{
      threadId:'t-repro', model:'gpt-5.4', effort:'high', serviceTierForTurn:'priority',
      clientUserMessageId:'tier-queue', text:'queued', input:[{type:'text',text:'queued'}],
    }});
    assert.ok(queued.ok(), await queued.text());
    const recorded=path.join(tmpDir,'last-turn.json');
    for(let i=0;i<100;i++){
      if(await fs.stat(recorded).then(()=>true,()=>false))break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(JSON.parse(await fs.readFile(recorded,'utf8')).serviceTierForTurn,'priority');
    assert.deepEqual(realPageErrors, []);

    console.log('PASS e2e real-server AGY plan-mode -> Codex model switch');
    await context.close();
  } finally {
    await browser2.close();
    if (serverProc.exitCode === null) serverProc.kill('SIGTERM');
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

await runRealServerPlanSwitchE2E();
