import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { RemoteCollections } from '../src/collection-remote.mjs';
import { CollectionStore } from '../src/collection-store.mjs';

async function listen(server) { await new Promise(r => server.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${server.address().port}`; }
function temporary(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-remote-test-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
async function backend(t) {
  const seen = [], token = 'remote-private-token-'.repeat(3);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let bytes = Buffer.alloc(0); for await (const chunk of req) bytes = Buffer.concat([bytes, chunk]);
    seen.push({ path: req.url, headers: req.headers, bytes });
    const json = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    if (url.pathname === '/api/login') {
      assert.equal(JSON.parse(bytes).token, token);
      res.setHeader('set-cookie', 'cweb_session=private-backend-session; HttpOnly'); json({ ok: true }); return;
    }
    assert.equal(req.headers.cookie, 'cweb_session=private-backend-session');
    if (url.pathname === '/api/control') { json({ control: JSON.parse(bytes) }); return; }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: connected\ndata: {"remote":true}\n\n');
      const timer = setInterval(() => res.write('event: heartbeat\ndata: {}\n\n'), 10);
      res.once('close', () => clearInterval(timer)); return;
    }
    if (url.pathname === '/api/collections') {
      if (req.method === 'POST') { assert.equal(JSON.parse(bytes).location, 'local'); res.statusCode = 201; json({ collection: { id: 'c-created-remote', path: '/native/c-created-remote', location: 'local' } }); return; }
      json({ root: '/native', collections: [{ id: 'c-test', path: '/native/c-test' }] }); return;
    }
    if (url.pathname === '/api/methods') { json({ requests: [{ method: 'future/native/read' }] }); return; }
    if (url.pathname === '/api/rpc' && bytes.length && JSON.parse(bytes).params?.input?.[0]?.text === 'lost-response') await new Promise(resolve => setTimeout(resolve, 100));
    res.setHeader('set-cookie', 'never-expose-this=secret');
    json({ result: { remote: true, method: req.method, bytes: bytes.length, params: bytes.length && req.headers['content-type'] === 'application/json' ? JSON.parse(bytes) : null } });
  });
  const url = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url, seen, token, server };
}
function tokenFile(directory, token) { const file = path.join(directory, 'remote-token'); fs.writeFileSync(file, token, { mode: 0o600 }); return file; }

test('expired relay authentication refreshes a read once without reporting a healthy host offline', async t => {
  const directory = temporary(t); let logins = 0, reads = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume fixture request */ }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/login') { logins++; res.setHeader('set-cookie', 'cweb_session=fresh-session; HttpOnly'); res.end('{"ok":true}'); return; }
    reads++; if (req.headers.cookie !== 'cweb_session=fresh-session') { res.statusCode = 401; res.end('{"error":"AUTH_REQUIRED"}'); return; }
    res.end('{"root":"/srv/development","collections":[]}');
  });
  const url = await listen(server); t.after(() => { server.closeAllConnections(); server.close(); });
  const relay = new RemoteCollections({ url, tokenFile: tokenFile(directory, 'private-test-token-'.repeat(3)), origin: url });
  await relay.init(); t.after(() => relay.close()); relay.cookie = 'cweb_session=old1';
  assert.equal((await relay.requestBackend('/api/collections')).root, '/srv/development');
  assert.equal(logins, 1); assert.equal(reads, 2);
  relay.cookie = 'cweb_session=old2';
  await assert.rejects(relay.requestBackend('/api/control', { method: 'POST', body: {} }), error => error.code === 'AUTH_REQUIRED' && error.status === 503);
  assert.equal(reads, 3, 'a write is never replayed'); assert.equal(logins, 1);
});

test('remote backend requires a private token and encrypted or loopback transport', async t => {
  const dir = temporary(t), file = tokenFile(dir, 'x'.repeat(48));
  assert.throws(() => new RemoteCollections({ url: 'http://public.example', tokenFile: file }), /HTTPS|loopback/);
  assert.throws(() => new RemoteCollections({ url: 'http://127.0.0.1/a', tokenFile: file }), /origin/);
  assert.throws(() => new RemoteCollections({ url: 'https://user@example.test', tokenFile: file }), /credentials/);
  fs.chmodSync(file, 0o644);
  const client = new RemoteCollections({ url: 'http://127.0.0.1:1', tokenFile: file });
  await assert.rejects(client.init(), /private regular file/);
});

test('inventory uses fresh sockets and is not queued behind an occupied streaming pool', async t => {
  const dir = temporary(t), remote = await backend(t);
  const relay = new RemoteCollections({ url: remote.url, tokenFile: tokenFile(dir, remote.token) });
  await relay.init(); t.after(() => relay.close()); await relay.ensureSession();
  const sockets = [];
  remote.server.on('request', req => sockets.push(req.socket.remotePort));
  relay.agent.maxSockets = 1;
  const request = http.get(remote.url + '/api/events?collection=c-test', { agent: relay.agent, headers: { cookie: relay.cookie } });
  t.after(() => request.destroy()); await once(request, 'response');
  for (let i = 0; i < 3; i++) await relay.requestBackend('/api/collections', { timeoutMs: 1_000 });
  assert.equal(sockets.length, 4); assert.equal(new Set(sockets).size, 4);
  assert.equal(relay.agent.totalSocketCount, 1, 'the streaming socket remains occupied throughout inventory reads');
});

test('only read transport failures retry once; response-body stalls obey the total deadline', async t => {
  const dir = temporary(t); let reads = 0, writes = 0, mode = 'reset';
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume fixture request */ }
    if (req.url === '/api/login') { res.setHeader('set-cookie', 'cweb_session=fixture; HttpOnly'); res.end('{}'); return; }
    if (req.method === 'POST') { writes++; req.socket.destroy(); return; }
    reads++;
    if (mode === 'reset' && reads === 1) { req.socket.destroy(); return; }
    if (mode === 'stall') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); return; }
    res.end('{"collections":[]}');
  });
  const url = await listen(server); t.after(() => { server.closeAllConnections(); server.close(); });
  const relay = new RemoteCollections({ url, tokenFile: tokenFile(dir, 'private-token-'.repeat(4)) });
  await relay.init(); t.after(() => relay.close());
  assert.deepEqual(await relay.requestBackend('/api/collections'), { collections: [] }); assert.equal(reads, 2);
  await assert.rejects(relay.requestBackend('/api/control', { method: 'POST', body: {} }), { code: 'COLLECTION_REMOTE_UNAVAILABLE' }); assert.equal(writes, 1);
  mode = 'stall'; const start = performance.now();
  await assert.rejects(relay.requestBackend('/api/collections', { timeoutMs: 80 }), { code: 'COLLECTION_REMOTE_UNAVAILABLE' });
  assert.ok(performance.now() - start < 1_000); assert.equal(reads, 3, 'a spent deadline is not restarted by a retry');
});

test('remote turn IDs coalesce concurrent and lost-response retries without restarting the isolated gateway', async t => {
  const dir = temporary(t), remote = await backend(t);
  const relay = new RemoteCollections({ url: remote.url, tokenFile: tokenFile(dir, remote.token), origin: 'https://web.test' });
  await relay.init(); t.after(() => relay.close());
  const url = new URL('/api/rpc?collection=c-test', 'http://local');
  const envelope = { method: 'turn/start', clientRequestId: 'fixed-id', params: { threadId: 'same-thread', input: [{ type: 'text', text: 'once' }] } };
  const [one, two] = await Promise.all([relay.submit(url, envelope), relay.submit(url, envelope)]);
  assert.deepEqual(one, two); assert.deepEqual(await relay.submit(url, envelope), one);
  assert.equal(remote.seen.filter(item => item.path === '/api/rpc?collection=c-test').length, 1);
  await assert.rejects(relay.submit(url, { ...envelope, params: { ...envelope.params, input: [{ type: 'text', text: 'different' }] } }), error => error.status === 409);
  await relay.submit(new URL('/api/rpc?collection=c-other', 'http://local'), envelope);
  await relay.submit(url, { ...envelope, method: 'turn/steer', params: { ...envelope.params, expectedTurnId: 'active-turn' } });
  assert.equal(remote.seen.filter(item => item.path.startsWith('/api/rpc?')).length, 3, 'collection and start/steer are separate scopes');
});

for (const method of ['thread/fork', 'thread/revert', 'review/start']) test(`remote ${method} deduplicates and rejects conflicting action targets`, async t => {
  const directory = temporary(t), remote = await backend(t);
  const relay = new RemoteCollections({ url: remote.url, tokenFile: tokenFile(directory, remote.token), origin: 'https://web.test' });
  await relay.init(); t.after(() => relay.close());
  const url = new URL('/api/rpc?collection=c-test', 'http://local');
  const envelope = { method, clientRequestId: 'action-id', params: { threadId: 'thread', beforeTurnId: 'boundary-one', target: { type: 'uncommittedChanges' } } };
  await Promise.all([relay.submit(url, envelope), relay.submit(url, envelope)]);
  assert.equal(remote.seen.filter(item => item.path.startsWith('/api/rpc')).length, 1);
  await assert.rejects(relay.submit(url, { ...envelope, params: { ...envelope.params, beforeTurnId: 'boundary-two' } }), error => error.status === 409);
});

test('remote turn uncertainty stays reserved, whereas a definite rejection permits correction', async t => {
  const dir = temporary(t); let calls = 0, mode = 'uncertain';
  const relay = new RemoteCollections({ url: 'http://127.0.0.1:1', tokenFile: tokenFile(dir, 'private-token-'.repeat(4)) });
  await relay.init(); t.after(() => relay.close()); relay.syncControl = async () => {};
  relay.requestBackend = async () => { calls++; if (mode === 'uncertain') throw Object.assign(Error('lost response'), { code: 'COLLECTION_REMOTE_UNAVAILABLE' }); if (mode === 'reject') throw Object.assign(Error('bad input'), { code: 'INVALID_PARAMS', status: 400 }); return { result: { turn: { id: 'accepted' } } }; };
  const url = new URL('/api/rpc?collection=c-test', 'http://local'), envelope = { method: 'turn/start', clientRequestId: 'fixed', params: { threadId: 'thread', input: [] } };
  await assert.rejects(relay.submit(url, envelope)); await assert.rejects(relay.submit(url, envelope)); assert.equal(calls, 1);
  mode = 'reject'; const rejected = { ...envelope, clientRequestId: 'new-id' }; await assert.rejects(relay.submit(url, rejected));
  mode = 'ok'; assert.equal((await relay.submit(url, rejected)).result.turn.id, 'accepted'); assert.equal(calls, 3); assert.equal(relay.submitting, 0);
});

test('collection relay streams attachments and SSE, strips credentials, and never leaks backend cookies', async t => {
  const dir = temporary(t), remote = await backend(t);
  const control = { webWriteEnabled: true, autonomousMode: false };
  const relay = new RemoteCollections({ url: remote.url, tokenFile: tokenFile(dir, remote.token), origin: 'https://web.test', control: () => control });
  await relay.init(); t.after(() => relay.close());
  assert.equal(relay.agent.options.keepAlive, false, 'HTTP socket reuse must not inherit the remote keep-alive race through an SSH tunnel');
  assert.equal(relay.controlAgent.options.keepAlive, false);
  assert.notEqual(relay.controlAgent, relay.agent, 'inventory/auth traffic has its own fresh-socket pool');
  const gateway = http.createServer((req, res) => { void relay.forward(req, res, new URL(req.url, 'http://local')).catch(e => { res.writeHead(e.status || 500); res.end(e.code); }); });
  const base = await listen(gateway); t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const bytes = Buffer.alloc(600_000, 42);
  const response = await fetch(base + '/api/attachments?collection=c-test', { method: 'POST', headers: { cookie: 'local-browser-secret', authorization: 'Bearer never-forward', 'content-type': 'application/octet-stream', 'x-cweb-workspace': '/native/c-test/projects', origin: 'https://web.test' }, body: bytes });
  assert.equal(response.status, 200); assert.equal((await response.json()).result.bytes, bytes.length);
  assert.equal(response.headers.has('set-cookie'), false);
  const uploaded = remote.seen.find(x => x.path.startsWith('/api/attachments'));
  assert.deepEqual(uploaded.bytes, bytes); assert.equal(uploaded.headers.authorization, undefined);
  assert.equal(uploaded.headers['x-cweb-workspace'], '/native/c-test/projects');
  assert.equal(remote.seen.filter(x => x.path === '/api/login').length, 1);
  control.webWriteEnabled = false; await relay.syncControl();
  assert.equal(JSON.parse(remote.seen.filter(x => x.path === '/api/control').at(-1).bytes).webWriteEnabled, false);
  const abort = new AbortController();
  const events = await fetch(base + '/api/events?collection=c-test', { signal: abort.signal });
  const first = await events.body.getReader().read();
  assert.match(Buffer.from(first.value).toString(), /event: connected/);
  abort.abort();
  for (let i = 0; relay.pending.size && i < 50; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(relay.pending.size, 0);
});

test('ordinary roots outside the mount stay available offline; mapped collection roots are protected', async t => {
  const dir = temporary(t), remote = await backend(t);
  const relay = new RemoteCollections({ url: remote.url, tokenFile: tokenFile(dir, remote.token), origin: 'https://web.test', localMount: '/mnt/dev', remoteRoot: '/native' });
  await relay.init(); t.after(() => relay.close());
  await relay.assertPathOutsideCollections('/home/tester/Conversations'); assert.equal(remote.seen.length, 0);
  await assert.rejects(relay.assertPathOutsideCollections('/mnt'), /不能包含/);
  await assert.rejects(relay.assertPathOutsideCollections('/mnt/dev/c-test/projects'), /项目集合/);
  await relay.assertPathOutsideCollections('/mnt/dev/workspaces');
});

function fakeCodex(directory) {
  const file = path.join(directory, 'codex');
  fs.writeFileSync(file, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli remote-gateway-test');process.exit(0)}
if(args[1]==='generate-json-schema'||args[1]==='generate-ts'){
const out=args[args.indexOf('--out')+1];fs.mkdirSync(out,{recursive:true});const maps={ClientRequest:['initialize','thread/list'],ClientNotification:[],ServerRequest:[],ServerNotification:[]};
for(const [name,methods] of Object.entries(maps)){const ext=args[1]==='generate-ts'?'.ts':'.json';const value=ext==='.json'?JSON.stringify({definitions:{},oneOf:methods.map(method=>({title:method,properties:{id:{},method:{enum:[method]},params:{type:'object'}},required:['method']}))}):'export type '+name+' = '+(methods.map(method=>'{"method":"'+method+'"}').join('|')||'never')+';';fs.writeFileSync(path.join(out,name+ext),value)}process.exit(0)}
const rl=readline.createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);if(m.id!==undefined)console.log(JSON.stringify({id:m.id,result:m.method==='initialize'?{platformOs:'linux'}:{data:[{id:'local-only'}]}}))});
`, { mode: 0o700 });
  return file;
}

