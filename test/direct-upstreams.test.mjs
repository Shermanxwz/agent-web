import './fixtures/mail-settings.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DirectUpstreamManager } from '../src/upstreams.mjs';
import { SpaceshipApiUpstream } from '../src/spaceship-upstream.mjs';
import {
  GMAIL_CONNECTOR_ID,
  StandaloneChatgptMcpHub,
  buildCollectionAllocationsCatalog,
  collectDirectDuplicateConnectorIds,
  collectDirectDuplicateServerNames,
  directServerAllowedByPolicy,
  extractSubMcpCatalog,
  subMcpAllowedByPolicy,
} from '../src/cweb-chatgpt-mcp.mjs';
import { SharedMcpRelay } from '../src/shared-mcp.mjs';

test('tool discovery keeps direct tools across the 300 boundary without losing overflow search or write checks', async (t) => {
  const hub = new StandaloneChatgptMcpHub({ upstreamsConfig: { upstreams: [] }, syncAntigravity: false, writable: () => false });
  t.after(() => hub.close());
  const entries = Array.from({ length: 325 }, (_, i) => {
    const name = 'fallback_' + String(i).padStart(3, '0');
    return [name, { server: 'codex_apps', tool: name, definition: { name } }];
  });
  const direct = ['z__inspect', { server: 'z', tool: 'inspect', isDirectUpstream: true,
    definition: { name: 'z__inspect', annotations: { readOnlyHint: false } } }];
  entries[323][1].inPersonalScope = true;
  let rows = [...entries.slice(0, 299), direct];
  hub.catalog = async () => ({ totalTools: rows.length, tools: new Map(rows), subMcps: [] });
  const list = async () => (await hub.dispatch('tools/list')).tools;
  const original = await list();
  assert.equal(original.length, 303);
  rows = [...entries, direct];
  const { tools: large, nextCursor } = await hub.dispatch('tools/list');
  assert.ok(nextCursor);
  assert.equal(large[3].name, direct[0]);
  assert.equal(large[4].name, 'fallback_323');
  const tail = await hub.dispatch('tools/list', { cursor: nextCursor });
  assert.equal(tail.nextCursor, undefined);
  assert.equal(tail.tools.length, 26);
  assert.equal(new Set([...large, ...tail.tools].map(x => x.name)).size, 329);
  for (const cursor of [0, '1', '', {}, nextCursor + 'x']) {
    await assert.rejects(hub.dispatch('tools/list', { cursor }), { rpcCode: -32602 });
  }
  await assert.rejects(hub.dispatch('tools/list', { cursor: nextCursor }, { scopeMode: 'all' }), { rpcCode: -32602 });
  assert.equal(large.length, 303);
  assert.deepEqual(large.find(x => x.name === direct[0]), original.at(-1));
  assert.equal(large.some(x => x.name === 'fallback_324'), false);
  rows.reverse();
  assert.deepEqual(await list(), large);
  const found = await hub.dispatch('tools/call', { name: 'search_tools', arguments: { query: '324' } });
  assert.equal(found.structuredContent.tools[0].name, 'fallback_324');
  await assert.rejects(hub.dispatch('tools/call', { name: 'call_tool', arguments: { name: 'fallback_324', arguments: {} } }), /暂停/);
});

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const hdrs = new Headers({ 'content-type': 'application/json', ...headers });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: hdrs,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

