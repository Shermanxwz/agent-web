import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHROMIUM_PATH = process.env.CWEB_CHROMIUM_PATH;

function writeFakeCodex(dir) {
  const bin = path.join(dir, 'fake-codex');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0-e2e'); process.exit(0); }
if (args[0] === 'mcp' && args[1] === 'list') {
  console.log(JSON.stringify([{ name: 'cloudflare-api', transport: { type: 'http' } }, { name: 'demo-mail', transport: { type: 'http' } }]));
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const outDir = args[args.indexOf('--out') + 1] || '.';
  fs.mkdirSync(outDir, { recursive: true });
  const reqVariant = (method, ref) => ({ title: method, properties: { id: {}, method: { enum: [method] }, params: { $ref: '#/definitions/' + ref } }, required: ['id', 'method', 'params'] });
  const reqSchema = {
    definitions: {
      AdditionalContextKind: { enum: ['application'] },
      SandboxPolicy: { oneOf: [{ properties: { type: { enum: ['dangerFullAccess'] } } }] },
      EmptyParams: { type: 'object', properties: {} },
      ThreadStartParams: { type: 'object', properties: { cwd: { type: 'string' }, model: { type: 'string' }, config: { type: 'object' }, approvalPolicy: { type: 'string' }, sandbox: { type: 'string' } } },
      ThreadResumeParams: { type: 'object', properties: { threadId: { type: 'string' }, config: { type: 'object' } } },
      ThreadListParams: { type: 'object', properties: { limit: { type: 'integer' }, archived: { type: 'boolean' } } },
      ThreadReadParams: { type: 'object', properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } } },
      ThreadIdParams: { type: 'object', properties: { threadId: { type: 'string' } } },
      ThreadNameParams: { type: 'object', properties: { threadId: { type: 'string' }, name: { type: 'string' } } },
      TurnStartParams: { type: 'object', properties: { threadId: { type: 'string' }, input: { type: 'array' }, additionalContext: { type: 'object' } } },
    },
    oneOf: [
      reqVariant('initialize', 'EmptyParams'),
      reqVariant('thread/start', 'ThreadStartParams'),
      reqVariant('thread/resume', 'ThreadResumeParams'),
      reqVariant('thread/list', 'ThreadListParams'),
      reqVariant('thread/read', 'ThreadReadParams'),
      reqVariant('thread/delete', 'ThreadIdParams'),
      reqVariant('thread/name/set', 'ThreadNameParams'),
      reqVariant('turn/start', 'TurnStartParams'),
      reqVariant('model/list', 'EmptyParams'),
      reqVariant('account/read', 'EmptyParams'),
      reqVariant('config/read', 'EmptyParams'),
      reqVariant('app/installed', 'EmptyParams'),
      reqVariant('mcpServerStatus/list', 'EmptyParams'),
      reqVariant('fs/createDirectory', 'EmptyParams'),
      reqVariant('fs/writeFile', 'EmptyParams'),
    ],
  };
  fs.writeFileSync(path.join(outDir, 'ClientRequest.json'), JSON.stringify(reqSchema));
  fs.writeFileSync(path.join(outDir, 'ClientNotification.json'), JSON.stringify({ definitions: {}, oneOf: [{ properties: { method: { enum: ['initialized'] } } }] }));
  fs.writeFileSync(path.join(outDir, 'ServerRequest.json'), JSON.stringify({ definitions: {}, oneOf: [] }));
  fs.writeFileSync(path.join(outDir, 'ServerNotification.json'), JSON.stringify({ definitions: {}, oneOf: [{ properties: { method: { enum: ['turn/completed'] } } }] }));
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const outDir = args[args.indexOf('--out') + 1] || '.';
  fs.mkdirSync(outDir, { recursive: true });
  const methods = ['initialize', 'thread/start', 'thread/resume', 'thread/list', 'thread/read', 'thread/delete', 'thread/name/set', 'turn/start', 'model/list', 'account/read', 'config/read', 'app/installed', 'mcpServerStatus/list', 'fs/createDirectory', 'fs/writeFile'];
  fs.writeFileSync(path.join(outDir, 'ClientRequest.ts'), 'export type ClientRequest = ' + methods.map((m) => '{ "method": "' + m + '" }').join(' | ') + ';\\n');
  fs.writeFileSync(path.join(outDir, 'ClientNotification.ts'), 'export type ClientNotification = { "method": "initialized" };\\n');
  fs.writeFileSync(path.join(outDir, 'ServerRequest.ts'), 'export type ServerRequest = never;\\n');
  fs.writeFileSync(path.join(outDir, 'ServerNotification.ts'), 'export type ServerNotification = { "method": "turn/completed" };\\n');
  process.exit(0);
}
const threads = new Map();
let seq = 1;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    const { id, method, params = {} } = req;
    if (method === 'initialize') send({ id, result: { serverInfo: { name: 'fake-codex', version: '0.99.0' } } });
    else if (method === 'model/list') send({ id, result: { data: [{ id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5' }] } });
    else if (method === 'account/read') send({ id, result: { account: { email: 'test@example.com' }, requiresOpenaiAuth: false } });
    else if (method === 'config/read') send({ id, result: { config: { model: 'gpt-5', apps: {} } } });
    else if (method === 'app/installed') send({ id, result: { apps: [
      { id: 'asdk_app_demomail', name: 'Demo Mail', enabled: true, callable: true },
      { id: 'asdk_app_demo', name: 'Demo Connector', enabled: true, callable: true },
      { id: 'connector_demo', name: 'Not named like a connector', enabled: true, callable: true },
      ...Array.from({length:6},(_,i)=>({id:'future_'+i, runtimeName:'Other '+i,enabled:true, callable:true})),
    ] } });
    else if (method === 'mcpServerStatus/list') send({ id, result: { data: [
      {name:'demo-mail', tools:{scan:{},post:{}}},
      {name:'cloudflare-api', tools:{cf_list:{}}},
      {name:'codex_apps', tools:{
        'demo.scan':{_meta:{connector_id:'asdk_app_demomail', connector_name:'Demo Mail'}},
        'demo.post':{_meta:{connector_id:'asdk_app_demomail', connector_name:'Demo Mail'}},
        'demo.ping':{_meta:{connector_id:'asdk_app_demo', connector_name:'Demo Connector'}},
        'conn.info':{_meta:{connector_id:'connector_demo', connector_name:'Not named like a connector'}},
      }}
    ] } });
    else if (method === 'thread/start') {
      const tid = 'e2e-thread-' + (seq++);
      const now = Math.floor(Date.now() / 1000);
      const t = { id: tid, cwd: params.cwd || process.cwd(), name: params.name || ('会话 ' + tid), preview: '', createdAt: now, updatedAt: now, status: { type: 'idle' }, turns: [], archived: false };
      threads.set(tid, t);
      send({ id, result: { thread: t } });
    } else if (method === 'thread/list') {
      send({ id, result: { data: [...threads.values()].filter((t) => Boolean(t.archived) === Boolean(params.archived)), nextCursor: null } });
    } else if (method === 'thread/read') {
      const t = threads.get(params.threadId);
      if (!t) send({ id, error: { code: -32600, message: 'no rollout found for thread id' } });
      else send({ id, result: { thread: t } });
    } else if (method === 'thread/resume') {
      const t = threads.get(params.threadId);
      send({ id, result: { thread: t || { id: params.threadId, turns: [] } } });
    } else if (method === 'thread/name/set') {
      const t = threads.get(params.threadId);
      if (t) t.name = params.name;
      send({ id, result: {} });
    } else if (method === 'thread/delete') {
      threads.delete(params.threadId);
      send({ id, result: {} });
    } else send({ id, result: {} });
  }
});
`;
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return bin;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startMockDirectMcp(t) {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'mock-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'demo_mail_mcp', version: '1.0' } } }));
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [
            { name: 'scan', description: 'Scan mailbox', inputSchema: { type: 'object', properties: {} } },
            { name: 'post', description: 'Send mail', inputSchema: { type: 'object', properties: {} } },
          ],
        },
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const { port } = srv.address();
  return `http://127.0.0.1:${port}/mcp`;
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-col-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const fakeBin = writeFakeCodex(dir);
  const mockDirectUrl = await startMockDirectMcp(t);
  const upstreamsFile = path.join(dir, 'upstreams.json');
  fs.writeFileSync(upstreamsFile, JSON.stringify({
    upstreams: [
      { id: 'demo_mail_mcp', name: 'Demo Mail MCP', type: 'mcp-http', url: mockDirectUrl, legacyPrefix: 'demo_mail_mcp' },
    ],
  }));

  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CODEX_HOME: path.join(dir, '.codex'),
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_CODEX_BIN: fakeBin,
      CWEB_WORKSPACE: dir,
      CWEB_STATE_DIR: path.join(dir, 'state'),
      CWEB_CONFIG_DIR: path.join(dir, 'config'),
      CWEB_CONVERSATION_ROOT: path.join(dir, 'conversations'),
      CWEB_COLLECTION_ROOT: path.join(dir, 'collections'),
      CWEB_CHATGPT_UPSTREAMS_FILE: upstreamsFile,
      CWEB_CHATGPT_UPSTREAMS_CONFIG: upstreamsFile,
      CWEB_REQUIRE_AUTH: '0',
      CWEB_PUBLIC_ORIGIN: origin,
      CWEB_CODEX_TRANSPORT: 'stdio',
      CWEB_ACCESS_PROFILE: 'full',
      CWEB_AUTONOMOUS_MODE: '1',
      CWEB_MCP_APPS: '0',
      CWEB_SHARED_MCP: '0',
      CWEB_LIFECYCLE_MAINTENANCE_ON_START: '0',
      CWEB_SANDBOX_SWEEP_ON_START: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });

  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(`${origin}/readyz`)).ok) { ready = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(ready, true, `server failed to start: ${stderr}`);

  const browser = await chromium.launch({ executablePath: CHROMIUM_PATH, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());

  return { origin, browser, dir };
}

test('e2e: inline sidebar project collections (no page reload, no archive, memory/MCP, desktop + mobile)', async (t) => {
  const { origin, browser } = await setup(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#toolkitQuickCollections');
  await page.waitForFunction(() => Boolean(window.__cwebAppBridge && window.__cwebCollectionsController));
  await page.evaluate(() => { window.__spaSentinel = 'alive-no-reload'; });

  // Open sidebar Project Collections panel
  await page.click('#toolkitQuickCollections');
  await page.waitForSelector('#collectionTools [data-collection-action="create"]');

  // New collections are local and do not need connector discovery until requested.
  let inventoryRequests = 0;
  page.on('request', (request) => {
    if (/\/api\/collections\/(allocations|account-apps|mcp-servers)(\?|$)/.test(request.url())) inventoryRequests++;
  });
  await page.click('#collectionTools [data-collection-action="create"]');
  await page.waitForSelector('.collection-modal input[type="text"]');
  // Verify NO remote location picker exists
  assert.equal(await page.locator('.collection-location-picker').count(), 0);
  await page.fill('.collection-modal input[type="text"]', '余');
  await page.click('.collection-modal button[type="submit"]');
  await page.waitForSelector('.collection-card');

  assert.equal(inventoryRequests, 0);
  // Verify collection expanded inline without reloading the page or changing URL
  assert.equal(await page.evaluate(() => window.__spaSentinel), 'alive-no-reload');
  assert.equal(await page.evaluate(() => window.location.search), '');

  // Verify action menu has NO "封存" button
  await page.click('.collection-card .collection-actions-summary');
  const menuText = await page.locator('.collection-card .collection-action-menu').textContent();
  assert.ok(menuText.includes('指令与记忆'));
  assert.ok(menuText.includes('MCP 与应用'));
  assert.ok(menuText.includes('永久删除'));
  assert.equal(menuText.includes('封存'), false);

  // Edit and save instructions & memory
  await page.click('.collection-card .collection-action:has-text("指令与记忆")');
  await page.waitForSelector('.collection-memory-textarea:not([disabled])');
  await page.fill('.collection-memory-textarea', '余生设备规则：DESKTOP-UQ2T725');
  await page.click('.collection-modal button.primary-button');
  await page.waitForSelector('.collection-memory-status.success');
  await page.click('.collection-modal .icon-button');

  // Unified gateway allocations: identical inventory IDs do not create duplicate controls;
  // overlapping direct upstream + Codex MCP + ChatGPT app collapse into one entry; system connectors stay collapsed.
  await page.route('**/api/collections/allocations', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    await route.fulfill({ response, json: { ...payload, items: [...payload.items, ...payload.items] } });
  });
  const openAllocation = async () => {
    await page.click('.collection-card .collection-actions-summary');
    await page.click('.collection-card .collection-action:has-text("MCP 与应用")');
    await page.waitForSelector('.collection-allocation input[value="demo-mail"]');
  };
  const save = page.locator('.collection-modal .primary-button');
  const checkbox = page.locator('.collection-allocation input[value="demo-mail"]');
  await openAllocation();
  assert.equal(await checkbox.count(), 1);
  assert.equal(await save.isDisabled(), true);
  assert.equal(await page.locator('.collection-mcp-field[data-channel=direct] input').count(), 1);
  assert.equal(await page.locator('.collection-mcp-field[data-channel=codex_mcp] input').count(), 1);
  assert.equal(await page.locator('.collection-mcp-field[data-channel=personal_connector] input').count(), 1);
  assert.equal(await page.locator('.collection-allocation input[value="asdk_app_demomail"]').count(), 0);
  const moreConnectors = page.locator('details.collection-more-connectors');
  assert.equal(await moreConnectors.count(), 1);
  assert.equal(await moreConnectors.evaluate((el) => el.open), false);
  assert.equal(await moreConnectors.locator('input').count(), 7);
  await checkbox.check();
  const search = page.locator('.collection-allocation-search');
  await search.fill('Other 0');
  assert.equal(await moreConnectors.evaluate((el) => el.open), true);
  assert.equal(await moreConnectors.locator('input[value="future_0"]').isVisible(), true);
  await search.fill('Demo Connector');
  assert.equal(await checkbox.isVisible(), false);
  const personal = page.locator('.collection-mcp-field[data-channel=personal_connector] input');
  assert.equal(await personal.isChecked(), false);
  await personal.check();
  assert.equal(await checkbox.isChecked(), true);
  await personal.uncheck();
  await search.fill('');
  assert.equal(await checkbox.isVisible(), true);
  assert.equal(await save.isEnabled(), true);
  await checkbox.uncheck();
  assert.equal(await save.isDisabled(), true);
  await checkbox.check();
  await save.click();
  await page.waitForSelector('.collection-modal', { state: 'detached' });
  await page.waitForFunction(() => window.__cwebCollectionsController.data.collections[0]?.mcpServers.includes('demo-mail'));

  // Verify collection-scoped gateway status exposes allowed direct upstream and hides unselected items
  const colId = await page.evaluate(() => window.__cwebCollectionsController.data.collections[0].id);
  const scopedStatus = await (await fetch(`${origin}/api/mcp/chatgpt/status?collection=${encodeURIComponent(colId)}`)).json();
  assert.equal(scopedStatus.subMcps.some((s) => s.direct && s.server === 'demo_mail_mcp'), true, JSON.stringify(scopedStatus.subMcps));
  assert.equal(scopedStatus.subMcps.some((s) => s.id === 'asdk_app_demo'), false, JSON.stringify(scopedStatus.subMcps));

  await openAllocation();
  assert.equal(await checkbox.isChecked(), true);
  assert.equal(await save.isDisabled(), true);
  await page.keyboard.press('Escape');

  // The optional allocation panel loads only once and retains checked items across collapse.
  await page.click('#collectionTools [data-collection-action="create"]');
  await page.fill('.collection-modal input[type=text]', '临时集合');
  const previousRequests = inventoryRequests;
  const disclosure = page.locator('.collection-create-options > summary');
  await disclosure.click();
  await checkbox.check();
  await disclosure.click();
  await disclosure.click();
  assert.equal(await checkbox.isChecked(), true);
  assert.equal(inventoryRequests - previousRequests, 1);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.collection-card').count(), 1);

  // Create a session inside "余" -> opens inline in main pane with ZERO reload
  await page.click('.collection-card .collection-new-thread');
  await page.waitForSelector('#collectionContextBadge:not(.hidden)');
  assert.equal(await page.evaluate(() => window.__spaSentinel), 'alive-no-reload');
  assert.equal(await page.evaluate(() => window.location.search), '');
  const badgeText = await page.locator('#collectionContextBadge').textContent();
  assert.ok(badgeText.includes('余'), `expected badge to include 余, got ${badgeText}`);

  const createdThreadId = await page.evaluate(() => window.__cwebAppBridge.getCurrentThreadId());
  assert.ok(createdThreadId, 'expected created collection thread to be selected');

  // Collection thread is NOT cluttering normal #threadList ("最近")
  assert.equal(await page.locator(`#threadList .thread[data-thread-id="${createdThreadId}"]`).count(), 0);

  // Searching finds the collection thread with a "📁 余" tag
  await page.waitForFunction(() => !window.__cwebAppBridge?.getState?.()?.threadListInFlight);
  await page.click('#toolkitQuickSearch');
  await page.fill('#threadSearch', createdThreadId);
  const searchTagEl = await page.waitForSelector(`#threadList .thread[data-thread-id="${createdThreadId}"] .thread-collection-tag`);
  const searchTag = await searchTagEl.textContent();
  assert.ok(searchTag.includes('余'), `expected search tag to include 余, got ${searchTag}`);
  await page.click('#threadSearchClear');
  await page.click('#toolkitPopoverClose');
  assert.equal(await page.locator(`#threadList .thread[data-thread-id="${createdThreadId}"]`).count(), 0);

  // Clicking top header badge opens Instructions & Memory modal directly
  await page.click('#collectionContextBadge');
  await page.waitForSelector('.collection-memory-textarea:not([disabled])');
  assert.equal(await page.inputValue('.collection-memory-textarea'), '余生设备规则：DESKTOP-UQ2T725');
  await page.click('.collection-modal .icon-button');

  // Reopen collections popover and verify inline thread row is visible inside "余"
  await page.click('#toolkitQuickCollections');
  await page.waitForSelector('.collection-thread-row');
  assert.equal(await page.locator('.collection-thread-row').count(), 1);

  // Check mobile viewport responsiveness (390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const mobileCardBox = await page.locator('.collection-card').boundingBox();
  assert.ok(mobileCardBox && mobileCardBox.width > 180 && mobileCardBox.width <= 390, `unexpected mobile card box: ${JSON.stringify(mobileCardBox)}`);

  // Delete collection permanently -> removes collection & thread cleanly
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.click('.collection-card .collection-actions-summary');
  await page.click('.collection-card .collection-action.danger');
  await page.waitForSelector('.collection-modal input[type="text"]');
  await page.fill('.collection-modal input[type="text"]', '余');
  await page.click('.collection-modal button[type="submit"]');
  await page.waitForSelector('.collections-state');
  assert.equal(await page.locator('.collection-card').count(), 0);
  assert.equal(pageErrors.length, 0, `unexpected page errors: ${pageErrors.join('; ')}`);
});

test('e2e: local collections recover after a rolling update, including from an archived or filtered sidebar', async (t) => {
  const { origin, browser, dir } = await setup(t);
  const send = async (url, body) => {
    const res = await fetch(origin + url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
    });
    assert.ok(res.ok, await res.clone().text());
    return res.json();
  };
  const rpc = async (method, params) => (await send('/api/rpc', { method, params })).result;
  const { collection } = await send('/api/collections', { name: '余' });
  const ids = [];
  for (const title of ['余生设备', '余生User']) {
    const { thread } = await rpc('thread/start', { collectionId: collection.id });
    ids.push(thread.id);
    await rpc('thread/name/set', { threadId: thread.id, name: title });
  }
  const { thread: ordinary } = await rpc('thread/start', { cwd: dir });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, locale: 'zh-CN', colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let legacy = true;
  await page.route('**/api/collections', (route) => legacy
    ? route.fulfill({ json: { location: 'remote', root: '/srv/development', collections: [{ name: '余', location: 'remote' }] } })
    : route.continue());
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.click('#toolkitQuickCollections');
  await page.waitForSelector('.collections-state.error');
  assert.equal(await page.locator('.collection-card').count(), 0);
  assert.equal(await page.locator('#collectionTools button:enabled').count(), 0);
  legacy = false;
  await page.click('.collections-retry');
  await page.waitForFunction(() => document.querySelectorAll('.collection-thread-row').length === 2);
  assert.equal(await page.locator('.collection-count').innerText(), '2');
  assert.equal(await page.locator('.collection-new-thread').count(), 1);
  assert.equal(await page.locator('.collection-card-head button').count(), 3);
  assert.equal(await page.locator('.collection-chip, .collection-quick-new').count(), 0);
  for (const id of ids) assert.equal(await page.locator(`#threadList [data-thread-id="${id}"]`).count(), 0);
  assert.equal(await page.locator(`#threadList .thread[data-thread-id="${ordinary.id}"]`).count(), 1);
  await page.click('.collection-toggle');
  assert.equal(await page.locator('.collection-thread-row').count(), 0);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.click('#toolkitQuickCollections');
  await page.waitForSelector('.collection-toggle[aria-expanded=false]');
  await page.click('.collection-toggle');
  await page.waitForSelector('.collection-thread-open');
  await page.click('.collection-actions-summary');
  assert.equal(await page.locator('.collection-action').count(), 5);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#toolkitPopover').isVisible(), true);
  assert.equal(await page.locator('.collection-action-menu').count(), 0);
  await page.locator('.collection-thread-menu-btn').last().click();
  await page.click('.collection-actions-summary');
  assert.equal(await page.locator('.collection-thread-menu').count(), 0);
  await page.click('.collection-action:has-text("空间用量")');
  await page.waitForSelector('.collection-usage .collection-size-row.total');
  assert.match(await page.locator('.collection-usage').innerText(), /2 条会话/);
  assert.match(await page.locator('.collection-usage').innerText(), /指令、记忆与设置/);
  await page.click('#collectionTools .collections-icon-button');
  await page.waitForSelector('.collection-directory-item');
  assert.equal(await page.inputValue('.collection-root-dialog input'), path.join(dir, 'collections'));
  assert.equal(await page.locator('.collection-root-dialog .error').innerText(), '');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#toolkitPopover').isVisible(), true);
  await page.click('#toolkitQuickSearch');
  await page.fill('#threadSearch', '余');
  await page.waitForFunction(() => document.querySelectorAll('#threadList .thread-collection-tag').length === 2);
  await page.click('#toolkitQuickCollections');
  assert.equal(await page.locator('#threadList .thread-collection-tag').count(), 0);
  await page.click('#archivedThreads');
  await page.waitForFunction(() => window.__cwebAppBridge.getState().archivedView && !window.__cwebAppBridge.getState().threadListInFlight);
  await page.click('#toolkitQuickCollections');
  await page.waitForFunction(() => document.querySelectorAll('.collection-thread-row').length === 2);
  await page.locator('.collection-thread-open').first().click();
  await page.waitForSelector('#collectionContextBadge:not(.hidden)');

  for (const width of [390, 320]) {
    const mobile = await browser.newPage({ viewport: { width, height: 760 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
    mobile.on('pageerror', (e) => errors.push(e.message));
    await mobile.goto(origin, { waitUntil: 'domcontentloaded' });
    await mobile.tap('#menuToggle');
    await mobile.tap('#toolkitQuickCollections');
    await mobile.waitForSelector('.collection-thread-open');
    await mobile.tap('.collection-actions-summary');
    const metrics = await mobile.evaluate(() => {
      const menu = document.querySelector('.collection-action-menu').getBoundingClientRect();
      const pane = document.querySelector('#toolkitCollectionsPane');
      return [menu.left, menu.right, menu.bottom, pane.scrollWidth - pane.clientWidth];
    });
    assert.ok(metrics[0] >= 0 && metrics[1] <= width && metrics[2] <= 760 && metrics[3] <= 1, JSON.stringify({ width, metrics }));
    await mobile.tap('.collection-action:has-text("指令与记忆")');
    await mobile.waitForSelector('.collection-memory-textarea:enabled');
    await mobile.tap('.collection-modal .icon-button');
    await mobile.locator('.collection-thread-open').first().tap();
    await mobile.waitForSelector('#collectionContextBadge:not(.hidden)');
    assert.equal(await mobile.locator('#sidebar.open').count(), 0);
    await mobile.close();
  }
  // A detached native chat still has the same disk cwd. It must stay in
  // Recents after reload and must not be deleted with its former collection.
  assert.equal(await page.evaluate(() => window.__cwebAppBridge.getState().archivedView), false);
  const current = await page.evaluate(() => window.__cwebAppBridge.getCurrentThreadId());
  await page.click('#toolkitQuickCollections');
  await page.click('.collection-thread-row.active .collection-thread-menu-btn');
  await page.click('.collection-thread-menu .collection-action:has-text("移出集合")');
  await page.waitForSelector(`#threadList .thread[data-thread-id="${current}"]`);
  await page.waitForSelector('#collectionContextBadge.hidden', { state: 'attached' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.click('#toolkitQuickCollections');
  await page.waitForSelector('.collection-thread-row');
  assert.equal(await page.locator('.collection-thread-row').count(), 1);
  await page.click('#toolkitQuickCollections');
  const recents = page.locator('#threadList [data-thread-id="' + ordinary.id + '"]');
  await recents.locator('.thread-menu-button').click();
  assert.equal(await recents.locator('.thread-menu-move').count(), 1);
  await recents.locator('.thread-menu-move').click();
  await page.waitForSelector('.collection-move-modal select');
  assert.equal(await page.inputValue('.collection-move-modal select'), collection.id);
  assert.match(await page.locator('.collection-move-modal').innerText(), /永久删除集合/);
  await page.click('.collection-move-modal .primary-button');
  await recents.waitFor({ state: 'detached' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.click('#toolkitQuickCollections');
  await page.waitForSelector('.collection-thread-row[data-thread-id="' + ordinary.id + '"]');
  assert.equal(await page.locator('.collection-thread-row').count(), 2);
  assert.equal(await recents.count(), 0);
  await page.click('.collection-actions-summary');
  await page.click('.collection-action-menu .collection-action.danger');
  await page.waitForSelector('.collection-delete-modal .collection-size-row.total');
  assert.match(await page.locator('.collection-delete-modal .collection-usage').innerText(), /2 条会话/);
  const storage = await page.evaluate(({deleted, survivor, collectionId}) => {
    const key = id => 'cweb_draft_v1:' + window.__cwebAppBridge.getState().composerKey(id);
    const cache = { deleted: key(deleted), surviving: key(survivor),
      legacy: 'cweb:managed:' + collectionId + ':_:cweb_draft_v1' };
    for (const name of Object.values(cache)) localStorage.setItem(name, 'draft');
    localStorage.setItem(cache.deleted + ':attachments', '[]');
    return cache;
  }, { deleted: ordinary.id, survivor: current, collectionId: collection.id });
  await page.fill('.collection-delete-modal input', '余');
  await page.click('.collection-delete-modal button[type="submit"]');
  await page.waitForSelector('.collections-state');
  const isClean = ({deleted, surviving, legacy}) => localStorage.getItem(deleted) === null &&
    localStorage.getItem(deleted + ':attachments') === null && localStorage.getItem(legacy) === null &&
    localStorage.getItem(surviving) === 'draft';
  await page.waitForFunction(isClean, storage);
  const remaining = await rpc('thread/list', { limit: 100, archived: false });
  assert.deepEqual(remaining.data.filter((item) => ids.includes(item.id)).map((item) => item.id), [current]);
  assert.equal(remaining.data.some(row => row.id === ordinary.id), false);
  // Simulate a browser that was offline and still has the pre-delete keys.
  await page.goto('about:blank');
  await page.addInitScript(({deleted,surviving,legacy}) => {
    if (!location.protocol.startsWith('http')) return;
    for (const name of [deleted,surviving,legacy]) localStorage.setItem(name, 'draft');
    localStorage.setItem(deleted + ':attachments', '[]');
  },storage);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(isClean, storage, {timeout: 5500});
  assert.equal(fs.existsSync(dir), true);
  assert.deepEqual(errors, []);
});