test('actual gateway isolates ordinary routes, authenticates collection relay, gates writes and adopts remote schema', async t => {
  const dir = temporary(t), remote = await backend(t);
  const store = new CollectionStore({ stateDir: path.join(dir, 'state', 'local-collections'), defaultRoot: path.join(dir, 'local-collections') }); await store.init();
  const managedLocal = await store.create({ name: 'native-local', initializeProject: true });
  const temporaryServer = http.createServer(); const reserved = await listen(temporaryServer); const port = new URL(reserved).port; await new Promise(r => temporaryServer.close(r));
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, CWEB_HOST: '127.0.0.1', CWEB_PORT: port, CWEB_CODEX_BIN: fakeCodex(dir), CWEB_WORKSPACE: dir, CWEB_STATE_DIR: path.join(dir, 'state'), CWEB_CONFIG_DIR: path.join(dir, 'config'), CWEB_CONVERSATION_ROOT: path.join(dir, 'conversations'), CWEB_COLLECTION_ROOT: path.join(dir, 'local-collections'), CWEB_REQUIRE_AUTH: '1', CWEB_TOKEN: 'local-web-token', CWEB_PUBLIC_ORIGIN: reserved, CWEB_CODEX_TRANSPORT: 'stdio', CWEB_COLLECTION_REMOTE_URL: remote.url, CWEB_COLLECTION_REMOTE_TOKEN_FILE: tokenFile(dir, remote.token), CWEB_ACCESS_PROFILE: 'full', CWEB_AUTONOMOUS_MODE: '0', CWEB_MCP_APPS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', x => { output += x; }); child.stderr.on('data', x => { output += x; });
  t.after(async () => { if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; } });
  let ready = false;
  for (let i = 0; i < 150; i++) { try { if ((await fetch(reserved + '/readyz')).ok) { ready = true; break; } } catch {} if (child.exitCode !== null) break; await new Promise(r => setTimeout(r, 20)); }
  assert.equal(ready, true, output);
  assert.equal((await fetch(reserved + '/api/collections')).status, 401); assert.equal(remote.seen.length, 0);
  const login = await fetch(reserved + '/api/login', { method: 'POST', headers: { origin: reserved, 'content-type': 'application/json' }, body: JSON.stringify({ token: 'local-web-token' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0]; const headers = { cookie, origin: reserved, 'content-type': 'application/json' };
  const blankScope = await fetch(reserved + '/api/rpc?collection=', { method: 'POST', headers, body: JSON.stringify({ method: 'command/exec', params: {} }) });
  assert.equal(blankScope.status, 400); assert.equal(remote.seen.length, 0, 'blank collection must never reach the remote ordinary runtime');
  const methods = await fetch(reserved + '/api/methods?collection=c-test', { headers }); assert.equal((await methods.json()).requests[0].method, 'future/native/read');
  const local = await fetch(reserved + '/api/rpc', { method: 'POST', headers, body: JSON.stringify({ method: 'thread/list', params: {} }) }); assert.equal((await local.json()).result.data[0].id, 'local-only');
  const forwarded = await fetch(reserved + '/api/rpc?collection=c-test', { method: 'POST', headers, body: JSON.stringify({ method: 'future/native/read', params: { native: true } }) }); assert.equal((await forwarded.json()).result.params.method, 'future/native/read');
  const remoteTurn = { method: 'turn/start', clientRequestId: 'relay-message', params: { threadId: 'remote-thread', input: [{ type: 'text', text: 'send once' }] } };
  const remoteSend = () => fetch(reserved + '/api/rpc?collection=c-test', { method: 'POST', headers, body: JSON.stringify(remoteTurn) });
  const [firstRemote, secondRemote] = await Promise.all([remoteSend(), remoteSend()]); assert.equal(firstRemote.status, 200); assert.deepEqual(await firstRemote.json(), await secondRemote.json());
  assert.equal(remote.seen.filter(item => item.path === '/api/rpc?collection=c-test' && JSON.parse(item.bytes).method === 'turn/start').length, 1);
  const lostEnvelope = { ...remoteTurn, clientRequestId: 'lost-relay-response', params: { ...remoteTurn.params, input: [{ type: 'text', text: 'lost-response' }] } };
  const cancelled = new AbortController();
  const lost = fetch(reserved + '/api/rpc?collection=c-test', { method: 'POST', headers, body: JSON.stringify(lostEnvelope), signal: cancelled.signal }).then(() => null, error => error);
  for (let attempt = 0; attempt < 100 && !remote.seen.some(item => item.path === '/api/rpc?collection=c-test' && JSON.parse(item.bytes).clientRequestId === lostEnvelope.clientRequestId); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  assert(remote.seen.some(item => item.path === '/api/rpc?collection=c-test' && JSON.parse(item.bytes).clientRequestId === lostEnvelope.clientRequestId));
  cancelled.abort(); assert.equal((await lost)?.name, 'AbortError');
  const recovered = await fetch(reserved + '/api/rpc?collection=c-test', { method: 'POST', headers, body: JSON.stringify(lostEnvelope) }); assert.equal(recovered.status, 200); await recovered.json();
  assert.equal(remote.seen.filter(item => item.path === '/api/rpc?collection=c-test' && JSON.parse(item.bytes).clientRequestId === lostEnvelope.clientRequestId).length, 1, 'browser disconnect never cancels or replays an accepted remote submit');
  const inventory = await (await fetch(reserved + '/api/collections', { headers })).json();
  assert.equal(inventory.locations.length, 2); assert.equal(inventory.location, 'remote');
  assert.equal(inventory.collections.find(item => item.id === managedLocal.id).location, 'local');
  const seenBeforeLocal = remote.seen.length;
  const memory = await fetch(reserved + '/api/collections/' + managedLocal.id + '/memory', { headers }); assert.equal(memory.status, 200);
  const renamed = await fetch(reserved + '/api/collections/' + managedLocal.id, { method: 'PATCH', headers, body: JSON.stringify({ name: 'local-renamed' }) });
  assert.equal((await renamed.json()).collection.name, 'local-renamed'); assert.equal(remote.seen.length, seenBeforeLocal, 'registered local IDs must never be relayed');
  const dirs = await fetch(reserved + '/api/collections/directories?location=local&path=' + encodeURIComponent(dir), { headers });
  assert.equal((await dirs.json()).path, dir);
  const remoteDirs = await fetch(reserved + '/api/collections/directories?location=remote&path=%2Fnative', { headers }); assert.equal(remoteDirs.status, 200);
  assert(remote.seen.some(item => item.path === '/api/collections/directories?location=local&path=%2Fnative'));
  assert.equal((await fetch(reserved + '/api/collections/directories?location=invalid', { headers })).status, 400);
  const mkdir = await fetch(reserved + '/api/collections/directories?location=local', { method: 'POST', headers, body: JSON.stringify({ parent: dir, name: 'picker-created' }) });
  assert.equal(mkdir.status, 201); assert.equal((await mkdir.json()).path, path.join(dir, 'picker-created'));
  const settings = await fetch(reserved + '/api/collections/settings', { method: 'PATCH', headers, body: JSON.stringify({ location: 'local', root: path.join(dir, 'picker-created') }) });
  assert.equal((await settings.json()).location, 'local');
  const remoteCreated = await fetch(reserved + '/api/collections', { method: 'POST', headers, body: JSON.stringify({ name: 'explicit-remote', location: 'remote' }) });
  assert.equal(remoteCreated.status, 201); assert.equal((await remoteCreated.json()).collection.location, 'remote', 'remote backend local ownership must be translated to the public host label');
  const wrong = await fetch(reserved + '/api/collections', { method: 'POST', headers: { ...headers, origin: 'https://evil.test' }, body: '{}' }); assert.equal(wrong.status, 403);
  const disable = await fetch(reserved + '/api/control?collection=c-test', { method: 'POST', headers, body: JSON.stringify({ webWriteEnabled: false }) }); assert.equal(disable.status, 200);
  const blocked = await fetch(reserved + '/api/rpc?collection=c-test', { method: 'POST', headers, body: JSON.stringify({ method: 'turn/start', params: {} }) }); assert.equal(blocked.status, 403);
  const blockedFolder = await fetch(reserved + '/api/collections/directories?location=local', { method: 'POST', headers, body: JSON.stringify({ parent: dir, name: 'blocked' }) }); assert.equal(blockedFolder.status, 403);
  assert.equal((await fetch(reserved + '/api/collections/directories?location=local&path=' + encodeURIComponent(dir), { headers })).status, 200);
  const read = await fetch(reserved + '/api/rpc?collection=c-test', { method: 'POST', headers, body: JSON.stringify({ method: 'future/native/read', params: {} }) }); assert.equal(read.status, 200);
  remote.server.closeAllConnections(); await new Promise(r => remote.server.close(r));
  const unavailable = await fetch(reserved + '/api/methods?collection=c-test', { headers }); assert.equal(unavailable.status, 503);
  assert.equal((await fetch(reserved + '/readyz')).status, 200);
  const localAgain = await fetch(reserved + '/api/rpc', { method: 'POST', headers, body: JSON.stringify({ method: 'thread/list', params: {} }) }); assert.equal(localAgain.status, 200);
  const offlineInventory = await (await fetch(reserved + '/api/collections', { headers })).json(); assert.equal(offlineInventory.partial, true);
  assert.equal(offlineInventory.collections.find(item => item.id === managedLocal.id).location, 'local');
  assert.equal((await fetch(reserved + '/api/collections/' + managedLocal.id + '/memory', { headers })).status, 200);
});