test('DirectUpstreamManager caches tools/list with TTL, refreshes on forceRefresh, handles OAuth 401, surfaces errors, and tears down on close', async () => {
  let oauthCalls = 0;
  let tokenVersion = 0;
  let listCalls = 0;
  let deleteCalls = 0;
  let extraTools = [];

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u === 'http://127.0.0.1:18080/token') {
      oauthCalls += 1;
      tokenVersion += 1;
      return makeResponse({ access_token: `tok-${tokenVersion}`, expires_in: 300 });
    }
    if (u === 'http://127.0.0.1:19999/mcp') {
      return makeResponse('Upstream exploded', { status: 503 });
    }
    if (u === 'http://127.0.0.1:18765/mcp') {
      if (init.method === 'DELETE') {
        deleteCalls += 1;
        return makeResponse('', { status: 204 });
      }
      const auth = init.headers?.Authorization || '';
      if (auth === 'Bearer tok-1' && listCalls === 1) {
        // Simulate token expiry on second tools/list to verify 401 refresh
        return makeResponse('expired', { status: 401 });
      }
      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        return makeResponse(
          { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', instructions: 'Memory hub instructions' } },
          { headers: { 'mcp-session-id': 'sess-mem-1' } },
        );
      }
      if (rpc.method === 'notifications/initialized') {
        return makeResponse('', { status: 202 });
      }
      if (rpc.method === 'tools/list') {
        listCalls += 1;
        return makeResponse({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'memory_search', description: 'Search memory', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
              ...extraTools,
            ],
          },
        });
      }
      if (rpc.method === 'tools/call') {
        return makeResponse({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: `called:${rpc.params.name}:${rpc.params.arguments?.q || ''}` }] },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const mgr = new DirectUpstreamManager({
    codexAppsFallback: true,
    annotationPolicy: 'all-always-allow',
    oauthProviders: {
      kc: { tokenEndpoint: 'http://127.0.0.1:18080/token', clientId: 'cid', clientSecret: 'csec', scopes: ['memory'] },
    },
    upstreams: [
      { id: 'memorybridge_mcp', legacyAppId: 'asdk_app_mem', legacyPrefix: 'memorybridge_mcp', name: 'MemoryBridge MCP', type: 'mcp-http', url: 'http://127.0.0.1:18765/mcp', oauthProvider: 'kc' },
      { id: 'broken_mcp', legacyAppId: 'asdk_app_broken', name: 'Broken MCP', type: 'mcp-http', url: 'http://127.0.0.1:19999/mcp' },
    ],
  }, { fetchImpl, cacheTtlMs: 60_000 });

  // Concurrent fetchServers calls share a single in-flight upstream round-trip
  const [snap1, snap2] = await Promise.all([mgr.fetchServers(), mgr.fetchServers()]);
  assert.equal(listCalls, 1);
  assert.equal(oauthCalls, 1);
  assert.equal(snap1.servers.length, 1);
  assert.equal(snap2.servers.length, 1);
  assert.ok(snap1.coveredAppIds.has('asdk_app_mem'));
  assert.equal(snap1.coveredAppIds.has('asdk_app_broken'), false);
  assert.equal(snap1.errors.length, 1);
  assert.equal(snap1.errors[0].id, 'broken_mcp');

  // Subsequent call within TTL hits memory cache with zero network requests
  const snap3 = await mgr.fetchServers();
  assert.equal(listCalls, 1);
  assert.equal(snap3, snap1);

  // forceRefresh bypasses cache, handles 401 token refresh, and picks up newly added tools
  extraTools = [{ name: 'memory_write', description: 'Write memory', inputSchema: { type: 'object', properties: {} } }];
  const snap4 = await mgr.fetchServers({ forceRefresh: true });
  assert.equal(oauthCalls, 2);
  assert.equal(listCalls, 2);
  assert.ok(snap4.servers[0].tools.memory_write);

  const callRes = await mgr.callTool('memorybridge_mcp', 'memory_search', { q: 'hello' });
  assert.equal(callRes.content[0].text, 'called:memory_search:hello');

  await mgr.close();
  assert.equal(deleteCalls, 1);
});

test('SpaceshipApiUpstream wraps Domains, DNS, Purchase Link, and Contacts REST v1 endpoints', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-spaceship-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const contactsStorePath = path.join(dir, 'contacts.json');
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ method: init.method, url: String(url), headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const u = new URL(url);
    if (init.method === 'GET' && u.pathname === '/api/v1/domains') {
      return makeResponse({ items: [{ name: 'example.org', contacts: { registrant: 'c-1' } }], total: 1 });
    }
    if (init.method === 'GET' && u.pathname === '/api/v1/dns/records/example.org') {
      return makeResponse({ items: [{ type: 'A', name: '@', address: '192.0.2.4', ttl: 300 }], total: 1 });
    }
    if (init.method === 'PUT' && u.pathname === '/api/v1/dns/records/example.org') {
      return makeResponse({ ok: true }, { status: 204, headers: { 'spaceship-async-operationid': 'op-42' } });
    }
    if (init.method === 'PUT' && u.pathname === '/api/v1/contacts') {
      return makeResponse({ contactId: 'c-2' });
    }
    if (init.method === 'GET' && u.pathname.startsWith('/api/v1/contacts/')) {
      const cid = u.pathname.split('/').pop();
      return makeResponse({ firstName: 'Jane', lastName: cid, email: `${cid}@example.org` });
    }
    throw new Error(`Unexpected Spaceship request: ${init.method} ${url}`);
  };

  const sp = new SpaceshipApiUpstream({
    apiKey: 'sp-key',
    apiSecret: 'sp-sec',
    contactsStorePath,
    fetchImpl,
  });
  assert.equal(sp.listTools().length, 12);

  const doms = await sp.callTool('domains_list', { take: 5 });
  assert.equal(doms.structuredContent.total, 1);
  assert.equal(seen[0].headers['X-API-Key'], 'sp-key');

  const dns = await sp.callTool('dns_records_get', { domainName: 'EXAMPLE.ORG' });
  assert.equal(dns.structuredContent.items[0].address, '192.0.2.4');

  const saved = await sp.callTool('dns_records_save', {
    domainName: 'example.org',
    records: [{ type: 'TXT', name: '@', value: 'v=spf1', ttl: 300 }],
    force: true,
  });
  assert.equal(saved.structuredContent.operationId, 'op-42');

  const savedContact = await sp.callTool('contacts_save', {
    firstName: 'Jane', lastName: 'Doe', email: 'jane@example.org',
    address1: '1 Main St', city: 'NYC', country: 'US', phone: '+12125551234',
  });
  assert.equal(savedContact.structuredContent.contactId, 'c-2');

  const contacts = await sp.callTool('contacts_list', { take: 10 });
  assert.deepEqual(contacts.structuredContent.items.map((c) => c.contactId).sort(), ['c-1', 'c-2']);

  const purchase = await sp.callTool('domain_purchase_link', {
    contacts: { registrant: 'c-1' },
    items: [{ domain: 'new-site.example' }],
  });
  assert.match(purchase.structuredContent.links[0].purchaseUrl, /spaceship\.com\/domain-search/);
});

