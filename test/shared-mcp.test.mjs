import './fixtures/mail-settings.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { CodexRpcError } from '../src/codex-client.mjs';
import { SharedMcpRelay, sharedToolName, SHARED_MCP_NAME, prepareSharedMcpThread } from '../src/shared-mcp.mjs';
import { ensureSharedMcpConfig, sharedMcpScript } from '../src/shared-mcp-config.mjs';
import {
  GMAIL_CONNECTOR_ID,
  OUTLOOK_EMAIL_CONNECTOR_ID,
  ICLOUD_MAIL_CONNECTOR_ID,
  isCustomUserMcpAppId,
  isDefaultSharedAccountApp,
  enrichChatgptToolResult,
  extractSubMcpCatalog,
  formatSubMcpInstructions,
  normalizeToolDefinition,
  sanitizeInputSchema,
  StandaloneChatgptMcpHub,
} from '../src/cweb-chatgpt-mcp.mjs';

test('fresh threads without rollout files stay loaded; only cold threads resume for MCP', async (t) => {
  const calls = [], client = { request: async (...args) => calls.push(args) };
  const schema = { paramsSchema: { properties: { excludeTurns: {}, model: {} } } };
  await prepareSharedMcpThread(client, { threadId: 'new', status: { type: 'idle' } }, schema);
  assert.equal(calls.length, 0);
  await prepareSharedMcpThread(client, { threadId: 'cold', status: { type: 'notLoaded' } }, schema);
  assert.deepEqual(calls, [['thread/resume', { threadId: 'cold', excludeTurns: true }, 60000, undefined]]);

  calls.length = 0;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-rollout-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rolloutFile = path.join(dir, 'rollout-1.jsonl');
  await writeFile(rolloutFile, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'cold-model', model: null } }),
    JSON.stringify({ type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-6-astra' } }),
  ].join('\n') + '\n');
  await prepareSharedMcpThread(client, { threadId: 'cold-model', status: { type: 'notLoaded' }, path: rolloutFile }, schema);
  assert.deepEqual(calls, [['thread/resume', { threadId: 'cold-model', excludeTurns: true, model: 'gpt-6-astra' }, 60000, undefined]]);

  calls.length = 0;
  await prepareSharedMcpThread(client, { threadId: 'cold-override', status: { type: 'notLoaded' }, model: 'gpt-6.2-astra', path: rolloutFile }, schema);
  assert.deepEqual(calls, [['thread/resume', { threadId: 'cold-override', excludeTurns: true, model: 'gpt-6-astra' }, 60000, undefined]]);

  calls.length = 0;
  await prepareSharedMcpThread(client, { threadId: 'cold-orch', status: { type: 'notLoaded' }, model: 'cweb/orchestrator' }, schema);
  assert.deepEqual(calls, [['thread/resume', { threadId: 'cold-orch', excludeTurns: true }, 60000, undefined]]);

  await assert.rejects(prepareSharedMcpThread({ request: async () => { throw Error('resume unavailable'); } }, { threadId: 'cold', status: { type: 'notLoaded' } }, schema), /resume unavailable/);
});

