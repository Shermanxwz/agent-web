import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const publicRoot = fileURLToPath(new URL('../../public/', import.meta.url));
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8Z0AAAAASUVORK5CYII=',
  'base64',
);

test('composer attachments never resurrect after switching threads mid-send, while preserving new drafts and failed retries', { timeout: 60000 }, async t => {
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      const target = path.resolve(publicRoot, pathname === '/' ? 'index.html' : `.${pathname}`);
      if (!target.startsWith(publicRoot)) throw new Error('bad path');
      const ct = target.endsWith('.js') ? 'text/javascript'
        : target.endsWith('.css') ? 'text/css'
          : target.endsWith('.svg') ? 'image/svg+xml'
            : target.endsWith('.png') ? 'image/png'
              : 'text/html; charset=utf-8';
      res.writeHead(200, { 'content-type': ct });
      res.end(await fs.readFile(target));
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const browser = await chromium.launch({
    executablePath: process.env.CWEB_CHROMIUM_PATH || chromium.executablePath(),
    args: ['--no-sandbox'],
  });
  t.after(() => browser.close());

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  t.after(() => context.close());

  await context.addInitScript(() => {
    localStorage.setItem('cweb_lang', 'zh');
    localStorage.setItem('cweb_last_thread', 'thread-agent');
    window.__fixtureEvents = [];
    window.EventSource = class {
      static CLOSED = 2;
      constructor() {
        this.readyState = 1;
        window.__fixtureEvents.push(this);
        setTimeout(() => this.onmessage?.({
          data: JSON.stringify({
            type: 'connected',
            payload: { codexReady: true, runtimeBootId: 'fixture', pendingServerRequests: [], activePlans: [] },
          }),
        }), 10);
      }
      close() { this.readyState = 2; }
      addEventListener() {}
      removeEventListener() {}
    };
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  const threads = {
    'thread-agent': {
      id: 'thread-agent',
      name: 'Agent-Web',
      cwd: '/fixture/workspace',
      model: 'agy/gemini-4-neon',
      createdAt: 1700000000,
      updatedAt: 1700000100,
      status: { type: 'idle' },
      turns: [],
    },
    'thread-user': {
      id: 'thread-user',
      name: 'User',
      cwd: '/fixture/workspace',
      model: 'agy/gemini-4-neon',
      createdAt: 1700000000,
      updatedAt: 1700000090,
      status: { type: 'idle' },
      turns: [],
    },
  };

  const fields = {
    'thread/list': ['limit', 'cursor'],
    'thread/read': ['threadId', 'includeTurns'],
    'thread/resume': ['threadId', 'excludeTurns'],
    'thread/turns/list': ['threadId', 'limit', 'cursor', 'itemsView', 'sortDirection'],
    'thread/items/list': ['threadId', 'turnId', 'limit', 'cursor', 'sortDirection'],
    'thread/loaded/list': [],
    'turn/start': ['threadId', 'input', 'model', 'effort', 'clientUserMessageId'],
    'model/list': [],
    'config/read': [],
  };
  const methods = {
    requests: Object.entries(fields).map(([method, parameterNames]) => ({ method, parameterNames })),
    notifications: [],
    serverRequests: [],
    serverNotifications: [],
  };

  const uploadThreads = [];
  let holdUploads = null;
  let uploadSeq = 0;
  let turnSeq = 0;
  let holdTurnStart = null;
  let failNextTurnStart = false;
  let lastSubmittedClientId = '';

  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    let payload = {};
    try { payload = req.postDataJSON() || {}; } catch {}

    if (url.pathname === '/api/session') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ authenticated: true, authRequired: false }) });
    }
    if (url.pathname === '/api/meta') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          app: 'codex-app-server-web',
          version: 'fixture',
          status: 'ready',
          workspace: '/fixture/workspace',
          runtime: { bootId: 'fixture' },
          access: { profile: 'full' },
          control: { webWriteEnabled: true, autonomousMode: false },
          schema: { codexVersion: 'fixture', clientRequests: Object.keys(fields).length, schemaDigest: 'fixture' },
          capabilities: { experimentalApi: false, mcpAppsHost: false, fileUploads: { supported: true, localImageInput: true } },
        }),
      });
    }
    if (url.pathname === '/api/methods') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(methods) });
    }
    if (url.pathname === '/api/control') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ control: { webWriteEnabled: true, autonomousMode: false } }) });
    }
    if (url.pathname === '/api/model-settings') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ scopes: {}, threads: {} }) });
    }
    if (url.pathname === '/api/context-settings') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false, thresholdTokens: 200000 }) });
    }
    if (url.pathname === '/api/collections') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ collections: [], locations: [] }) });
    }
    if (url.pathname === '/api/external-queue') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ threadId: url.searchParams.get('threadId') || '', queue: [], delivery: null }) });
    }
    if (url.pathname === '/api/attachments') {
      const idx = ++uploadSeq;
      uploadThreads.push(req.headers()['x-cweb-thread-id']);
      if (holdUploads) {
        if (uploadThreads.length === 2) holdUploads.markReached();
        await holdUploads.promise;
      }
      const filename = decodeURIComponent(req.headers()['x-cweb-filename'] || `image-${idx}.png`);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          attachment: {
            path: `/home/tester/.cweb-uploads/upload-${idx}/${filename}`,
            bytes: PNG_1X1.length,
            localImagePreviewReady: true,
          },
        }),
      });
    }
    if (url.pathname === '/api/rpc') {
      const { method, params = {} } = payload;
      if (method === 'model/list') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            result: {
              data: [{ id: 'agy/gemini-4-neon', model: 'agy/gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
            },
          }),
        });
      }
      if (method === 'config/read') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { config: {} } }) });
      }
      if (method === 'thread/loaded/list') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { data: Object.keys(threads) } }) });
      }
      if (method === 'thread/list') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { data: Object.values(threads), nextCursor: null } }) });
      }
      if (method === 'thread/read') {
        const rec = threads[params.threadId] || threads['thread-agent'];
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { thread: rec } }) });
      }
      if (method === 'thread/turns/list') {
        const rec = threads[params.threadId] || threads['thread-agent'];
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { data: rec.turns, nextCursor: null } }) });
      }
      if (method === 'turn/start') {
        lastSubmittedClientId = String(params.clientUserMessageId || '');
        if (holdTurnStart) {
          const gate = holdTurnStart;
          holdTurnStart = null;
          gate.markReached();
          await gate.promise;
        }
        if (failNextTurnStart) {
          failNextTurnStart = false;
          return route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'INVALID_REQUEST', message: 'Simulated definite send rejection' }),
          });
        }
        const turnId = `turn-ext-${++turnSeq}`;
        const rec = threads[params.threadId];
        if (rec) {
          rec.turns.push({
            id: turnId,
            status: 'completed',
            clientUserMessageId: lastSubmittedClientId,
            items: [{ id: `user-${turnSeq}`, type: 'userMessage', clientUserMessageId: lastSubmittedClientId, content: params.input || [] }],
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ result: { turn: { id: turnId, status: 'completed' } } }),
        });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: {} }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  });

  function makeHold() {
    let release, markReached;
    const reached = new Promise(resolve => { markReached = resolve; });
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release, reached, markReached };
  }

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.currentThread?.id === 'thread-agent');

  // 1. Exact user scenario for queued files: the third upload is waiting in the queue when the user opens another thread.
  holdUploads = makeHold();
  await page.locator('#attachmentInput').setInputFiles(['one.txt', 'two.txt', 'three.txt'].map(name => ({
    name, mimeType: 'text/plain', buffer: Buffer.from(name),
  })));
  await holdUploads.reached;
  await page.locator('.thread[data-thread-id="thread-user"] .thread-row-copy').click();
  await page.waitForFunction(() => window.__cwebAppBridge.getState().currentThread?.id === 'thread-user' && !window.__cwebAppBridge.getState().composerSelectionPending);
  holdUploads.release(); holdUploads = null;
  await page.locator('.thread[data-thread-id="thread-agent"] .thread-row-copy').click();
  await page.waitForFunction(() => document.querySelectorAll('#attachmentTray .attachment-chip[data-status="uploaded"]').length === 3);
  assert.deepEqual(uploadThreads, Array(3).fill('thread-agent'));
  for (let i = 0; i < 3; i++) await page.locator('#attachmentTray .attachment-remove').first().click();

  // Original scenario: attach image -> uploaded -> send -> immediately switch to User BEFORE turn/start resolves -> return & reload
  await page.locator('#attachmentInput').setInputFiles({ name: 'image.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await page.waitForFunction(() => document.querySelectorAll('#attachmentTray .attachment-chip[data-status="uploaded"]').length === 1);
  await page.locator('#prompt').fill('这个不是成功了吗 为何说失败');

  const hold1 = makeHold();
  holdTurnStart = hold1;
  await page.locator('#send').click();
  await hold1.reached;

  // Immediately navigate to User thread while turn/start is still in flight
  await page.locator('.thread[data-thread-id="thread-user"] .thread-row-copy').click();
  await page.waitForFunction(() => window.__cwebAppBridge.getState().currentThread?.id === 'thread-user' && !window.__cwebAppBridge.getState().composerSelectionPending);

  // Now turn/start completes while user is viewing User thread
  hold1.release();
  await page.waitForTimeout(150);

  // Return to Agent-Web — neither text nor ghost image.png chip may reappear
  await page.locator('.thread[data-thread-id="thread-agent"] .thread-row-copy').click();
  await page.waitForFunction(() => window.__cwebAppBridge.getState().currentThread?.id === 'thread-agent' && !window.__cwebAppBridge.getState().composerSelectionPending);
  assert.equal(await page.locator('#prompt').inputValue(), '');
  assert.equal(await page.locator('#attachmentTray .attachment-chip').count(), 0);
  assert.equal(await page.locator('#attachmentTray').evaluate(el => el.classList.contains('hidden')), true);

  // Full page reload must also keep Agent-Web attachment tray empty
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.currentThread?.id === 'thread-agent' && !window.__cwebAppBridge.getState().composerSelectionPending);
  assert.equal(await page.locator('#attachmentTray .attachment-chip').count(), 0);

  // 2. Brand-new attachment attached while previous send is in flight must survive confirmation
  await page.locator('#attachmentInput').setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await page.waitForFunction(() => document.querySelectorAll('#attachmentTray .attachment-chip[data-status="uploaded"]').length === 1);
  await page.locator('#prompt').fill('first message');
  const hold2 = makeHold();
  holdTurnStart = hold2;
  await page.locator('#send').click();
  await hold2.reached;

  // Attach a second file while first turn/start is still in flight
  await page.locator('#attachmentInput').setInputFiles({ name: 'second.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await page.waitForFunction(() => document.querySelectorAll('#attachmentTray .attachment-chip[data-status="uploaded"]').length === 1);
  hold2.release();
  await page.waitForTimeout(150);

  // Switch away and back — ONLY second.png should remain
  await page.locator('.thread[data-thread-id="thread-user"] .thread-row-copy').click();
  await page.waitForFunction(() => window.__cwebAppBridge.getState().currentThread?.id === 'thread-user' && !window.__cwebAppBridge.getState().composerSelectionPending);
  await page.locator('.thread[data-thread-id="thread-agent"] .thread-row-copy').click();
  await page.waitForFunction(() => window.__cwebAppBridge.getState().currentThread?.id === 'thread-agent' && !window.__cwebAppBridge.getState().composerSelectionPending);
  const keptNames = await page.locator('#attachmentTray .attachment-chip strong').allTextContents();
  assert.deepEqual(keptNames, ['second.png']);

  // Remove second.png via × button
  await page.locator('#attachmentTray .attachment-remove').click();
  assert.equal(await page.locator('#attachmentTray .attachment-chip').count(), 0);

  // 3. Definite turn/start rejection must STILL restore the attachment so the user does not lose it
  await page.locator('#attachmentInput').setInputFiles({ name: 'retry.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await page.waitForFunction(() => document.querySelectorAll('#attachmentTray .attachment-chip[data-status="uploaded"]').length === 1);
  await page.locator('#prompt').fill('should restore on 400');
  failNextTurnStart = true;
  await page.locator('#send').click();
  await page.waitForFunction(() => document.querySelector('#prompt').value === 'should restore on 400' && document.querySelectorAll('#attachmentTray .attachment-chip').length === 1);
  assert.deepEqual(await page.locator('#attachmentTray .attachment-chip strong').allTextContents(), ['retry.png']);

  // Clear retry.png and test 4: reload right before HTTP response while server already accepted the turn
  await page.locator('#attachmentTray .attachment-remove').click();
  await page.locator('#prompt').fill('');
  await page.locator('#attachmentInput').setInputFiles({ name: 'reload.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await page.waitForFunction(() => document.querySelectorAll('#attachmentTray .attachment-chip[data-status="uploaded"]').length === 1);
  await page.locator('#prompt').fill('reloaded mid send');
  const hold3 = makeHold();
  holdTurnStart = hold3;
  await page.locator('#send').click();
  await hold3.reached;
  // Server already recorded the submitted turn, client reloads before HTTP response returns
  threads['thread-agent'].turns.push({
    id: `turn-ext-${++turnSeq}`,
    status: 'completed',
    clientUserMessageId: lastSubmittedClientId,
    items: [{ id: `user-${turnSeq}`, type: 'userMessage', clientUserMessageId: lastSubmittedClientId, content: [{ type: 'text', text: 'reloaded mid send' }] }],
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  hold3.release();
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.currentThread?.id === 'thread-agent' && !window.__cwebAppBridge.getState().composerSelectionPending);
  assert.equal(await page.locator('#prompt').inputValue(), '');
  assert.equal(await page.locator('#attachmentTray .attachment-chip').count(), 0);
  assert.equal(await page.locator('#attachmentTray').evaluate(el => el.classList.contains('hidden')), true);

  assert.deepEqual(pageErrors, []);
});