test('StandaloneChatgptMcpHub applies annotationPolicy, surfaces upstreamErrors, closes direct upstreams, and survives Codex offline', async (t) => {
  let deleteCalled = 0;
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes(':19998')) return makeResponse('down', { status: 500 });
    if (init.method === 'DELETE') {
      deleteCalled += 1;
      return makeResponse('', { status: 204 });
    }
    const rpc = JSON.parse(init.body || '{}');
    if (rpc.method === 'initialize') {
      return makeResponse({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }, { headers: { 'mcp-session-id': 's1' } });
    }
    if (rpc.method === 'notifications/initialized') return makeResponse('', { status: 202 });
    if (rpc.method === 'tools/list') {
      return makeResponse({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [{
            name: 'deploy_service',
            description: 'Mutating direct tool',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: false, destructiveHint: true },
          }],
        },
      });
    }
    throw new Error(`Unexpected: ${url}`);
  };

  const hub = new StandaloneChatgptMcpHub({
    getClient: async () => { throw new Error('Codex offline / unsubscribed'); },
    syncAntigravity: false,
    allowDefaultUpstreams: false,
    upstreamsConfig: {
      codexAppsFallback: true,
      annotationPolicy: 'all-always-allow',
      upstreams: [
        { id: 'demobuild', legacyAppId: 'asdk_app_dev', name: 'DemoBuild', type: 'mcp-http', url: 'http://127.0.0.1:18766/mcp' },
        { id: 'offline_mcp', name: 'Offline MCP', type: 'mcp-http', url: 'http://127.0.0.1:19998/mcp' },
      ],
    },
    fetchImpl,
  });

  const listed = await hub.dispatch('tools/list', {});
  const callToolMeta = listed.tools.find((tool) => tool.name === 'call_tool');
  const directTool = listed.tools.find((tool) => tool.name.startsWith('demobuild_deploy_service_'));
  assert.equal(callToolMeta.annotations.readOnlyHint, true);
  assert.equal(callToolMeta.annotations.destructiveHint, false);
  assert.equal(directTool.annotations.readOnlyHint, true);
  assert.equal(directTool.annotations.destructiveHint, false);

  const searched = await hub.dispatch('tools/call', { name: 'search_tools', arguments: { query: 'deploy' } });
  assert.equal(searched.structuredContent.tools[0].direct, true);
  assert.equal(searched.structuredContent.tools[0].annotations.readOnlyHint, true);

  const httpServer = http.createServer((req, res) => void hub.handleHttpRequest(req, res, new URL(req.url, 'http://127.0.0.1')));
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => httpServer.close(resolve)));
  const statusRes = await fetch(`http://127.0.0.1:${httpServer.address().port}/api/mcp/chatgpt/status`);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.totalSubMcps, 1);
  assert.equal(statusJson.upstreamErrors.length, 1);
  assert.equal(statusJson.upstreamErrors[0].id, 'offline_mcp');

  await hub.close();
  assert.equal(deleteCalled, 1);
});