async function fixture(t, options = {}) {
  const relay = new SharedMcpRelay(); t.after(() => relay.close());
  const state = { policy: {}, writable: true, apps: [{ id: 'memory', enabled: true, callable: true }, { id: 'github', enabled: true, callable: true }], calls: [], extra: {}, ...options };
  const request = async (method, params, timeout, signal) => {
    state.calls.push({ method, params, timeout, signal });
    if (method === 'app/installed') return { apps: state.apps };
    if (method === 'mcpServerStatus/list') return { data: params.cursor ? [{ name: 'codex_apps', tools: {
      'memorybridge.memory_status': { name: 'memorybridge.memory_status', inputSchema: { type: 'object', properties: {} }, description: 'Read memory status', _meta: { connector_id: 'memory' }, annotations: { readOnlyHint: true } },
      'github.push': { name: 'github.push', description: 'Push a commit', inputSchema: { type: 'object', properties: { branch: { type: 'string' } }, required: ['branch'] }, _meta: { connector_id: 'github', ui: { resourceUri: 'ui://github/panel' } } }, ...state.extra,
    }, resources: [{ uri: 'ui://github/panel', name: 'GitHub' }] }] : [{ name: 'cloudflare', tools: { list: { inputSchema: { type: 'object', properties: {} } } }, resources: [{ uri: 'file://zones', name: 'Zones' }] }], nextCursor: params.cursor ? null : 'second' };
    if (method === 'mcpServer/tool/call') return state.toolResult || { content: [{ type: 'text', text: 'ok' }, { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }], structuredContent: { ok: true }, isError: false };
    if (method === 'mcpServer/resource/read') return { contents: [{ uri: params.uri, mimeType: 'text/plain', text: 'read' }] };
    throw Error('Unexpected method '+method);
  };
  const lease = await relay.open({ threadId: 'thread-a', request, policy: async () => state.policy, writable: () => state.writable });
  const send = async (method, params = {}, init = {}) => {
    const response = await fetch(lease.env.CWEB_SHARED_MCP_URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.env.CWEB_SHARED_MCP_LEASE}`, ...init.headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), ...init });
    return { status: response.status, body: await response.json() };
  };
  const rpc = async (method, params = {}) => { const { status, body } = await send(method, params); assert.equal(status, 200); if (body.error) throw Error(body.error.message); return body.result; };
  const search = async query => (await rpc('tools/call', { name: 'search_tools', arguments: { query, limit: 20 } })).structuredContent;
  const call = (name, args = {}) => rpc('tools/call', { name: 'call_tool', arguments: { name, arguments: args } });
  return { relay, lease, request, state, send, rpc, search, call };
}

test('discovery stays small and lazily searches every official MCP page with exact schemas', async t => {
  const f = await fixture(t);
  assert.equal((await f.rpc('initialize', { protocolVersion: '2024-11-05' })).protocolVersion, '2024-11-05');
  const listed = await f.rpc('tools/list'); assert.deepEqual(listed.tools.map(t => t.name), ['search_tools', 'call_tool']); assert.equal(f.state.calls.length, 0);
  const found = await f.search('memory'); assert.equal(found.total, 1); assert.equal(found.tools[0].originalName, 'memorybridge.memory_status'); assert.equal(found.tools[0]._meta.connector_id, 'memory');
  assert.equal((await f.search('')).total, 3);
  assert.ok(f.state.calls.filter(c => c.method === 'mcpServerStatus/list').every(c => c.params.threadId === 'thread-a'));
  const result = await f.call(found.tools[0].name); assert.equal(result.structuredContent.ok, true); assert.equal(result.content[1].type, 'image');
  const invoked = f.state.calls.find(c => c.method === 'mcpServer/tool/call'); assert.deepEqual(invoked.params, { threadId: 'thread-a', server: 'codex_apps', tool: 'memorybridge.memory_status', arguments: {} });
});

test('collection choices, installed state and removal are rechecked at invocation', async t => {
  const f = await fixture(t, { policy: { accountApps: ['memory'], mcpServers: [] } });
  const found = await f.search(''); assert.equal(found.total, 1);
  const name = found.tools[0].name;
  f.state.policy.accountApps = []; await assert.rejects(f.call(name), /未获/);
  f.state.policy.accountApps = ['memory']; f.state.apps[0].callable = false; await assert.rejects(f.call(name), /未获/);
  f.state.apps[0].callable = true; f.state.apps[0].enabled = false; await assert.rejects(f.call(name), /未获/);
  f.state.apps[0].enabled = true; f.state.policy.closed = true; await assert.rejects(f.call(name), /已停止/);
  assert.equal(f.state.calls.filter(c => c.method === 'mcpServer/tool/call').length, 0);
});

test('newly connected tools are discovered without restarting the relay', async t => {
  const f = await fixture(t); assert.equal((await f.search('new_tool')).total, 0);
  f.state.extra.new_tool = { inputSchema: { type: 'object' }, _meta: { connector_id: 'memory' } };
  assert.equal((await f.search('new_tool')).total, 1);
});

for (const { id, label, keyword, read, send } of [
  { id: GMAIL_CONNECTOR_ID, label: 'Gmail', keyword: 'gmail', read: 'gmail.search', send: 'gmail.send' },
  {
    id: OUTLOOK_EMAIL_CONNECTOR_ID, label: 'Microsoft Outlook Email', keyword: 'outlook',
    read: 'microsoft_outlook_email.search_messages', send: 'microsoft_outlook_email.send_email',
  },
  {
    id: ICLOUD_MAIL_CONNECTOR_ID, label: 'iCloud Mail', keyword: 'icloud',
    read: 'icloud_mail.search_messages', send: 'icloud_mail.send_message',
  },
]) {
  test(`authorized ${label} is discoverable in relay and hub within collection and read-only limits`, async t => {
    const mail = { id, runtimeName: label, enabled: true, callable: true };
    assert.equal(isDefaultSharedAccountApp(mail), true);
    assert.equal(isDefaultSharedAccountApp({ ...mail, id: 'connector_openai_mail_test' }), false);
    const calendar = { id: 'connector_calendar', runtimeName: 'Calendar', enabled: true, callable: true };
    const apps = [{ id: 'asdk_app_custom', enabled: true, callable: true }, mail, calendar, { id: 'github', enabled: true, callable: true }];
    const extra = {
      [read]: { _meta: { connector_id: id, connector_name: label }, annotations: { readOnlyHint: true } },
      [send]: { _meta: { connector_id: id, connector_name: label }, annotations: { readOnlyHint: false } },
      'calendar.list': { _meta: { connector_id: calendar.id, connector_name: 'Calendar' }, annotations: { readOnlyHint: true } },
    };
    const policy = {};
    const f = await fixture(t, { apps, extra, policy });
    assert.equal((await f.search(keyword)).total, 2);
    assert.equal((await f.search('github')).total, 0);
    assert.equal((await f.search('calendar')).total, 0);
    f.lease.setReadOnly(true);
    const search = (await f.search(keyword)).tools;
    assert.deepEqual(search.map(tool => tool.originalName), [read]);
    await f.call(search[0].name);
    f.state.policy = { accountApps: [] };
    await assert.rejects(f.call(search[0].name), /未获/);
    f.state.policy = policy;

    const servers = [{ name: 'codex_apps', tools: extra }];
    const catalog = (opts = {}) => extractSubMcpCatalog({ servers, apps, ...opts });
    assert.equal(catalog().totalTools, 2);
    mail.callable = false;
    assert.equal(catalog().totalTools, 0);
    await assert.rejects(f.call(search[0].name), /未获/);
    assert.equal(extractSubMcpCatalog({ servers, apps: [] }).totalTools, 0);

    mail.callable = true;
    f.state.policy = { additionalAccountApps: ['connector_calendar'] };
    assert.equal((await f.search('calendar')).total, 1);
    assert.equal(catalog({ additionalAccountApps: ['connector_calendar'] }).totalTools, 3);
    calendar.enabled = false;
    assert.equal((await f.search('calendar')).total, 0);
    assert.equal(catalog({ additionalAccountApps: ['connector_calendar'] }).totalTools, 2);
  });
}

test('embedded hub does not replay a mail send on an ambiguous RPC error', async t => {
  const id = OUTLOOK_EMAIL_CONNECTOR_ID;
  const send = 'microsoft_outlook_email.send_email';
  let calls = 0;
  const hub = new StandaloneChatgptMcpHub({
    getClient: async () => ({
      request: async (method) => {
        if (method === 'thread/start') return { thread: { id: 'outlook-test-thread' } };
        if (method === 'app/installed') return { apps: [{ id, enabled: true, callable: true }] };
        if (method === 'config/mcpServer/reload') return {};
        if (method === 'mcpServerStatus/list') return { data: [{ name: 'codex_apps', tools: {
          [send]: { _meta: { connector_id: id, connector_name: 'Microsoft Outlook Email' } },
        } }] };
        if (method === 'mcpServer/tool/call') {
          calls++;
          throw new CodexRpcError('Outlook message thread not found', { code: -32600, message: 'Outlook message thread not found' });
        }
        throw Error(`Unexpected method: ${method}`);
      },
    }),
  });
  t.after(() => hub.close());
  await assert.rejects(hub.dispatch('tools/call', { name: 'call_tool', arguments: { name: send } }), /Outlook message thread not found/);
  assert.equal(calls, 1);
});

test('native null optionals become valid MCP results for strict SDK clients', async t => {
  const f = await fixture(t, { toolResult: { content: [{ type: 'text', text: 'ok' }], structuredContent: null, _meta: null, isError: null } });
  const name = (await f.search('memory')).tools[0].name;
  assert.deepEqual(await f.call(name), { content: [{ type: 'text', text: 'ok' }] });
  f.state.toolResult.isError = true;
  assert.equal((await f.call(name)).isError, true);
});

test('names are bounded and stable without normalization collisions', () => {
  assert.notEqual(sharedToolName('x', 'a.b'), sharedToolName('x', 'a_b'));
  assert.notEqual(sharedToolName('x', 'list'), sharedToolName('y', 'list'));
  assert.match(sharedToolName('codex_apps', 'long'.repeat(80)), /^[a-zA-Z0-9_-]{1,64}$/);
  assert.equal(sharedToolName('x', 'test'), sharedToolName('x', 'test'));
});

test('calls require discovery, retain scope and do not retry side effects', async t => {
  const f = await fixture(t); const name = sharedToolName('codex_apps', 'github.push');
  await assert.rejects(f.call(name), /先用 search_tools/);
  await f.search('github');
  f.state.writable = false; await assert.rejects(f.call(name, { branch: 'main' }), /暂停/);
  f.state.writable = true;
  const result = await f.rpc('tools/call', { threadId: 'other-thread', server: 'forged', name: 'call_tool', arguments: { name, arguments: { branch: 'main' } } });
  assert.equal(result.isError, false);
  assert.equal(f.state.calls.filter(c => c.method === 'mcpServer/tool/call').length, 1);
  assert.equal(f.state.calls.at(-1).params.threadId, 'thread-a');
});

test('lease expiry, browser origins and forged host requests fail closed', async t => {
  const f = await fixture(t);
  for (const headers of [{ authorization: 'Bearer wrong' }, { authorization: `Bearer ${f.lease.env.CWEB_SHARED_MCP_LEASE}`, origin: 'https://evil.invalid' }]) {
    assert.equal((await f.send('tools/list', {}, { headers })).status, 403);
  }
  const forged = await new Promise((resolve, reject) => {
    const request = http.request(f.lease.env.CWEB_SHARED_MCP_URL, { method: 'POST', headers: { host: 'evil.invalid', authorization: `Bearer ${f.lease.env.CWEB_SHARED_MCP_LEASE}` } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end('{}');
  });
  assert.equal(forged, 403);
  f.lease.close(); assert.equal((await f.send('tools/list')).status, 403);
});

test('revoking a lease during catalog loading prevents a subsequent tool call', async t => {
  const f = await fixture(t); const name = (await f.search('memory')).tools[0].name;
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  f.state.policy = {};
  const internal = [...f.relay.leases.values()][0];
  internal.policy = async () => { entered(); await gate; return {}; };
  const call = f.call(name); await ready; f.lease.close(); release();
  await assert.rejects(call, /已结束/);
  assert.equal(f.state.calls.filter(c => c.method === 'mcpServer/tool/call').length, 0);
});

test('simultaneous leases never share a discovered tool or official thread', async t => {
  const f = await fixture(t); await f.search('memory');
  const other = await f.relay.open({ threadId: 'thread-b', request: f.request, policy: async () => ({ accountApps: [], mcpServers: [] }) });
  const r = await fetch(other.env.CWEB_SHARED_MCP_URL, { method: 'POST', headers: { authorization: `Bearer ${other.env.CWEB_SHARED_MCP_LEASE}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_tools', arguments: { query: '' } } }) });
  assert.equal((await r.json()).result.structuredContent.total, 0);
  assert.ok(f.state.calls.some(c => c.params.threadId === 'thread-b'));
  f.lease.close(); other.close();
});

