import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { SubmittedInputs } from '../../src/submitted-inputs.mjs';
import { HistoryAssets } from '../../src/history-assets.mjs';

// No real API/model calls: reproduce the native ack -> long compaction ->
// delayed userMessage sequence with the real receipt store and browser UI.
const root = fileURLToPath(new URL('../../public/', import.meta.url));
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-native-gap-'));
const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://fixture'), file = path.resolve(root, url.pathname === '/' ? 'index.html' : `.${url.pathname}`);
    if (!file.startsWith(root)) throw new Error('path');
    response.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
    response.end(await fs.readFile(file));
  } catch { response.writeHead(404); response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
const methods = { requests: Object.entries({
  'thread/list': ['limit', 'cursor'], 'thread/read': ['threadId', 'includeTurns'], 'thread/resume': ['threadId', 'excludeTurns'],
  'thread/turns/list': ['threadId', 'limit', 'cursor', 'itemsView', 'sortDirection'],
  'thread/items/list': ['threadId', 'turnId', 'limit', 'cursor', 'sortDirection'],
  'thread/loaded/list': [], 'turn/start': ['threadId', 'input', 'model', 'effort', 'clientUserMessageId'],
  'model/list': [], 'config/read': [], 'account/read': [], 'account/rateLimits/read': [],
}).map(([method, parameterNames]) => ({ method, parameterNames })), notifications: [], serverRequests: [], serverNotifications: [] };
const errors = [];
try {
  for (const width of [390, 1440]) {
    const stateRoot = path.join(temporary, String(width)); let receipts = new SubmittedInputs(stateRoot);
    const assets = new HistoryAssets(path.join(stateRoot, 'assets'));
    const contexts = [], starts = []; let archiveRejectionStatus = 0;
    const previous = { id: 'previous', status: 'completed', startedAt: 1700000000, completedAt: 1700000010, items: [
      { id: 'previous-user', type: 'userMessage', content: [{ type: 'text', text: 'previous message' }] },
      { id: 'previous-answer', type: 'agentMessage', text: 'previous response' },
    ] };
    const thread = { id: 'fixture', name: 'User', cwd: '/fixture', model: 'fixture-model', historyMode: 'paginated', status: { type: 'idle' }, createdAt: 1700000000, updatedAt: 1700000010, turns: [previous] };
    const background={id:'background',name:'Background',cwd:'/fixture',status:{type:'active'},activeTurnId:'background-turn',activeTurnStartedAt:1700000000,turns:[{id:'background-turn',status:'inProgress',startedAt:1700000000,items:[]}]};
    async function openBrowser() {
      const context = await browser.newContext({ viewport: { width, height: 900 }, locale: 'zh-CN' }); contexts.push(context);
      await context.addInitScript(() => {
        localStorage.setItem('cweb_lang', 'zh'); localStorage.setItem('cweb_last_thread', 'fixture');
        window.__events = [];
        window.EventSource = class {
          static CLOSED = 2;
          constructor() { this.readyState = 1; window.__events.push(this); setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected', payload: { codexReady: true, runtimeBootId: 'fixture', pendingServerRequests: [], activePlans: [] } }) }), 20); }
          close() { this.readyState = 2; } addEventListener() {} removeEventListener() {}
        };
      });
      const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/**', async route => {
        const url = new URL(route.request().url()); let body = {};
        if (url.pathname === '/api/session') body = { authenticated: true, authRequired: false };
        else if (url.pathname === '/api/meta') body = { app: 'codex-app-server-web', version: 'fixture', status: 'ready', workspace: '/fixture', runtime: { bootId: 'fixture' }, access: { profile: 'full' }, control: { webWriteEnabled: true, autonomousMode: false }, schema: { codexVersion: 'fixture', clientRequests: methods.requests.length, schemaDigest: 'fixture' }, capabilities: {} };
        else if (url.pathname === '/api/methods') body = methods;
        else if (url.pathname === '/api/control') body = { control: { webWriteEnabled: true, autonomousMode: false } };
        else if (url.pathname === '/api/model-settings') body = { scopes: {}, threads: {} };
        else if (url.pathname === '/api/context-settings') body = { enabled: false };
        else if (url.pathname === '/api/collections') body = { collections: [], locations: [] };
        else if (url.pathname === '/api/external-queue') body = { threadId: thread.id, queue: [] };
        else if (url.pathname === '/api/rpc') {
          const { method, params = {} } = route.request().postDataJSON(); let result = {};
          if (method === 'thread/list') result = { data: Boolean(params.archived) === Boolean(thread.archived) ? [{ ...thread, turns: [] },{...background,turns:[]}] : [] };
          else if (['thread/read', 'thread/resume'].includes(method)) result = { thread: { ...thread, turns: params.includeTurns ? thread.turns : [] } };
          else if (method === 'thread/turns/list') result = { data: [...(params.threadId==='background'?background.turns:thread.turns)].reverse().map(turn => ({ ...turn, itemsView: params.itemsView || 'summary', items: turn.items.filter(item => ['userMessage', 'agentMessage'].includes(item.type)) })), nextCursor: null };
          else if (method === 'thread/items/list') result = { data: [...(thread.turns.find(turn => turn.id === params.turnId)?.items || [])].reverse(), nextCursor: null };
          else if (method === 'thread/loaded/list') result = { data: [thread.id] };
          else if (method === 'turn/start' && archiveRejectionStatus) {
            const message = archiveRejectionStatus === 409 ? '会话已归档，请先取消归档。此次消息未提交。' : 'session fixture is archived. Run `codex unarchive fixture` to unarchive it first.';
            await route.fulfill({ status: archiveRejectionStatus, contentType: 'application/json', body: JSON.stringify({ error: archiveRejectionStatus === 409 ? 'THREAD_ARCHIVED' : 'CODEX_RPC_ERROR', message, rpc: { code: -32600, message } }) });
            return;
          }
          else if (method === 'turn/start') result = await receipts.submit(method, params, async () => {
            starts.push(params);
            const turn = { id: 'compacting-turn', status: 'inProgress', startedAt: Math.floor(Date.now() / 1000), items: [] };
            thread.turns.push(turn); thread.status = { type: 'active' }; return { turn };
          });
          else if (method === 'model/list') result = { data: [{ id: 'fixture-model', model: 'fixture-model', displayName: 'Fixture model', isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: null }] };
          else if (method === 'config/read') result = { config: { model: 'fixture-model' } };
          else if (method === 'account/read') result = { account: null, requiresOpenaiAuth: false };
          if (['thread/read', 'thread/turns/list', 'thread/items/list'].includes(method)) result = await assets.present(await receipts.present(method, params, result));
          body = { result };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
      await page.goto(base, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => { const s = window.__cwebAppBridge?.getState(); return s?.currentThread?.id === 'fixture' && !s.composerSelectionPending && !s.runtimeSettingsLoading && !s.historyItemsInFlight.size; });
      return page;
    }
    try {
      const page = await openBrowser();
      await page.locator('#prompt').fill('This accepted input must survive compaction and refresh');
      await page.locator('#send').click();
      await page.waitForFunction(() => !window.__cwebAppBridge.getState().pendingSubmission);
      assert.equal(starts.length, 1);
      // Simulate waiting longer than the old delivery timeout without sleeps.
      thread.turns.at(-1).startedAt -= 190;
      receipts = new SubmittedInputs(stateRoot);
      for (let reload = 0; reload < 2; reload++) {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('[data-turn-id="compacting-turn"]').waitFor();
        assert.equal(await page.locator('[data-turn-id="compacting-turn"] .message.user').count(), 1, 'reload during compaction must retain exactly one accepted input');
        assert.match(await page.locator('[data-turn-id="compacting-turn"]').innerText(), /This accepted input must survive/);
      }
      const fresh = await openBrowser();
      assert.equal(await fresh.locator('[data-turn-id="compacting-turn"] .message.user').count(), 1, 'new browser without localStorage recovers the accepted input');
      const turn = thread.turns.at(-1);
      const input = { id: 'native-user', type: 'userMessage', clientId: starts[0].clientUserMessageId, content: starts[0].input };
      turn.items.push(input);
      await page.evaluate(({ turnId, item }) => {
        for (const source of window.__events) if (source.readyState !== 2) for (const method of ['item/started', 'item/completed']) source.onmessage?.({ data: JSON.stringify({ type: 'notification', payload: { method, params: { threadId: 'fixture', turnId, item } } }) });
      }, { turnId: turn.id, item: input });
      await page.locator('[data-item-id="native-user"]').waitFor();
      assert.equal(await page.locator('[data-turn-id="compacting-turn"] .message.user').count(), 1, 'native clientId echo replaces receipt, including started/completed replay');
      await page.evaluate(({turnId,startedAt})=>{
        const state=window.__cwebAppBridge.getState();
        const row=state.threads.find(t=>t.id==='fixture');row.activeTurnId=turnId;row.activeTurnStartedAt=startedAt;row.status={type:'active'};
        for(const source of window.__events)if(source.readyState!==2)for(const [threadId,id] of [['fixture',turnId],['background','background-turn']])source.onmessage?.({data:JSON.stringify({type:'notification',payload:{method:'turn/started',params:{threadId,turn:{id,status:'inProgress',startedAt}}}})});
      },{turnId:turn.id,startedAt:turn.startedAt});
      background.turns[0].status='completed';background.turns[0].completedAt=Math.floor(Date.now()/1000);
      turn.items.push({ id: 'answer', type: 'agentMessage', text: 'Native final answer' }); turn.status = 'completed'; turn.completedAt = Math.floor(Date.now() / 1000); thread.status = { type: 'idle' };
      // Drop only the completion notification while keeping SSE connected.
      // Neither the header nor either sidebar row may need a browser reload.
      await page.waitForFunction(()=>['fixture','background'].every(id=>document.querySelector(`#threadList [data-thread-id="${id}"]`)?.dataset.activity==='idle')&&!document.querySelector('#statusLine')?.textContent.includes('运行中'),{},{timeout:25000});
      console.log(`PASS ${width}px: lost terminal SSE reconciles selected header and both sidebar rows without refresh`);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[data-item-id="answer"]').waitFor();
      assert.equal(await page.locator('[data-turn-id="compacting-turn"] .message.user').count(), 1);
      assert.equal(starts.length, 1, 'all refresh/reconciliation must stay read-only');
      assert.deepEqual(await receipts.read(thread.id), []);
      assert.equal(await page.locator('[data-item-id="previous-user"]').count(), 1, 'previous history remains visible');
      for (const status of [409, 502]) {
        archiveRejectionStatus = status;
        await page.locator('#prompt').fill(`Rejected archived draft ${status}`);
        await page.locator('#send').click();
        await page.waitForFunction(text => { const s = window.__cwebAppBridge.getState(); return !s.pendingSubmission && !s.delivery && document.querySelector('#prompt').value === text; }, `Rejected archived draft ${status}`);
        assert.equal(await page.locator('#send').isDisabled(), false, 'definite rejection releases the send control');
        assert.equal(await page.locator('[data-optimistic-user="1"]').count(), 0, 'rejected input cannot remain as an accepted ghost turn');
        assert.equal(starts.length, 1, 'rejected requests never run or auto-retry a model');
      }
      thread.archived = true;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.__cwebAppBridge?.getState().currentThread?.archived === true);
      assert.match(await page.locator('#statusLine').innerText(), /已归档/);
      assert.equal(await page.locator('#threadList [data-thread-id="fixture"]').count(), 0, 'archived selected thread stays out of recents');
      console.log(`PASS ${width}px: ack before compaction; two reloads; restart; new browser; native clientId echo; one message, one send, previous history intact`);
      console.log(`PASS ${width}px: archive 409 and legacy 502 release confirming state, restore draft, and never submit; archived header and recent-list boundary`);
    } finally { for (const context of contexts) await context.close(); }
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); await fs.rm(temporary, { recursive: true, force: true }); }