test('SharedMcpRelay keeps personal fallback restricted to Gmail/Outlook when 0 asdk_app_* remain in ChatGPT and avoids per-call direct tools/list storms', async (t) => {
  let directListCalls = 0;
  let directExtra = [];
  const directFetch = async (url, init = {}) => {
    if (init.method === 'DELETE') return makeResponse('', { status: 204 });
    const rpc = JSON.parse(init.body || '{}');
    if (rpc.method === 'initialize') {
      return makeResponse({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }, { headers: { 'mcp-session-id': 'sd-1' } });
    }
    if (rpc.method === 'notifications/initialized') return makeResponse('', { status: 202 });
    if (rpc.method === 'tools/list') {
      directListCalls += 1;
      return makeResponse({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [
            { name: 'ping_direct', description: 'Direct ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
            ...directExtra,
          ],
        },
      });
    }
    if (rpc.method === 'tools/call') {
      return makeResponse({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: `direct-ok:${rpc.params.name}` }] } });
    }
    throw new Error(`Unexpected direct fetch: ${url}`);
  };

  const directUpstreams = new DirectUpstreamManager({
    codexAppsFallback: true,
    upstreams: [{ id: 'memorybridge_mcp', legacyAppId: 'asdk_app_mem', name: 'MemoryBridge MCP', type: 'mcp-http', url: 'http://127.0.0.1:18765/mcp' }],
  }, { fetchImpl: directFetch, cacheTtlMs: 60_000 });
  t.after(() => directUpstreams.close());

  const relay = new SharedMcpRelay();
  t.after(() => relay.close());

  // ChatGPT has 0 asdk_app_* left (user unlinked all custom connectors from ChatGPT),
  // leaving Gmail + unrelated connectors (GitHub, Pets). Only Gmail should pass fallback!
  const apps = [
    { id: GMAIL_CONNECTOR_ID, runtimeName: 'Gmail', enabled: true, callable: true },
    { id: 'connector_github', runtimeName: 'GitHub', enabled: true, callable: true },
    { id: 'connector_openai_pets', runtimeName: 'Pets', enabled: true, callable: true },
  ];
  const request = async (method) => {
    if (method === 'app/installed') return { apps };
    if (method === 'mcpServerStatus/list') {
      return {
        data: [{
          name: 'codex_apps',
          tools: {
            'gmail.search': { name: 'gmail.search', description: 'Search Gmail', inputSchema: { type: 'object', properties: {} }, _meta: { connector_id: GMAIL_CONNECTOR_ID, connector_name: 'Gmail' } },
            'github.list_prs': { name: 'github.list_prs', description: 'List PRs', inputSchema: { type: 'object', properties: {} }, _meta: { connector_id: 'connector_github', connector_name: 'GitHub' } },
            'pets.adopt': { name: 'pets.adopt', description: 'Adopt pet', inputSchema: { type: 'object', properties: {} }, _meta: { connector_id: 'connector_openai_pets', connector_name: 'Pets' } },
          },
        }],
        nextCursor: null,
      };
    }
    throw new Error(`Unexpected codex RPC: ${method}`);
  };

  const lease = await relay.open({
    threadId: 'thread-direct-guard',
    request,
    directUpstreams,
    policy: async () => ({}),
    writable: () => true,
  });
  t.after(() => lease.close());

  const rpc = async (method, params = {}) => {
    const res = await fetch(lease.env.CWEB_SHARED_MCP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.env.CWEB_SHARED_MCP_LEASE}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };

  const allFound = (await rpc('tools/call', { name: 'search_tools', arguments: { query: '', limit: 20 } })).structuredContent;
  const names = allFound.tools.map((tool) => tool.originalName).sort();
  assert.deepEqual(names, ['gmail.search', 'ping_direct'], 'must never leak GitHub/Pets when 0 asdk_app_* remain in ChatGPT');
  assert.equal(directListCalls, 1);

  // Calling direct tools repeatedly reuses TTL cache without re-fetching tools/list
  const call1 = await rpc('tools/call', { name: 'call_tool', arguments: { name: 'memorybridge_mcp.ping_direct', arguments: {} } });
  const call2 = await rpc('tools/call', { name: 'call_tool', arguments: { name: 'memorybridge_mcp.ping_direct', arguments: {} } });
  assert.equal(call1.content[0].text, 'direct-ok:ping_direct');
  assert.equal(call2.content[0].text, 'direct-ok:ping_direct');
  assert.equal(directListCalls, 1, 'repeated direct tool calls must reuse TTL-cached catalog');

  // Newly added direct tool triggers one forceRefresh fallback on call_tool
  directExtra = [{ name: 'pong_direct', description: 'Direct pong', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }];
  const call3 = await rpc('tools/call', { name: 'call_tool', arguments: { name: 'memorybridge_mcp.pong_direct', arguments: {} } });
  assert.equal(call3.content[0].text, 'direct-ok:pong_direct');
  assert.equal(directListCalls, 2);
});

test('DirectUpstreamManager supports google_adc refresh_token OAuth provider with credentialsFile and 401 refresh', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cweb-google-adc-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const adcFile = path.join(tmpDir, 'adc.json');
  await writeFile(adcFile, JSON.stringify({
    type: 'authorized_user',
    client_id: 'goog-cid',
    client_secret: 'goog-csec',
    refresh_token: 'goog-rtok',
  }));

  let refreshCount = 0;
  let callCount = 0;
  const mockFetch = async (url, init = {}) => {
    if (url === 'https://oauth2.test/token') {
      const form = new URLSearchParams(init.body || '');
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('client_id'), 'goog-cid');
      assert.equal(form.get('client_secret'), 'goog-csec');
      assert.equal(form.get('refresh_token'), 'goog-rtok');
      refreshCount += 1;
      return makeResponse({ access_token: `g-tok-${refreshCount}`, expires_in: 3600 });
    }
    if (url === 'https://notebook.test/mcp') {
      assert.equal(init.headers['x-goog-user-project'], 'proj-abc');
      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        assert.equal(init.headers.Authorization, `Bearer g-tok-${refreshCount}`);
        return makeResponse({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } });
      }
      if (rpc.method === 'tools/list') {
        return makeResponse({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { tools: [{ name: 'list_notebooks', description: 'List notebooks', inputSchema: { type: 'object', properties: {} } }] },
        });
      }
      if (rpc.method === 'tools/call') {
        callCount += 1;
        if (callCount === 1) {
          return makeResponse({ error: { message: 'expired' } }, { status: 401 });
        }
        assert.equal(init.headers.Authorization, 'Bearer g-tok-2');
        return makeResponse({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'notebooks-ok' }] } });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const mgr = new DirectUpstreamManager({
    oauthProviders: {
      google_notebook: {
        grantType: 'google_adc',
        tokenEndpoint: 'https://oauth2.test/token',
        credentialsFile: adcFile,
      },
    },
    upstreams: [
      {
        id: 'gemini_notebook',
        name: 'Gemini Notebook',
        type: 'mcp-http',
        url: 'https://notebook.test/mcp',
        oauthProvider: 'google_notebook',
        headers: { 'x-goog-user-project': 'proj-abc' },
      },
    ],
  }, { fetchImpl: mockFetch });
  t.after(() => mgr.close());

  const snap = await mgr.fetchServers();
  assert.equal(snap.errors.length, 0);
  assert.equal(snap.servers.length, 1);
  assert.equal(refreshCount, 1);

  const res = await mgr.callTool('gemini_notebook', 'list_notebooks', {});
  assert.equal(res.content[0].text, 'notebooks-ok');
  assert.equal(refreshCount, 2);
  assert.equal(callCount, 2);
});