test('resource reads preserve content and enforce connector choice', async t => {
  const f = await fixture(t); const resources = (await f.rpc('resources/list')).resources;
  assert.equal(resources.length, 2);
  assert.equal((await f.rpc('resources/read', { uri: resources[1].uri })).contents[0].text, 'read');
  f.state.policy.accountApps = ['memory'];
  await assert.rejects(f.rpc('resources/read', { uri: resources[1].uri }), /未获/);
  await assert.rejects(f.rpc('resources/read', { uri: 'https://not-in-the-inventory.invalid' }), /未获/);
});

test('stdio transport inherits only a task lease and is empty outside Web tasks', async t => {
  const f = await fixture(t);
  async function execute(env) {
    const child = spawn(process.execPath, [sharedMcpScript], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe','pipe','pipe'] });
    let out = '', err = ''; child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })+'\n');
    const code = await new Promise(resolve => child.once('close', resolve)); assert.equal(code, 0); assert.equal(err, '');
    return JSON.parse(out);
  }
  assert.equal((await execute(f.lease.env)).result.tools.length, 2);
  assert.deepEqual((await execute({})).result.tools, []);
  f.lease.close(); assert.match((await execute(f.lease.env)).error.message, /已结束/);
});

test('managed MCP config preserves existing entries and contains no account or lease credentials', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-mcp-config-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mcp.json');
  await writeFile(file, JSON.stringify({ extra: { preserve: true }, mcpServers: { local: { command: 'local-command' } } }));
  await Promise.all([ensureSharedMcpConfig(file), ensureSharedMcpConfig(file)]);
  const first = await readFile(file, 'utf8'); const saved = JSON.parse(first);
  assert.equal(saved.extra.preserve, true); assert.equal(saved.mcpServers.local.command, 'local-command');
  assert.deepEqual(saved.mcpServers[SHARED_MCP_NAME], { command: process.execPath, args: [sharedMcpScript] });
  await ensureSharedMcpConfig(file); assert.equal(await readFile(file, 'utf8'), first);
  await writeFile(file, '{broken'); await assert.rejects(ensureSharedMcpConfig(file)); assert.equal(await readFile(file, 'utf8'), '{broken');
  await writeFile(file, JSON.stringify({ mcpServers: { [SHARED_MCP_NAME]: { command: 'owned-by-user' } } }));
  await assert.rejects(ensureSharedMcpConfig(file), /already used/);
  const link = path.join(dir, 'link.json'); await symlink(file, link); await assert.rejects(ensureSharedMcpConfig(link), /symlink/);
});

