import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { HistoryAssets } from '../../src/history-assets.mjs';

// A private static fixture with intercepted APIs; no real gateway, threads,
// uploads or model calls are reached by this browser regression.
const root = fileURLToPath(new URL('../../public/', import.meta.url));
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-history-delivery-'));
const server = http.createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://fixture').pathname;
    const target = path.resolve(root, pathname === '/' ? 'index.html' : `.${pathname}`);
    if (!target.startsWith(root)) throw new Error('path');
    response.setHeader('content-type', target.endsWith('.js') ? 'text/javascript' : target.endsWith('.css') ? 'text/css' : 'text/html');
    response.end(await fs.readFile(target));
  } catch { response.writeHead(404); response.end('not found'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH || chromium.executablePath(), args: ['--no-sandbox'] });
const base = `http://127.0.0.1:${server.address().port}`;
const fields = {
  'thread/list': ['limit', 'cursor'], 'thread/read': ['threadId', 'includeTurns'], 'thread/resume': ['threadId', 'excludeTurns'],
  'thread/turns/list': ['threadId', 'limit', 'cursor', 'itemsView', 'sortDirection'],
  'thread/items/list': ['threadId', 'turnId', 'limit', 'cursor', 'sortDirection'],
  'thread/searchOccurrences': ['threadId', 'searchTerm', 'limit', 'cursor'],
  'thread/loaded/list': [], 'turn/start': ['threadId', 'input', 'model', 'effort', 'clientUserMessageId'],
  'model/list': [], 'config/read': [], 'account/read': [], 'account/rateLimits/read': [],
};
const methods = { requests: Object.entries(fields).map(([method, parameterNames]) => ({ method, parameterNames })), notifications: [], serverRequests: [], serverNotifications: [] };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const errors = [];
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const assetRoot = path.join(out, `assets-${viewport.width}`);
    let assets = new HistoryAssets(assetRoot);
    const context = await browser.newContext({ viewport, locale: 'zh-CN' });
    await context.addInitScript(() => {
      localStorage.setItem('cweb_lang', 'zh'); localStorage.setItem('cweb_last_thread', 'fixture');
      window.__fixtureEvents = [];
      window.EventSource = class {
        static CLOSED = 2;
        constructor() {
          this.readyState = 1; window.__fixtureEvents.push(this);
          setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'connected', payload: { codexReady: true, runtimeBootId: 'fixture', pendingServerRequests: [], activePlans: [] } }) }), 20);
        }
        close() { this.readyState = 2; } addEventListener() {} removeEventListener() {}
      };
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const work = Array.from({ length: 70 }, (_, i) => ({ id: `work-${i}`, type: 'commandExecution', command: `echo work-${i}`, status: 'completed', aggregatedOutput: `Output ${i}`, exitCode: 0 }));
    const turn = { id: 'active-turn', status: 'inProgress', startedAt: Math.floor(Date.now() / 1000), items: [
      { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Load all work without losing live messages' }] },
      ...work.slice(0, 35), { id: 'comment', type: 'agentMessage', phase: 'commentary', text: 'Checkpoint commentary' }, ...work.slice(35),
    ] };
    const thread = { id: 'fixture', name: 'History loading fixture', cwd: '/fixture/workspace', model: 'fixture-model', createdAt: 1700000000, updatedAt: 1700000000, status: { type: 'active' }, turns: [turn] };
    const pages = new Map(), reads = [], starts = []; let sequence = 0, invalidate = false, live = 0, uploads = 0;
    const extraThreads = new Map();
    const queuePosts = [], queueReads = [], deliveries = new Map(); let externalQueue = [], queueMode = 'normal', receiptVisible = false;
    const emit = (method, params) => page.evaluate(({ method, params }) => {
      for (const source of window.__fixtureEvents) if (source.readyState !== 2) source.onmessage?.({ data: JSON.stringify({ type: 'notification', payload: { method, params }, at: Date.now() }) });
    }, { method, params });
    const reconnect = () => page.evaluate(async () => {
      for (const source of window.__fixtureEvents) if (source.readyState !== 2) await source.onmessage?.({ data: JSON.stringify({ type: 'connected', payload: { codexReady: true, runtimeBootId: 'fixture', pendingServerRequests: [], activePlans: [] } }) });
    });
    const queueEvent = payload => page.evaluate(async payload => {
      for (const source of window.__fixtureEvents) if (source.readyState !== 2) await source.onmessage?.({ data: JSON.stringify({ type: 'externalQueueChanged', payload }) });
    }, payload);
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url()); let payload; try { payload = request.postDataJSON(); } catch {}
      if (url.pathname.startsWith('/api/history-assets/')) {
        const asset = await assets.read(url.pathname.split('/').at(-1));
        await route.fulfill(asset ? { status: 200, contentType: asset.mime, body: asset.bytes } : { status: 404, body: '' });
        return;
      }
      let body = {};
      if (url.pathname === '/api/session') body = { authenticated: true, authRequired: false };
      else if (url.pathname === '/api/meta') body = { app: 'codex-app-server-web', version: 'fixture', status: 'ready', workspace: '/fixture/workspace', runtime: { bootId: 'fixture' }, access: { profile: 'full' }, control: { webWriteEnabled: true, autonomousMode: false }, schema: { codexVersion: 'fixture', clientRequests: Object.keys(fields).length, schemaDigest: 'fixture-schema' }, capabilities: { experimentalApi: false, mcpAppsHost: false, fileUploads: { supported: true, localImageInput: true } } };
      else if (url.pathname === '/api/methods') body = methods;
      else if (url.pathname === '/api/control') body = { control: { webWriteEnabled: true, autonomousMode: false } };
      else if (url.pathname === '/api/model-settings') body = { scopes: {}, threads: {} };
      else if (url.pathname === '/api/context-settings') body = { enabled: false, thresholdTokens: 200000 };
      else if (url.pathname === '/api/collections') body = { collections: [], locations: [] };
      else if (url.pathname === '/api/external-queue/recover') {
        assert.equal(request.method(), 'POST');
        assert.equal(payload.threadId, 'fixture');
        assert.equal(payload.clientUserMessageId, queuePosts.at(-1).clientUserMessageId);
        body = { ...payload, recovered: true, queue: [], delivery: null };
      }
      else if (url.pathname === '/api/external-queue') {
        if (request.method() === 'POST') {
          queuePosts.push(payload);
          if (queueMode === 'never-admitted') { await route.abort('failed'); return; }
          const entry = { ...payload, id: payload.clientUserMessageId, queuedAt: Date.now() };
          externalQueue.push(entry);
          if (queueMode === 'sse-lost') {
            await delay(120);
            await queueEvent({ threadId: 'fixture', queue: externalQueue, reason: 'enqueued', entry });
            await route.fulfill({ status: 200, contentType: 'application/json', body: '{' }); return;
          }
          if (queueMode === 'unknown-consumed') {
            externalQueue = [];
            deliveries.set(entry.id, { id: entry.id, clientUserMessageId: entry.id, turnId: turn.id, steered: true, deliveredAt: Date.now() });
            await route.fulfill({ status: 200, contentType: 'application/json', body: '{' }); return;
          }
          body = { ok: true, threadId: 'fixture', queue: externalQueue, entry };
        } else {
          const clientId = url.searchParams.get('clientUserMessageId'); queueReads.push(clientId);
          body = { threadId: 'fixture', queue: externalQueue, ...(clientId ? { delivery: receiptVisible ? deliveries.get(clientId) || null : null } : {}) };
        }
      }
      else if (url.pathname === '/api/attachments') {
        const filePath = `/fixture/upload-${++uploads}.png`, bytes = request.postDataBuffer();
        const localImagePreviewReady = Boolean(await assets.registerLocalImage(filePath, bytes));
        body = { attachment: { path: filePath, bytes: bytes.length, localImagePreviewReady } };
      }
      else if (url.pathname === '/api/rpc') {
        const { method, params = {} } = payload || {};
        const extra = extraThreads.get(params.threadId);
        if (extra && method==='thread/searchOccurrences') body = {result:{
          data:[{turnId:extra.turns[0].id,snippet:'match in tool output'}],nextCursor:null}};
        else if (extra && ['thread/read','thread/resume'].includes(method)) body = {result:{thread:{...thread,id:params.threadId,turns:[],status:extra.status}}};
        else if (extra && method === 'thread/turns/list') body = {result:{data:extra.turns,nextCursor:null}};
        else if (extra?.readPage && method === 'thread/items/list') {
          const result = await extra.readPage(params, request.headers()['x-cweb-history-detail']);
          if (result.error) {
            await route.fulfill({status:result.status,contentType:'application/json',body:JSON.stringify({error:result.error})});
            return;
          }
          body = {result};
        }
        else if (extra && method === 'thread/items/list') {
          await extra.onRead?.();
          body = {result:{data:extra.items.map(item=>({turnId:params.turnId,item})).reverse(),nextCursor:null}};
        }
        else if (method === 'thread/list') body = { result: { data: [{ ...thread, turns: [] }] } };
        else if (method === 'thread/read' || method === 'thread/resume') body = { result: { thread: { ...thread, turns: params.includeTurns === true ? thread.turns : [] } } };
        else if (method === 'thread/turns/list') body = { result: { data: thread.turns.map(row => ({ ...row, itemsView: params.itemsView, items: params.itemsView === 'summary' ? row.items.filter(item => ['userMessage', 'agentMessage'].includes(item.type)) : [] })), nextCursor: null } };
        else if (method === 'thread/items/list') {
          reads.push(params); const [snapshotId, cursor] = String(params.cursor || '').split(':');
          const historyTurn = thread.turns.find(row => row.id === params.turnId) || turn;
          const snapshot = pages.get(snapshotId) || { id: String(++sequence), items: structuredClone(historyTurn.items).reverse() }, start = Number(cursor) || 0, end = start + (params.limit || 32);
          pages.set(snapshot.id, snapshot);
          body = { result: { data: snapshot.items.slice(start, end), nextCursor: end < snapshot.items.length ? `${snapshot.id}:${end}` : null } };
          if (invalidate) {
            const next = { id: 'live-answer', type: 'agentMessage', phase: 'commentary', text: `Newer live text ${++live}` };
            const oldIndex = turn.items.findIndex(item => item.id === next.id);
            if (oldIndex >= 0) turn.items[oldIndex] = next; else turn.items.push(next);
            await emit('item/completed', { threadId: 'fixture', turnId: turn.id, item: next });
          }
          await delay(30);
        } else if (method === 'thread/loaded/list') body = { result: { data: ['fixture'] } };
        else if (method === 'turn/start') {
          starts.push(params);
          const next = { id: 'fixture-next', status: 'inProgress', startedAt: Math.floor(Date.now() / 1000), items: [{ type: 'userMessage', id: 'image-user', content: structuredClone(params.input) }] };
          thread.turns.push(next); body = { result: { turn: next } };
        }
        else if (method === 'model/list') body = { result: { data: [{ id: 'fixture-model', model: 'fixture-model', displayName: 'Fixture model', isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: null }] } };
        else if (method === 'config/read') body = { result: { config: { model: 'fixture-model' } } };
        else if (method === 'account/read') body = { result: { account: null, requiresOpenaiAuth: false } };
        else body = { result: {} };
        if (['thread/read', 'thread/resume', 'thread/turns/list', 'thread/items/list'].includes(method)) body.result = await assets.present(body.result);
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    try {
      await page.goto(base, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const state = window.__cwebAppBridge?.getState();
        return state?.currentThread?.id === 'fixture' && !state.composerSelectionPending && !state.runtimeSettingsLoading && state.historyItemsInFlight.size === 0 && state.currentThread.turns[0].items.some(item => item.type === 'commandExecution');
      });
      const block = page.locator('[data-turn-id="active-turn"]');
      assert.equal(reads.length, 1, 'automatic quick preview remains one tail page');
      assert.equal(await block.locator('.work-group[open]').count(), 0, 'automatic hydration keeps work folded');
      invalidate = true;
      const toggle = block.locator('.history-items-toggle'), load = block.locator('.history-items-load');
      assert.equal(await load.isVisible(), false);
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      assert.equal(reads.length, 1, 'the first tap only discloses what will be read');
      const a = await toggle.boundingBox(), b = await load.boundingBox();
      assert.ok(b.x >= a.x + a.width || b.y >= a.y + a.height, 'tap targets must not overlap');
      assert.ok(b.width < viewport.width / 2, 'a compact deliberate action, never a full-width hit area');
      if (viewport.width < 760) assert.ok(Math.min(a.height, b.height) >= 44);
      await toggle.press('Escape');
      assert.equal(await load.isVisible(), false);
      await toggle.press('Enter');
      await load.click();
      await page.waitForFunction(() => {
        const state = window.__cwebAppBridge.getState();
        return state.historyItemsInFlight.size === 0 && state.currentThread.turns[0].items.filter(item => item.type === 'commandExecution').length === 70;
      });
      assert.equal(await block.locator('.work-group').count(), 2);
      assert.equal(await block.locator('.work-group[open]').count(), 0, 'explicit full loading keeps work groups folded by default');
      assert.equal(reads.length, 3, 'one click resumes the one-page preview and finishes its three-page fixed snapshot');
      assert.equal(await block.locator('[data-item-id="live-answer"] .message-body').innerText(), `Newer live text ${live}`);
      assert.equal(await page.evaluate(() => window.__cwebAppBridge.getState().currentThread.turns[0].itemsView), 'full', 'snapshot EOF finishes loading despite SSE updates on every page');
      assert.equal(await page.evaluate(() => window.__cwebAppBridge.getState().historyTurnItemsCache.has('fixture:active-turn')), false, 'freshness and completeness stay independent');
      assert.equal(await block.locator('.history-items-load').count(), 0, 'one full-load click removes the load control, not just its temporary progress label');
      const updated = { ...turn.items.find(item => item.id === 'work-68'), aggregatedOutput: 'Newest same-ID work after full loading' };
      turn.items[turn.items.findIndex(item => item.id === updated.id)] = updated;
      await emit('item/completed', { threadId: thread.id, turnId: turn.id, item: updated });
      const offline = Array.from({ length: 70 }, (_, i) => ({ id: `offline-${i}`, type: 'commandExecution', command: `echo offline-${i}`, status: 'completed' }));
      const newest = { id: 'newest-live-work', type: 'commandExecution', command: 'echo newest', status: 'completed' };
      turn.items.push(...offline, newest);
      await emit('item/completed', { threadId: thread.id, turnId: turn.id, item: newest });
      assert.equal(await block.locator('.history-items-load').count(), 0, 'new SSE work never invalidates the completed historical prefix');
      const beforeGap = reads.length;
      await reconnect();
      await page.waitForFunction(() => {
        const state = window.__cwebAppBridge.getState();
        return state.historyItemsInFlight.size === 0 && state.currentThread.turns[0].items.some(item => item.id === 'offline-0');
      });
      assert.equal(reads.length - beforeGap, 3, 'reconnect fills all 70 missed items through the real saved boundary, not the newer live item');
      assert.deepEqual(await page.evaluate(() => window.__cwebAppBridge.getState().currentThread.turns[0].items.map(item => item.id)), turn.items.map(item => item.id));
      assert.equal(await page.evaluate(() => window.__cwebAppBridge.getState().currentThread.turns[0].items.find(item => item.id === 'work-68').aggregatedOutput), updated.aggregatedOutput);
      assert.equal(await block.locator('.history-items-load').count(), 0);
      assert.equal(await block.locator('.work-group[open]').count(), 0);
      invalidate = false;
      const silent = Array.from({ length: 66 }, (_, i) => ({ id: `silent-offline-${i}`, type: 'commandExecution', command: `echo silent-${i}`, status: 'completed' }));
      turn.items.push(...silent);
      const freshFinal = { ...turn.items.find(item => item.id === 'live-answer'), phase: 'final_answer', text: 'Fresh persisted final from the silent interval' };
      turn.items[turn.items.findIndex(item => item.id === freshFinal.id)] = freshFinal;
      const beforeSilentGap = reads.length;
      await reconnect();
      await page.waitForFunction(() => {
        const state = window.__cwebAppBridge.getState();
        return state.historyItemsInFlight.size === 0 && state.currentThread.turns[0].items.some(item => item.id === 'silent-offline-0');
      });
      assert.equal(reads.length - beforeSilentGap, 3, 'a reconnect without any new SSE also fills every offline page');
      assert.deepEqual(await page.evaluate(() => window.__cwebAppBridge.getState().currentThread.turns[0].items.map(item => item.id)), turn.items.map(item => item.id));
      assert.equal(await page.evaluate(() => window.__cwebAppBridge.getState().currentThread.turns[0].itemsView), 'full');
      assert.equal(await block.locator('[data-item-id="live-answer"] .message-body').innerText(), freshFinal.text, 'fresh authoritative text supersedes live records retained before the read started');
      assert.equal(await page.evaluate(() => window.__cwebAppBridge.getState().currentThread.turns[0].items.find(item => item.id === 'live-answer').phase), 'final_answer');
      assert.equal(await block.locator('.history-items-load').count(), 0);
      const groupCount = await block.locator('.work-group').count(), beforeArrows = reads.length;
      for (let index = 0; index < groupCount; index++) {
        await block.locator('.work-group-summary').nth(index).click();
        await block.locator('.work-group').nth(index).locator('.work-group-items > .item').first().waitFor();
      }
      assert.equal(await block.locator('.work-group[open]').count(), groupCount, 'users expand work with the group arrows');
      assert.equal(await block.locator('.work-group-items > .item').count(), 207);
      assert.equal(reads.length, beforeArrows, 'opening a fully loaded group never starts another historical read');
      const scrollToggle = page.locator('.composer-right > #autoScrollToggle');
      const timeline = page.locator('#timeline');
      await scrollToggle.click();
      assert.equal(await scrollToggle.getAttribute('aria-pressed'), 'false');
      await timeline.evaluate(el => { el.scrollTop = 0; });
      assert.ok(await timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop > 200));
      await scrollToggle.click();
      await page.waitForFunction(() => {
        const el = document.querySelector('#timeline');
        return el.scrollHeight - el.clientHeight - el.scrollTop < 2;
      }, null, { timeout: 3000 });
      assert.equal(await scrollToggle.getAttribute('aria-pressed'), 'true');
      await block.locator('.work-group-summary').first().click();
      const beforeSummary = reads.length;
      await reconnect();
      await page.waitForFunction(() => window.__cwebAppBridge.getState().historyItemsInFlight.size === 0);
      assert.equal(reads.length - beforeSummary, 1, 'an unchanged summary refresh checks only the overlapping tail page');
      assert.equal(await block.locator('.work-group[open]').count(), groupCount - 1, 'summary refresh keeps separate manual expansion choices');
      assert.equal(await block.locator('.history-items-load').count(), 0);
      for (let index = 1; index < groupCount; index++) await block.locator('.work-group-summary').nth(index).click();
      assert.equal(await block.locator('.work-group[open]').count(), 0, 'users can still collapse all work after full loading');
      turn.status = 'completed'; turn.completedAt = Math.floor(Date.now() / 1000);
      await emit('turn/completed', { threadId: 'fixture', turn });
      await page.waitForFunction(() => document.querySelector('[data-turn-id="active-turn"] .turn-header-state')?.classList.contains('completed'));
      await emit('thread/status/changed', { threadId: 'fixture', status: { type: 'active' } });
      assert.equal(await block.locator('.turn-header-state.active').count(), 0, 'thread-level activity does not resurrect the completed turn');
      await page.screenshot({ path: path.join(out, `work-loaded-${viewport.width}.png`), fullPage: true });
      thread.status = { type: 'idle' };
      await emit('thread/status/changed', { threadId: 'fixture', status: thread.status });
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK8sAAAAASUVORK5CYII=', 'base64');
      await page.locator('#attachmentInput').setInputFiles([1, 2, 3].map(index => ({ name: `image-${index}.png`, mimeType: 'image/png', buffer: png })));
      await page.waitForFunction(() => {
        const attachments = window.__cwebAppBridge.getState().attachments;
        return attachments.length === 3 && attachments.every(item => item.remotePath && item.dataUrl);
      });
      assert.equal(await page.locator('.attachment-chip img').count(), 3, 'uploaded images retain browser previews');
      await page.locator('#prompt').fill('Inspect the uploaded fixture images');
      await page.locator('#send').click();
      await page.waitForFunction(() => !window.__cwebAppBridge.getState().pendingSubmission);
      assert.equal(starts.length, 1);
      assert.deepEqual(starts[0].input.filter(item => item.type !== 'text').map(item => item.type), ['localImage', 'localImage', 'localImage']);
      assert.ok(Buffer.byteLength(JSON.stringify(starts[0])) < 2048);
      const imageTurn = thread.turns.at(-1);
      const liveUser = page.locator('[data-item-id="image-user"]');
      const verifyLiveImages = async stage => {
        await liveUser.first().waitFor({ state: 'attached', timeout: 3500 });
        assert.equal(await liveUser.count(), 1, stage + ' should replace the optimistic bubble exactly once');
        assert.equal(await liveUser.locator('.message-image').count(), 3, stage + ' should retain all images without reloading');
        await page.waitForFunction(() => {
          const images = [...document.querySelectorAll('[data-item-id="image-user"] .message-image')];
          images.at(-1)?.scrollIntoView({ block: 'center' });
          return images.length === 3 && images.every(image => image.complete && image.naturalWidth > 0);
        }, null, { timeout: 4500 });
      };
      await emit('turn/started', { threadId: thread.id, turn: imageTurn });
      for (const method of ['item/started', 'item/completed']) {
        await emit(method, { threadId: thread.id, turnId: imageTurn.id, item: imageTurn.items[0] });
        await verifyLiveImages(method);
      }
      imageTurn.status = 'completed'; imageTurn.completedAt = Math.floor(Date.now() / 1000);
      await emit('turn/completed', { threadId: thread.id, turn: imageTurn });
      await verifyLiveImages('turn/completed');
      assets = new HistoryAssets(assetRoot);
      await page.reload({ waitUntil: 'domcontentloaded' });
      const historyImages = page.locator('[data-item-id="image-user"] .message-image');
      await page.waitForFunction(() => {
        const state = window.__cwebAppBridge?.getState(), images = [...document.querySelectorAll('[data-item-id="image-user"] .message-image')];
        if (state?.composerSelectionPending || state?.historyItemsInFlight?.size || images.length !== 3) return false;
        images.at(-1).scrollIntoView({ block: 'center' });
        return images.every(image => image.complete && image.naturalWidth > 0);
      });
      assert.equal(await historyImages.count(), 3, 'persisted native localImage history keeps all previews after refresh and asset-cache restart');
      assert.deepEqual(imageTurn.items[0].content.filter(part => part.type !== 'text').map(part => part.type), ['localImage', 'localImage', 'localImage'], 'presentation never rewrites native history');
      turn.items = [turn.items.find(item => item.id === 'user'), ...work.slice(0, 35), turn.items.find(item => item.id === 'comment'), ...work.slice(35)];
      turn.status = 'inProgress'; delete turn.completedAt; thread.status = { type: 'active' }; thread.turns = [turn];
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => { const s = window.__cwebAppBridge?.getState(); return s?.currentThread?.id === 'fixture' && !s.composerSelectionPending && s.historyItemsInFlight.size === 0 && s.currentThread.turns[0].items.some(item => item.id === 'work-69'); });
      assert.equal(await block.locator('.work-group').count(), 1, 'the bounded preview initially has only the tail group');
      const beforeExpand = reads.length;
      await block.locator('.work-group-summary').click();
      await block.locator('.work-group[open] .item').first().waitFor();
      await delay(100);
      assert.equal(reads.length, beforeExpand, 'opening a visible group never fetches the rest of the turn');
      await block.locator('.history-items-toggle').click();
      await block.locator('.history-items-load').click();
      await block.locator('.history-items-placeholder').waitFor({ state: 'detached' });
      assert.equal(await block.locator('.work-group').count(), 2);
      assert.equal(await block.locator('.work-group').first().evaluate(group => group.open), false, 'prepending an earlier group does not transfer the tail expansion to index zero');
      assert.equal(await block.locator('.work-group').last().evaluate(group => group.open), true, 'the group containing the originally selected tail items remains open');
      const choices = await page.evaluate(() => [...window.__cwebAppBridge.getState().workGroupUserExpanded]);
      assert.ok(choices.includes('active-turn#item:work-35')); assert.ok(!choices.includes('active-turn#item:work-38'), 'preference migrates to the new native group boundary');
      await reconnect(); await page.waitForFunction(() => window.__cwebAppBridge.getState().historyItemsInFlight.size === 0);
      assert.equal(await block.locator('.work-group').first().evaluate(group => group.open), false);
      assert.equal(await block.locator('.work-group').last().evaluate(group => group.open), true, 'a later redraw uses the migrated stable preference');
      const unfinished = { ...turn.items.find(item => item.id === 'work-5'), status: 'inProgress', exitCode: null, aggregatedOutput: 'Old live partial output' };
      turn.items[turn.items.findIndex(item => item.id === unfinished.id)] = unfinished;
      await emit('item/started', { threadId: thread.id, turnId: turn.id, item: unfinished });
      await reconnect(); await page.waitForFunction(() => window.__cwebAppBridge.getState().historyItemsInFlight.size === 0);
      await emit('item/started', { threadId: thread.id, turnId: turn.id, item: unfinished });
      const failed = { ...unfinished, status: 'failed', exitCode: 7, aggregatedOutput: 'Fresh offline failure from before the loaded boundary' };
      turn.items[turn.items.findIndex(item => item.id === failed.id)] = failed;
      const beforeOldWork = reads.length;
      await reconnect(); await page.waitForFunction(() => window.__cwebAppBridge.getState().historyItemsInFlight.size === 0);
      assert.equal(reads.length - beforeOldWork, 3, 'reconnect reaches unfinished work before the previous full-history tail anchor');
      const refreshedWork = await page.evaluate(() => window.__cwebAppBridge.getState().currentThread.turns[0].items.find(item => item.id === 'work-5'));
      assert.equal(refreshedWork.status, 'failed'); assert.equal(refreshedWork.exitCode, 7); assert.equal(refreshedWork.aggregatedOutput, failed.aggregatedOutput);
      assert.equal(await block.locator('.history-items-load').count(), 0);

      queueMode = 'sse-lost';
      await page.locator('#prompt').fill('accepted queued direction'); await page.locator('#send').click();
      await page.locator('#prompt').fill('identical next draft stays editable');
      await page.waitForFunction(() => { const s = window.__cwebAppBridge.getState(); return !s.externalEnqueueAttempts?.get('fixture') && !s.submissionGate.busy(s.composerKey()); });
      assert.equal(queuePosts.length, 1); assert.equal(externalQueue.length, 1);
      assert.equal(await page.locator('#prompt').inputValue(), 'identical next draft stays editable', 'late SSE and lost HTTP JSON never clear the next draft');
      assert.equal(await page.locator('.queued-delivery-row').count(), 1, 'accepted queue entry survives HTTP body loss');
      externalQueue = [];
      await queueEvent({ threadId: 'fixture', queue: [], reason: 'dispatched', clientUserMessageId: queuePosts[0].clientUserMessageId });

      queueMode = 'unknown-consumed';
      await page.locator('#prompt').fill('unknown consumed direction'); await page.locator('#send').click();
      await page.waitForFunction(() => window.__cwebAppBridge.getState().delivery?.status === 'confirming');
      assert.equal(queuePosts.length, 2); const pendingId = queuePosts[1].clientUserMessageId;
      await page.locator('#prompt').fill('next draft after unknown');
      await page.locator('#prompt').press('Enter'); await page.locator('#prompt').press('Enter');
      await page.evaluate(() => document.querySelector('#send').click());
      assert.equal(queuePosts.length, 2, 'unknown queue acceptance blocks keyboard and button duplicate attempts');
      assert.equal(await page.locator('#send').isDisabled(), true);
      await page.screenshot({ path: path.join(out, `queue-confirming-${viewport.width}.png`), fullPage: true });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(id => { const s = window.__cwebAppBridge?.getState(); return s?.delivery?.status === 'confirming' && s.externalEnqueueAttempts?.get('fixture')?.clientUserMessageId === id && !s.composerSelectionPending; }, pendingId);
      assert.equal(await page.locator('#prompt').inputValue(), 'next draft after unknown');
      await reconnect(); assert.ok(queueReads.includes(pendingId));
      assert.equal(await page.locator('#send').isDisabled(), true, 'an empty queue without a receipt is not rejection');
      receiptVisible = true;
      await reconnect();
      await page.waitForFunction(() => { const s = window.__cwebAppBridge.getState(); return !s.externalEnqueueAttempts?.get('fixture') && !s.delivery; });
      assert.equal(queuePosts.length, 2, 'receipt reconciliation never reposts the original submission');
      assert.equal(await page.locator('#prompt').inputValue(), 'next draft after unknown');
      assert.equal(await page.locator('#send').isDisabled(), false); assert.equal(await page.locator('.queued-delivery-row').count(), 0);
      queueMode = 'never-admitted';
      await page.locator('#prompt').fill('recover the missing text');
      await page.locator('#send').click();
      await page.waitForFunction(() => window.__cwebAppBridge.getState().delivery?.status === 'confirming');
      await page.reload({waitUntil:'domcontentloaded'});
      await page.locator('.queue-recover-button').waitFor();
      await page.locator('#prompt').fill('keep my newer draft');
      await page.locator('.queue-recover-button').click();
      await page.waitForFunction(() => document.querySelector('#prompt').value === 'recover the missing text\n\nkeep my newer draft'
        && !document.querySelector('#send').disabled && !document.querySelector('.queued-delivery-row'));
      assert.equal(queuePosts.length, 3, 'returning text to the composer must not dispatch another turn');
      const select = id => page.evaluate(id => window.__cwebAppBridge.selectThread(id,{force:true}),id);
      const comment = (id,text) => ({id,type:'agentMessage',phase:'commentary',text});
      const input = {id:'item-686',type:'userMessage',content:[{type:'text',text:'Check resizing'}]};
      const before = comment('item-695','Before compaction'), after = comment('item-697','After compaction');
      const replay = {id:'replay-turn',status:'inProgress',itemsView:'summary',items:[{...input,id:'item-1'},{...after,id:'item-15'}]};
      extraThreads.set('replay',{status:{type:'active'},turns:[replay],items:[input,before,{type:'contextCompaction',id:'item-696'},after]});
      for (const row of [before,after]) await emit('item/completed',{threadId:'replay',turnId:replay.id,item:{...row,id:'msg_'+row.id}});
      const replayBlock = page.locator('#timeline > [data-turn-id="replay-turn"]');
      const checkReplay = async () => {
        await page.waitForFunction(() => {
          const s = window.__cwebAppBridge.getState();
          return s.currentThread?.id==='replay' && !s.historyItemsInFlight.size && s.currentThread.turns[0]?.items.some(i=>i.type==='contextCompaction');
        },null,{timeout:5000});
        assert.equal(await replayBlock.count(),1);
        assert.deepEqual(await replayBlock.locator('.message.agent .message-body').allTextContents(),[before.text,after.text]);
        assert.equal(await replayBlock.locator('.message.user').count(),1);
      };
      await select('replay'); await checkReplay();
      await emit('item/completed',{threadId:'replay',turnId:replay.id,item:{...after,id:'msg_'+after.id}});
      await checkReplay();
      await reconnect(); await checkReplay();

      // A fully hydrated cache can exceed the initial synchronous item budget.
      const many = Array.from({length:4},(_,n)=>({id:'batch-'+n,itemsView:'full',status:'completed',items:[
        ...work.map(item=>({...item,id:'batch-'+n+'-'+item.id})),comment('answer-'+n,'Batch '+n)
      ]}));
      extraThreads.set('batches',{status:{type:'idle'},turns:many.slice().reverse(),items:[]});
      await select('batches');
      await page.waitForFunction(()=>document.querySelector('#timeline')?.getAttribute('aria-busy')==='false');
      assert.deepEqual(await page.locator('#timeline > .turn-block').evaluateAll(nodes=>nodes.map(n=>n.dataset.turnId)),many.map(t=>t.id));
      await select('replay'); await checkReplay();
      // On reconnect an unseen answer is present in the new summary before
      // the overlapping suffix finishes loading. No live message is available.
      const offlineReply=comment('item-698','Arrived while disconnected');
      extraThreads.get('replay').items.push(offlineReply);
      replay.items[1]={...offlineReply,id:'item-16'};
      await select('replay');
      await page.waitForFunction(()=>!window.__cwebAppBridge.getState().historyItemsInFlight.size);
      assert.deepEqual(await replayBlock.locator('.message.agent .message-body').allTextContents(),[before.text,after.text,offlineReply.text]);
      // Native history has a single reasoning entry but the live stream
      // contains many additional commands on either side of the message.
      // Enter normally (including the thread cache) while the text streams.
      for (const timing of ['during', 'after', 'before']) {
        const threadId = 'race-' + timing, turnId = threadId + '-turn', itemId = 'msg_' + timing;
        const params = {threadId,turnId}, progress = comment('item-968','Finished the first check');
        const summary = {id:turnId,status:'inProgress',itemsView:'summary',items:[{...input,id:'item-1'},{...before,id:'item-13'}]};
        const history = {status:{type:'active'},turns:[summary],items:[input,before,{id:'item-967',type:'reasoning',summary:['Check'],content:[]},progress]};
        extraThreads.set(threadId,history);
        const visit = async () => {
          await page.evaluate(id=>window.__cwebAppBridge.selectThread(id),threadId);
          await page.waitForFunction(id=>{
            const s=window.__cwebAppBridge.getState();
            return s.currentThread?.id===id && !s.historyItemsInFlight.size && s.currentThread.turns[0]?.itemsView==='full';
          },threadId,{timeout:5000});
        };
        const finish = async () => {
          await emit('item/agentMessage/delta',{...params,itemId,delta:progress.text.slice(5)});
          await emit('item/completed',{...params,item:{...progress,id:itemId}});
          summary.items[1]={...progress,id:'item-15'};
        };
        const commands = work.slice(0,31).map(row=>({...row,id:threadId+'-'+row.id}));
        for(const item of commands.slice(0,25))await emit('item/completed',{...params,item});
        await emit('item/started',{...params,item:{...progress,id:itemId,text:''}});
        await emit('item/agentMessage/delta',{...params,itemId,delta:progress.text.slice(0,5)});
        if(timing==='before')await finish();
        if(timing==='during')history.onRead=async()=>{delete history.onRead;await finish()};
        await visit();
        if(timing==='after')await finish();
        for(const item of commands.slice(25))await emit('item/completed',{...params,item});
        const assertTimeline = async () => {
          const block=page.locator(`#timeline > [data-turn-id="${turnId}"]`);
          assert.equal(await block.count(),1);
          assert.deepEqual(await block.locator('.message.agent .message-body').allTextContents(),[before.text,progress.text],timing);
          const order=await block.locator('.item[data-item-id]').evaluateAll(nodes=>nodes.map(n=>n.dataset.itemId));
          assert.deepEqual(order,[input.id,before.id,'item-967',...commands.slice(0,25).map(i=>i.id),progress.id,...commands.slice(25).map(i=>i.id)],timing);
        };
        await assertTimeline();
        await select('replay'); await visit(); await assertTimeline();
        await select('replay'); await visit(); await assertTimeline();
      }
      // Model an older live thread on which native item paging is unavailable.
      const legacy = { id:'legacy-turn',status:'inProgress',itemsView:'summary',items:[input,before] };
      const calls = [], output = { id:'tool-large',type:'mcpToolCall',server:'fixture',tool:'test',status:'completed' };
      const large = { ...output,cwebOutput:{bytes:51200,cursor:'cweb-output:tool-large',hasResult:true} };
      let pausePage = true;
      extraThreads.set('legacy',{status:{type:'active'},turns:[legacy],readPage:async (params,detail)=>{
        calls.push([detail,params.cursor]);
        if(detail==='background')return {data:[],nextCursor:null,cwebHistoryDeferred:true};
        if(params.cursor==='cweb-output:tool-large')return {data:[{item:{...output,result:{text:'The original output'}}}],nextCursor:null};
        if(!params.cursor)return {data:[before],cwebItemCount:3,nextCursor:'anchor'};
        if(pausePage)await delay(900);
        return {data:[large,input],nextCursor:null,cwebItemCount:3};
      }});
      const legacyBlock=page.locator('[data-turn-id="legacy-turn"]');
      await select('legacy');
      await page.waitForFunction(()=>!window.__cwebAppBridge.getState().historyItemsInFlight.size);
      assert.deepEqual(calls,[['background',undefined]]);
      assert.equal(await legacyBlock.locator('.message.agent .message-body').textContent(), before.text);
      const show=legacyBlock.locator('.history-items-toggle'), fetchMore=legacyBlock.locator('.history-items-load');
      await show.dblclick();
      assert.equal(await fetchMore.isVisible(),false);
      assert.equal(calls.length,1,'a double click cannot reach the network action');
      await show.click();
      await fetchMore.click();
      await legacyBlock.locator('.history-items-label').filter({hasText:'1 / 3'}).waitFor();
      await legacyBlock.locator('.history-items-pause').click();
      await legacyBlock.locator('.history-items-heading').filter({hasText:'已暂停'}).waitFor();
      assert.equal(await page.locator('#interrupt').isVisible(),true,'pausing the read leaves the live task alone');
      pausePage=false;
      await fetchMore.click();
      await legacyBlock.locator('.work-group').waitFor();
      assert.equal(calls.filter(([mode,cursor])=>mode==='interactive'&&!cursor).length,1,'resume keeps the committed page');
      assert.equal(await legacyBlock.locator('.history-items-placeholder').count(),0);
      await legacyBlock.locator('.work-group-summary').click();
      const card=legacyBlock.locator('[data-item-id="tool-large"]');
      await card.locator('.activity-head').click();
      assert.ok(!(await legacyBlock.textContent()).includes('The original output'));
      assert.ok(!calls.some(([,cursor])=>cursor==='cweb-output:tool-large'));
      await card.locator('.technical-details summary').click();
      await card.locator('pre').filter({hasText:'The original output'}).waitFor();
      assert.equal(calls.filter(([,cursor])=>cursor==='cweb-output:tool-large').length,1);
      assert.equal(await page.locator('#connectionBanner').isVisible(),false);
      // Late answers on legacy threads come from summaries, never an implicit full read.
      const terminalReads=[];
      const delayed={id:'delayed-turn',status:'inProgress',itemsView:'summary',items:[input,before]};
      const delayedThread={status:{type:'active'},turns:[delayed],readPage:async (_params,mode)=>{
        terminalReads.push(mode);
        return {data:[],nextCursor:null,cwebHistoryDeferred:true};
      }};
      extraThreads.set('delayed',delayedThread);
      await select('delayed');
      await page.waitForFunction(()=>!window.__cwebAppBridge.getState().historyItemsInFlight.size);
      const delayedBlock=page.locator('[data-turn-id="delayed-turn"]');
      await emit('turn/completed',{threadId:'delayed',turn:{id:delayed.id,status:'completed',items:[]}});
      delayed.status='completed';
      delayedThread.status={type:'idle'};
      delayed.items=[input,{...comment('last-answer','Recovered from the summary'),phase:'final_answer'}];
      delayedThread.turns.unshift({...delayed,id:'another-turn',items:[comment('another','Ignore this turn')]});
      await delayedBlock.locator('.message.agent').filter({hasText:'Recovered from the summary'}).waitFor({timeout:7500});
      assert.ok(terminalReads.length>=2 && terminalReads.every(mode=>mode==='background'));
      assert.equal(await delayedBlock.getByText('Ignore this turn').count(),0);
      assert.equal(await delayedBlock.locator('.history-items-load').isVisible(),false);
      // Only the group receiving the live event and groups explicitly opened need DOM nodes.
      const bulk=Array.from({length:160},(_,i)=>({...work[0],id:'many-'+i,command:'record '+i}));
      const bulkTurn={id:'many-turn',status:'inProgress',itemsView:'summary',items:[input,before]};
      extraThreads.set('many',{status:{type:'active'},turns:[bulkTurn],
        items:[input,...bulk.slice(0,80),before,...bulk.slice(80)]});
      await select('many');
      await page.waitForFunction(()=>window.__cwebAppBridge.getState().currentThread.turns[0].items?.length===162);
      const long=page.locator('[data-turn-id="many-turn"]');
      assert.equal(await long.locator('.work-group').count(),2);
      assert.equal(await long.locator('.work-group .item').count(),0);
      await emit('item/completed',{threadId:'many',turnId:bulkTurn.id,item:{...bulk[140],aggregatedOutput:'More recent result'}});
      assert.equal(await long.locator('[data-item-id="many-140"]').count(),1);
      assert.equal(await long.locator('.work-group').first().locator('.item').count(),0);
      await long.locator('.work-group-summary').first().click();
      await long.locator('[data-item-id="many-23"]').waitFor({state:'attached'});
      assert.equal(await long.locator('.work-group').first().locator('.item').count(),80);
      extraThreads.set('oversize',{status:{type:'active'},turns:[{...legacy,id:'oversize-turn'}],readPage:async (_params,detail)=>{
        if(detail==='background')return {data:[],cwebHistoryDeferred:true};
        return {error:'CWEB_HISTORY_TOO_LARGE',status:413};
      }});
      await select('oversize');
      const huge = page.locator('[data-turn-id="oversize-turn"]');
      await huge.locator('.history-items-toggle').click();
      await huge.locator('.history-items-load').click();
      await huge.locator('.history-items-heading').filter({hasText:'超出读取上限'}).waitFor();
      assert.equal(await huge.locator('.history-items-load').isVisible(),false);
      assert.equal(await page.locator('#connectionBanner').isVisible(),false);
      assert.equal(await huge.locator('.message.agent .message-body').textContent(),before.text);
      await page.evaluate(async()=>{
        for(const source of window.__fixtureEvents)if(source.readyState!==2)await source.onmessage?.({data:JSON.stringify({
          type:'codexError',payload:{code:'CODEX_WEBSOCKET_DISCONNECTED',message:'Codex App Server WebSocket error'}
        })});
      });
      assert.equal(await page.locator('#connectionBanner').isVisible(),false);
      assert.equal(await page.locator('#connectionDot.reconnecting').count(),1);
      await reconnect();
      await page.locator('#connectionDot.ready').waitFor({state:'attached'});
      assert.equal(await page.locator('#connectionBanner').isVisible(),false);
      // The disclosure sits inside the response actions. Search still
      // inserts the matching snippet at the turn level.
      await page.locator('#fullHistoryButton').click();
      await page.locator('#historySearchInput').fill('tool output');
      await huge.locator(':scope > .history-search-snippet').filter({hasText:'match in tool output'}).waitFor({timeout:5000});
      assert.equal(await huge.locator('.message-actions .history-items-toggle').count(),1);
      const previews=[];
      extraThreads.set('preview',{status:{type:'idle'},turns:[{...legacy,id:'preview-turn',status:'completed'}],
        readPage:async(params,mode)=>{
          previews.push([mode,params.cursor]);
          return params.cursor ? {data:[input],nextCursor:null} : {data:[before,work[0]],nextCursor:'older'};
        }});
      await page.evaluate(()=>window.__cwebAppBridge.selectThread('preview',{force:true,fullHistoryMode:true}));
      const preview=page.locator('[data-turn-id="preview-turn"]');
      await preview.locator('.work-group-summary').waitFor({timeout:6000});
      await preview.locator('.work-group-summary').click();
      await delay(250);
      assert.deepEqual(previews,[['background',undefined]],'visible blocks and opening an existing group cannot walk all pages');
      await preview.locator('.history-items-toggle').click();
      await preview.locator('.history-items-load').click();
      await preview.locator('.history-items-placeholder').waitFor({state:'detached'});
      assert.deepEqual(previews.at(-1),['interactive','older']);
      console.log(`PASS ${viewport.width}px: deferred history, pause, resume, tool output and local recovery`);
      console.log(`PASS ${viewport.width}px: history delivery, live replay across thread switches, reconnection and long batched history`);
    } catch (error) {
      await page.screenshot({ path: path.join(out, `failure-${viewport.width}.png`), fullPage: true });
      await fs.writeFile(path.join(out, `failure-${viewport.width}.json`), JSON.stringify({ errors, reads, state: await page.evaluate(() => { const s = window.__cwebAppBridge?.getState(); return { thread: s?.currentThread, inFlight: s?.historyItemsInFlight?.size, items: document.querySelector('#timeline')?.textContent }; }) }, null, 2));
      throw error;
    } finally { await context.close(); }
  }
  assert.deepEqual(errors, []);
  console.log(`Browser artifacts: ${out}`);
} finally {
  await browser.close(); await new Promise(resolve => server.close(resolve));
}