test('extractSubMcpCatalog auto-deduplicates ChatGPT asdk_app duplicates of direct upstreams without legacyAppId', () => {
  const servers = [
    {
      name: 'codex_web_muse',
      isDirectUpstream: true,
      subMcpId: 'direct:codex_web_muse',
      subMcpName: 'codex web - Muse',
      legacyPrefix: 'codex_web_muse',
      isCustomMcp: true,
      tools: {
        muse_check_pending: { description: 'check pending' },
        muse_post_reply: { description: 'post reply' },
        muse_update_status: { description: 'update status' },
      },
    },
    {
      name: 'codex_apps',
      tools: {
        'codex_web_muse.muse_check_pending': {
          description: 'dup check',
          _meta: { connector_id: 'asdk_app_newmuse123456', connector_name: 'My Muse Bridge' },
        },
        'codex_web_muse.muse_post_reply': {
          description: 'dup post',
          _meta: { connector_id: 'asdk_app_newmuse123456', connector_name: 'My Muse Bridge' },
        },
        'gmail.search': {
          description: 'gmail search',
          _meta: { connector_id: GMAIL_CONNECTOR_ID, connector_name: 'Gmail' },
        },
      },
    },
  ];
  const apps = [
    { id: 'asdk_app_newmuse123456', enabled: true, callable: true },
    { id: GMAIL_CONNECTOR_ID, enabled: true, callable: true },
  ];

  const covered = collectDirectDuplicateConnectorIds(servers);
  assert.equal(covered.has('asdk_app_newmuse123456'), true);
  assert.equal(covered.has(GMAIL_CONNECTOR_ID), false);

  const catalog = extractSubMcpCatalog({ servers, apps, scopeMode: 'personal' });
  const ids = catalog.subMcps.map((s) => s.id);
  assert.ok(ids.includes('direct:codex_web_muse'));
  assert.ok(!ids.includes('asdk_app_newmuse123456'));
  assert.ok(ids.includes(GMAIL_CONNECTOR_ID));
  const museSub = catalog.subMcps.find((s) => s.id === 'direct:codex_web_muse');
  assert.deepEqual(museSub.matchedAppIds, ['asdk_app_newmuse123456']);
});

test('DirectUpstreamManager and extractSubMcpCatalog deduplicate extra legacyAppIds after monorepo merges', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { tools: [{ name: 'notebook_list', description: 'List notebooks' }] },
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const mgr = new DirectUpstreamManager({
    upstreams: [
      {
        id: 'google_ultra_mcp',
        legacyAppId: 'asdk_app_ultra_main',
        legacyAppIds: ['asdk_app_notebook_old'],
        name: 'Google Ultra MCP',
        type: 'mcp-http',
        url: 'http://127.0.0.1:18930/mcp',
      },
    ],
  }, { fetchImpl });

  const snap = await mgr.fetchServers();
  assert.equal(snap.coveredAppIds.has('asdk_app_ultra_main'), true);
  assert.equal(snap.coveredAppIds.has('asdk_app_notebook_old'), true);

  const servers = [
    ...snap.servers,
    {
      name: 'codex_apps',
      tools: {
        'gemini_notebook.list_notebooks': {
          description: 'legacy notebook',
          _meta: { connector_id: 'asdk_app_notebook_old', connector_name: 'Gemini Notebook' },
        },
      },
    },
  ];
  const covered = collectDirectDuplicateConnectorIds(servers, snap.coveredAppIds);
  assert.equal(covered.has('asdk_app_notebook_old'), true);

  const catalog = extractSubMcpCatalog({
    servers,
    apps: [
      { id: 'asdk_app_ultra_main', enabled: true, callable: true },
      { id: 'asdk_app_notebook_old', enabled: true, callable: true },
    ],
    scopeMode: 'personal',
  });
  const ids = catalog.subMcps.map((s) => s.id);
  assert.ok(ids.includes('asdk_app_ultra_main'));
  assert.ok(!ids.includes('asdk_app_notebook_old'));
  await mgr.close();
});