test('cweb_chatgpt filters to user-built custom MCPs (asdk_app_*) by default and exposes sub-MCP instructions + structuredContent', async () => {
  assert.equal(isCustomUserMcpAppId('asdk_app_example'), true);
  assert.equal(isCustomUserMcpAppId('connector_openai_pets'), false);
  assert.equal(isCustomUserMcpAppId('connector_sample_mail'), false);

  const enriched = enrichChatgptToolResult({
    content: [{ type: 'text', text: 'Action completed.' }],
    structuredContent: { status: 'healthy', count: 42 },
    isError: null,
    _meta: null,
  });
  assert.match(enriched.content[0].text, /"status": "healthy"/);
  assert.equal(enriched.structuredContent.count, 42);

  const mockApps = [
    { id: 'asdk_app_mem', name: 'MemoryBridge MCP', enabled: true, callable: true },
    { id: 'asdk_app_dev', name: 'DemoBuild', enabled: true, callable: true },
    { id: 'connector_openai_pets', name: 'Pets', enabled: true, callable: true },
    { id: 'connector_github', name: 'GitHub', enabled: true, callable: true },
  ];
  const mockServers = [
    {
      name: 'codex_apps',
      tools: {
        'memorybridge.memory_status': {
          name: 'memorybridge.memory_status',
          description: 'Check memory health',
          inputSchema: { type: 'object', properties: {} },
          _meta: {
            connector_id: 'asdk_app_mem',
            connector_name: 'MemoryBridge MCP',
            connector_description: 'Long-term memory and RAG hub',
          },
        },
        'demobuild.exec': {
          name: 'demobuild.exec',
          description: 'Run dev command',
          inputSchema: { type: 'object', properties: { cmd: { type: 'string' } } },
          _meta: {
            connector_id: 'asdk_app_dev',
            connector_name: 'DemoBuild',
            connector_description: 'Remote dev execution bridge',
          },
        },
        'pets.adopt': {
          name: 'pets.adopt',
          description: 'Adopt a pet',
          inputSchema: { type: 'object', properties: {} },
          _meta: {
            connector_id: 'connector_openai_pets',
            connector_name: 'Pets',
          },
        },
        'github.list_prs': {
          name: 'github.list_prs',
          description: 'List PRs',
          inputSchema: { type: 'object', properties: {} },
          _meta: {
            connector_id: 'connector_github',
            connector_name: 'GitHub',
          },
        },
      },
    },
  ];

  const personalCat = extractSubMcpCatalog({ servers: mockServers, apps: mockApps, scopeMode: 'personal' });
  assert.equal(personalCat.subMcps.length, 2);
  assert.deepEqual(personalCat.subMcps.map((s) => s.name), ['DemoBuild', 'MemoryBridge MCP']);
  assert.equal(personalCat.totalTools, 2);

  const allCat = extractSubMcpCatalog({ servers: mockServers, apps: mockApps, scopeMode: 'all' });
  assert.equal(allCat.subMcps.length, 4);
  assert.equal(allCat.totalTools, 4);

  const instructions = formatSubMcpInstructions(personalCat.subMcps, personalCat.totalTools);
  assert.match(instructions, /当前共挂载 2 个子 MCP，合计 2 个工具/);
  assert.match(instructions, /MemoryBridge MCP/);
  assert.match(instructions, /DemoBuild/);

  const hub = new StandaloneChatgptMcpHub({
    getClient: async () => ({
      request: async (method) => {
        if (method === 'thread/start') return { thread: { id: 'ephemeral-1' } };
        if (method === 'app/installed') return { apps: mockApps };
        if (method === 'config/mcpServer/reload') return {};
        if (method === 'mcpServerStatus/list') return { data: mockServers, nextCursor: null };
        if (method === 'mcpServer/tool/call') {
          return {
            content: [{ type: 'text', text: 'Action completed.' }],
            structuredContent: { ok: true, subMcp: 'MemoryBridge MCP' },
          };
        }
        throw new Error(`Unexpected: ${method}`);
      },
    }),
  });

  const initRes = await hub.dispatch('initialize', { protocolVersion: '2025-03-26' });
  assert.match(initRes.instructions, /MemoryBridge MCP/);
  assert.match(initRes.instructions, /DemoBuild/);

  const toolsRes = await hub.dispatch('tools/list', {});
  assert.equal(toolsRes.tools.length, 5); // 3 meta tools + 2 direct tools
  assert.match(toolsRes.tools[0].description, /Mounted Sub-MCPs \(2 servers, 2 tools total\)/);

  const subRes = await hub.dispatch('tools/call', { name: 'list_sub_mcps', arguments: {} });
  assert.equal(subRes.structuredContent.totalSubMcps, 2);
  assert.equal(subRes.structuredContent.totalTools, 2);

  const callRes = await hub.dispatch('tools/call', {
    name: 'call_tool',
    arguments: { name: 'memorybridge.memory_status', arguments: {} },
  });
  assert.match(callRes.content[0].text, /"subMcp": "MemoryBridge MCP"/);
  await hub.close();

  const statusApps = [...mockApps, { id: GMAIL_CONNECTOR_ID, runtimeName: 'Gmail', enabled: true, callable: true }];
  const statusServers = [{
    name: 'codex_apps',
    tools: {
      ...mockServers[0].tools,
      'gmail.search_emails': {
        name: 'gmail.search_emails',
        description: 'Search Gmail',
        inputSchema: { type: 'object', properties: {} },
        _meta: { connector_id: GMAIL_CONNECTOR_ID, connector_name: 'Gmail' },
      },
    },
  }];
  const statusHub = new StandaloneChatgptMcpHub({
    getClient: async () => ({
      request: async (method) => {
        if (method === 'thread/start') return { thread: { id: 'ephemeral-status' } };
        if (method === 'app/installed') return { apps: statusApps };
        if (method === 'config/mcpServer/reload') return {};
        if (method === 'mcpServerStatus/list') return { data: statusServers, nextCursor: null };
        throw new Error(`Unexpected: ${method}`);
      },
    }),
  });
  const httpServer = http.createServer((req, res) => {
    void statusHub.handleHttpRequest(req, res, new URL(req.url, 'http://127.0.0.1'));
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  try {
    const port = httpServer.address().port;
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/mcp/chatgpt/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.name, 'cweb_chatgpt');
    assert.equal(statusJson.totalSubMcps, 3);
    assert.deepEqual(statusJson.subMcps.map((s) => s.id).sort(), ['asdk_app_dev', 'asdk_app_mem', GMAIL_CONNECTOR_ID].sort());
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    await statusHub.close();
  }
});

test('embedded CWeb all default survives simultaneous personal HTTP and SSE clients and honors revocations', async t => {
  const apps = [
    { id: 'asdk_app_dev', enabled: true, callable: true },
    { id: 'connector_extra', enabled: true, callable: true },
    { id: 'connector_off', enabled: false, callable: true },
  ];
  const tools = Object.fromEntries(apps.map(app => [app.id + '.list', { _meta: { connector_id: app.id } }]));
  let reads = 0;
  const hub = new StandaloneChatgptMcpHub({ scopeMode: 'all', syncAntigravity: false, getClient: async () => ({
    request: async method => {
      if (method === 'thread/start') return { thread: { id: 'temporary' } };
      if (method === 'app/installed') return { apps };
      if (method === 'config/mcpServer/reload') return {};
      if (method === 'mcpServerStatus/list') { reads++; return { data: [{ name: 'codex_apps', tools }] }; }
      throw new Error('Unexpected invocation: ' + method);
    },
  }) });
  const server = http.createServer((req, res) => hub.handleHttpRequest(req, res, new URL(req.url, 'http://localhost')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await hub.close(); server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const read = async tail => (await fetch(origin + '/api/mcp/chatgpt/status' + tail)).json();
  const snapshots = await Promise.all(['?scope=personal', '', '?scope=all', ''].map(read));
  assert.deepEqual(snapshots.map(s => [s.scopeMode, s.totalTools]), [['personal', 1], ['all', 2], ['all', 2], ['all', 2]]);
  assert.equal(reads, 1);
  const stream = await fetch(origin + '/api/mcp/chatgpt/sse?scope=personal');
  const reader = stream.body.getReader();
  const receive = async () => new TextDecoder().decode((await reader.read()).value).match(/data: (.+)/)[1];
  const endpoint = await receive();
  const list = { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_sub_mcps', arguments: {} },
  }) };
  assert.equal((await fetch(origin + endpoint + '&scope=all', list)).status, 202);
  const response = JSON.parse(await receive()).result.structuredContent;
  assert.deepEqual([response.scopeMode, response.totalTools], ['personal', 1]);
  await reader.cancel();
  assert.equal((await fetch(origin + '/api/mcp/chatgpt/messages?sessionId=unknown', list)).status, 404);
  assert.equal((await read('')).totalTools, 2);
  await assert.rejects(hub.dispatch('tools/call', { name: 'connector_extra.list' }, { scopeMode: 'personal' }), /未知工具/);
  apps[1].callable = false;
  await read('?scope=personal&refresh=1');
  assert.equal((await read('')).totalTools, 1);
  assert.equal(hub.scopeMode, 'all');
});

test('cweb_chatgpt preserves multi-account link_id mappings in normalized schemas, instructions, and subMcps', async (t) => {
  const accounts = [
    { link_id: 'link_gmail_a', link_name: 'alice', profile_id: '1', profile_name: 'Alice Example', profile_email: 'alice@example.com' },
    { link_id: 'link_gmail_b', link_name: 'bob', profile_id: '2', profile_name: 'Bob Example', profile_email: 'bob@example.com' },
  ];
  const rawLinkDesc = `Link ID for the account this call should use. Supply link_id using a link_id value below. Select only from the accounts below. If multiple listed accounts could satisfy a write request and the intended account is not clear from the user's request or conversation, ask which account to use before calling this tool.\n${JSON.stringify(accounts, null, 2)}`;
  const toolDef = {
    name: 'gmail.search_emails',
    description: 'Search Gmail',
    inputSchema: {
      type: 'object',
      required: ['link_id'],
      properties: {
        query: { type: 'string', description: 'X'.repeat(300) },
        link_id: { type: 'string', description: rawLinkDesc },
      },
    },
    _meta: {
      connector_id: GMAIL_CONNECTOR_ID,
      connector_name: 'Gmail',
      connector_description: 'Gmail connector',
      link_accounts: accounts,
    },
  };

  const normalized = normalizeToolDefinition(toolDef);
  assert.equal(normalized.inputSchema.properties.query.description.length, 220);
  assert.deepEqual(normalized.inputSchema.properties.link_id.enum, ['link_gmail_a', 'link_gmail_b']);
  assert.match(normalized.inputSchema.properties.link_id.description, /link_gmail_b=bob@example\.com \(bob\)/);

  const sanitizedOnly = sanitizeInputSchema(toolDef.inputSchema);
  assert.deepEqual(sanitizedOnly.properties.link_id.enum, ['link_gmail_a', 'link_gmail_b']);

  const hub = new StandaloneChatgptMcpHub({
    scopeMode: 'personal',
    syncAntigravity: false,
    getClient: async () => ({
      request: async (method) => {
        if (method === 'thread/start') return { thread: { id: 't-multi-link' } };
        if (method === 'config/mcpServer/reload') return {};
        if (method === 'app/installed') return { apps: [{ id: GMAIL_CONNECTOR_ID, name: 'Gmail', enabled: true, callable: true }] };
        if (method === 'mcpServerStatus/list') return { data: [{ name: 'codex_apps', tools: { 'gmail.search_emails': toolDef } }] };
        throw new Error(`Unexpected RPC: ${method}`);
      },
    }),
  });
  t.after(() => hub.close());

  const searchRes = await hub.dispatch('tools/call', { name: 'search_tools', arguments: { query: 'gmail' } });
  const searchedTool = searchRes.structuredContent.tools[0];
  assert.deepEqual(searchedTool.inputSchema.properties.link_id.enum, ['link_gmail_a', 'link_gmail_b']);
  assert.match(searchedTool.inputSchema.properties.link_id.description, /bob@example\.com/);
  assert.equal(searchRes.structuredContent.subMcps[0].accounts.length, 2);
});