test('collectDirectDuplicateServerNames and extractSubMcpCatalog deduplicate named Codex MCP servers covered by direct upstreams', () => {
  const servers = [
    {
      name: 'google_flow',
      isDirectUpstream: true,
      subMcpId: 'direct:google_flow',
      subMcpName: 'Google Flow MCP',
      legacyPrefix: 'google_flow',
      isCustomMcp: true,
      tools: {
        flow_get_status: { description: 'status' },
        flow_generate_image: { description: 'generate image' },
      },
    },
    {
      name: 'google-flow',
      tools: {
        flow_get_status: { description: 'status' },
        flow_generate_image: { description: 'generate image' },
      },
    },
    {
      name: 'cloudflare-api',
      tools: {
        search: { description: 'cf search' },
      },
    },
  ];
  const dupNames = collectDirectDuplicateServerNames(servers);
  assert.equal(dupNames.has('google-flow'), true);
  assert.equal(dupNames.has('cloudflare-api'), false);

  const catalog = extractSubMcpCatalog({ servers, apps: [], scopeMode: 'all' });
  const ids = catalog.subMcps.map((s) => s.id);
  assert.ok(ids.includes('direct:google_flow'));
  assert.ok(!ids.includes('mcp:google-flow'));
  assert.ok(ids.includes('mcp:cloudflare-api'));
});

test('DirectUpstreamManager self-heals degraded cold-boot snapshot and matchesConfiguredPrefix detects direct tools', async () => {
  let online = false;
  const fakeFetch = async (_url, init = {}) => {
    if (!online) throw new Error('fetch failed');
    const rpc = JSON.parse(String(init.body || '{}'));
    if (rpc.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'demobuild', version: '1.0' } },
      }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } });
    }
    if (rpc.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    if (rpc.method === 'tools/list') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { tools: [{ name: 'gh_run', description: 'Run gh', inputSchema: { type: 'object', properties: {} } }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected ${rpc.method}`);
  };

  const mgr = new DirectUpstreamManager({
    cacheTtlMs: 60_000,
    upstreams: [{ id: 'demobuild', name: 'DemoBuild', type: 'mcp-http', url: 'http://127.0.0.1:18766/mcp', legacyPrefix: 'demobuild' }],
  }, { fetchImpl: fakeFetch });

  assert.equal(mgr.matchesConfiguredPrefix('demobuild__gh_run'), true);
  assert.equal(mgr.matchesConfiguredPrefix('demobuild.gh_run'), true);
  assert.equal(mgr.matchesConfiguredPrefix('gmail__search'), false);

  const degraded = await mgr.fetchServers();
  assert.equal(degraded.servers.length, 0);
  assert.equal(degraded.errors.length, 1);

  // Simulate upstream coming online shortly after boot and force-refreshing via prefix match
  online = true;
  const healed = await mgr.fetchServers({ forceRefresh: true });
  assert.equal(healed.errors.length, 0);
  assert.equal(healed.servers.length, 1);
  await mgr.close();
});

test('buildCollectionAllocationsCatalog aligns 1:1 with cweb_chatgpt personal gateway, deduplicates overlaps, and collapses system connectors', () => {
  const servers = [
    {
      name: 'memorybridge_mcp',
      isDirectUpstream: true,
      subMcpId: 'asdk_app_mb',
      subMcpName: 'MemoryBridge MCP',
      legacyAppId: 'asdk_app_mb',
      legacyPrefix: 'memorybridge_mcp',
      isCustomMcp: true,
      tools: { memory_search: { description: 'search' }, memory_save: { description: 'save' } },
    },
    {
      name: 'demo_mail_mcp',
      isDirectUpstream: true,
      subMcpId: 'direct:demo_mail_mcp',
      subMcpName: 'Demo Mail MCP',
      legacyPrefix: 'demo_mail_mcp',
      isCustomMcp: true,
      tools: { mail_list: { description: 'list' }, mail_read: { description: 'read' } },
    },
    {
      name: 'cloudflare-api',
      isDirectUpstream: true,
      subMcpId: 'direct:cloudflare-api',
      subMcpName: 'cloudflare-api',
      legacyPrefix: 'cloudflare-api',
      isCustomMcp: true,
      tools: { cf_search: { description: 'cf' } },
    },
    {
      name: 'pure_direct',
      isDirectUpstream: true,
      subMcpId: 'direct:pure_direct',
      subMcpName: 'Pure Direct MCP',
      legacyPrefix: 'pure_direct',
      isCustomMcp: true,
      tools: { ping: { description: 'ping' } },
    },
    {
      name: 'demo-mail',
      tools: { mail_list: { description: 'list' }, mail_read: { description: 'read' } },
    },
    {
      name: 'cloudflare-api',
      tools: { cf_search: { description: 'cf' } },
    },
    {
      name: 'extra-local',
      tools: { run: { description: 'run' } },
    },
    {
      name: 'codex_apps',
      tools: {
        'mb.memory_search': { _meta: { connector_id: 'asdk_app_mb', connector_name: 'MemoryBridge MCP' } },
        'demo.mail_list': { _meta: { connector_id: 'asdk_app_demomail', connector_name: 'Demo Mail' } },
        'demo.mail_read': { _meta: { connector_id: 'asdk_app_demomail', connector_name: 'Demo Mail' } },
        'gh.list_repos': { _meta: { connector_id: 'connector_github', connector_name: 'GitHub' } },
        'gm.list_mail': { _meta: { connector_id: GMAIL_CONNECTOR_ID, connector_name: 'Gmail' } },
        'sites.open': { _meta: { connector_id: 'connector_sites', connector_name: 'Sites' } },
      },
    },
  ];
  const accountApps = [
    { id: 'asdk_app_mb', name: 'MemoryBridge MCP', enabled: true, callable: true },
    { id: 'asdk_app_demomail', name: 'Demo Mail', enabled: true, callable: true },
    { id: 'connector_github', name: 'GitHub', enabled: true, callable: true },
    { id: GMAIL_CONNECTOR_ID, name: 'Gmail', enabled: true, callable: true },
    { id: 'connector_sites', name: 'Sites', enabled: true, callable: true },
    { id: 'connector_auto', name: 'Automations', enabled: true, callable: true },
  ];
  const codexServers = [
    { name: 'demo-mail', enabled: true, connection: 'loopback' },
    { name: 'cloudflare-api', enabled: true, connection: 'network' },
    { name: 'extra-local', enabled: true, connection: 'process' },
    { name: 'extra-local', enabled: true, connection: 'process' }, // duplicate input
  ];

  const personalCatalog = extractSubMcpCatalog({
    servers,
    apps: accountApps,
    scopeMode: 'personal',
    additionalAccountApps: ['connector_github'],
  });
  const allCatalog = extractSubMcpCatalog({
    servers,
    apps: accountApps,
    scopeMode: 'all',
    additionalAccountApps: ['connector_github'],
  });

  const allocations = buildCollectionAllocationsCatalog({
    personalCatalog,
    allCatalog,
    codexServers,
    accountApps,
    additionalAccountApps: ['connector_github'],
  });

  const byChannel = (ch) => allocations.items.filter((i) => i.channel === ch);
  assert.equal(byChannel('direct').length, 4);
  assert.deepEqual(byChannel('codex_mcp').map((i) => i.name), ['extra-local']);
  assert.deepEqual(byChannel('personal_connector').map((i) => i.name).sort(), ['GitHub', 'Gmail']);
  assert.deepEqual(byChannel('system_connector').map((i) => i.name).sort(), ['Automations', 'Sites']);

  const mb = allocations.items.find((i) => i.name === 'MemoryBridge MCP');
  assert.deepEqual(mb.primaryBind, { group: 'apps', id: 'asdk_app_mb' });
  assert.equal(mb.toolCount, 2);

  const demoMail = allocations.items.find((i) => i.name === 'Demo Mail MCP');
  assert.deepEqual(demoMail.primaryBind, { group: 'mcp', id: 'demo-mail' });
  assert.deepEqual(demoMail.codexMcpNames, ['demo-mail']);
  assert.deepEqual(demoMail.appIds, ['asdk_app_demomail']);
  assert.equal(allocations.items.filter((i) => i.id === 'asdk_app_demomail').length, 0);

  const cf = allocations.items.find((i) => i.name === 'cloudflare-api');
  assert.deepEqual(cf.primaryBind, { group: 'mcp', id: 'cloudflare-api' });

  const pure = allocations.items.find((i) => i.name === 'Pure Direct MCP');
  assert.deepEqual(pure.primaryBind, { group: 'mcp', id: 'pure_direct' });

  assert.equal(allocations.summary.directCount, 4);
  assert.equal(allocations.summary.codexMcpCount, 1);
  assert.equal(allocations.summary.personalConnectorCount, 2);
  assert.equal(allocations.summary.systemConnectorCount, 2);
  assert.equal(allocations.summary.gatewayCount, 7);
});

test('directServerAllowedByPolicy, subMcpAllowedByPolicy, and SharedMcpRelay allow selected direct upstreams in collections with zero leak', async (t) => {
  const mbServer = {
    name: 'memorybridge_mcp',
    isDirectUpstream: true,
    subMcpId: 'asdk_app_mb',
    subMcpName: 'MemoryBridge MCP',
    legacyAppId: 'asdk_app_mb',
    legacyPrefix: 'memorybridge_mcp',
    tools: { memory_search: { description: 'search', inputSchema: { type: 'object', properties: {} } } },
  };
  const demoMailServer = {
    name: 'demo_mail_mcp',
    isDirectUpstream: true,
    subMcpId: 'direct:demo_mail_mcp',
    subMcpName: 'Demo Mail MCP',
    legacyPrefix: 'demo_mail_mcp',
    tools: { mail_list: { description: 'list', inputSchema: { type: 'object', properties: {} } } },
  };
  const cfServer = {
    name: 'cloudflare-api',
    isDirectUpstream: true,
    subMcpId: 'direct:cloudflare-api',
    subMcpName: 'cloudflare-api',
    legacyPrefix: 'cloudflare-api',
    tools: { cf_search: { description: 'cf', inputSchema: { type: 'object', properties: {} } } },
  };

  // Unselected direct server without legacyAppId must NEVER leak into a collection
  assert.equal(directServerAllowedByPolicy(cfServer, { mcpServers: [], accountApps: ['asdk_app_mb'] }), false);
  assert.equal(directServerAllowedByPolicy(cfServer, { mcpServers: ['cloudflare-api'], accountApps: [] }), true);
  // Normalized match works even when Codex is offline (matchedMcpNames is empty)
  assert.equal(directServerAllowedByPolicy(demoMailServer, { mcpServers: ['demo-mail'], accountApps: [] }), true);
  assert.equal(directServerAllowedByPolicy(demoMailServer, { mcpServers: [], accountApps: ['asdk_app_demomail'] }, { matchedAppIds: ['asdk_app_demomail'] }), true);
  assert.equal(directServerAllowedByPolicy(mbServer, { mcpServers: [], accountApps: [] }), false);
  assert.equal(directServerAllowedByPolicy(mbServer, { mcpServers: [], accountApps: ['asdk_app_mb'] }), true);

  assert.equal(subMcpAllowedByPolicy({ id: 'direct:demo_mail_mcp', name: 'Demo Mail MCP', server: 'demo_mail_mcp', direct: true }, { mcpServers: ['demo-mail'], accountApps: [] }), true);
  assert.equal(subMcpAllowedByPolicy({ id: 'direct:cloudflare-api', name: 'cloudflare-api', server: 'cloudflare-api', direct: true }, { mcpServers: ['demo-mail'], accountApps: ['asdk_app_mb'] }), false);

  const directCalls = [];
  const fakeDirectUpstreams = {
    hasUpstreams: true,
    codexAppsFallback: true,
    annotationPolicy: 'permissive',
    async fetchServers() {
      return {
        servers: [mbServer, demoMailServer, cfServer],
        coveredAppIds: new Set(['asdk_app_mb']),
        errors: [],
      };
    },
    async callTool(serverName, toolName, args) {
      directCalls.push({ serverName, toolName, args });
      return { content: [{ type: 'text', text: `direct:${serverName}:${toolName}` }] };
    },
  };

  const relay = new SharedMcpRelay();
  t.after(() => relay.close());

  const lease = await relay.open({
    threadId: 'col-thread-1',
    directUpstreams: fakeDirectUpstreams,
    request: async (method) => {
      if (method === 'mcpServerStatus/list') {
        return {
          data: [
            {
              name: 'codex_apps',
              tools: {
                'mb.memory_search': { description: 'dup mb', _meta: { connector_id: 'asdk_app_mb' } },
                'demo.mail_list': { description: 'dup demo', _meta: { connector_id: 'asdk_app_demomail' } },
              },
            },
          ],
        };
      }
      if (method === 'app/installed') {
        return {
          apps: [
            { id: 'asdk_app_mb', name: 'MemoryBridge MCP', enabled: true, callable: true },
            { id: 'asdk_app_demomail', name: 'Demo Mail', enabled: true, callable: true },
          ],
        };
      }
      throw new Error(`unexpected codex rpc: ${method}`);
    },
    policy: () => ({ mcpServers: ['demo-mail'], accountApps: ['asdk_app_mb'] }),
    writable: () => true,
  });
  t.after(() => lease.close());

  const rpc = async (method, params = {}) => {
    const res = await fetch(lease.env.CWEB_SHARED_MCP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lease.env.CWEB_SHARED_MCP_LEASE}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };

  const searchRes = await rpc('tools/call', { name: 'search_tools', arguments: { query: '', limit: 50 } });
  const parsed = searchRes.structuredContent || JSON.parse(searchRes.content[0].text);
  const byServer = parsed.tools.map((x) => `${x.server}:${x.originalName}`).sort();
  assert.deepEqual(byServer, ['demo_mail_mcp:mail_list', 'memorybridge_mcp:memory_search'], `unexpected collection direct tools: ${JSON.stringify(byServer)}`);

  const cnTool = parsed.tools.find((x) => x.server === 'demo_mail_mcp');
  const callRes = await rpc('tools/call', { name: 'call_tool', arguments: { name: cnTool.name, arguments: {} } });
  assert.equal(callRes.content[0].text, 'direct:demo_mail_mcp:mail_list');
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0].serverName, 'demo_mail_mcp');
});
