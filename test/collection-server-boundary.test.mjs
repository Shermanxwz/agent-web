import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeBin = process.execPath;

function freePort() {
  // A random port outside the kernel's ephemeral range, so a port another test got from listen(0) cannot be handed out
  // again between this probe and the server's own bind.
  const tryPort = (attempt) => new Promise((resolve, reject) => {
    const port = 10_000 + Math.floor(Math.random() * 20_000);
    const server = net.createServer();
    server.once('error', (error) => (attempt < 20 ? resolve(tryPort(attempt + 1)) : reject(error)));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
  });
  return tryPort(0);
}

function fakeCollectionCodex(directory) {
  const file = path.join(directory, 'codex-collection-boundary');
  fs.writeFileSync(file, `#!/usr/bin/env node
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 9.9.9-collection-boundary'); process.exit(0); }
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const out = args[args.indexOf('--out') + 1];
  const request = (method, ref) => ({ title: method, properties: { id: {}, method: { enum: [method] }, params: { $ref: '#/definitions/' + ref } }, required: ['id', 'method', 'params'] });
  const fields = (names) => Object.fromEntries(names.map((name) => [name, {}]));
  const req = { definitions: {
    InitializeParams: { type: 'object', properties: { clientInfo: { type: 'object' }, capabilities: { type: 'object' } } },
    ThreadStartParams: { type: 'object', properties: fields(['cwd', 'projectId']) },
    ThreadReadParams: { type: 'object', properties: fields(['threadId', 'includeTurns']) },
    ThreadListParams: { type: 'object', properties: fields(['cwd', 'projectId', 'ancestorThreadId', 'parentThreadId']) },
    TurnStartParams: { type: 'object', properties: fields(['threadId', 'input', 'cwd']) },
    ThreadSettingsUpdateParams: { type: 'object', properties: fields(['threadId', 'cwd']) },
    ThreadMetadataUpdateParams: { type: 'object', properties: fields(['threadId', 'projectId']) },
    CommandExecParams: { type: 'object', properties: fields(['command', 'cwd']) },
    ProjectListParams: { type: 'object', properties: fields(['cursor', 'limit', 'sortDirection', 'sortKey']) },
    ProjectReadParams: { type: 'object', properties: fields(['projectId']) },
    ProjectCreateParams: { type: 'object', properties: fields(['idempotencyKey', 'name', 'roots', 'metadata']) },
    ProjectImportParams: { type: 'object', properties: fields(['idempotencyKey', 'name', 'roots', 'metadata', 'threads']) },
    ProjectUpdateParams: { type: 'object', properties: fields(['projectId', 'name', 'roots', 'metadata']) },
    ProjectMoveParams: { type: 'object', properties: fields(['projectId', 'beforeProjectId']) },
    ProjectDeleteParams: { type: 'object', properties: fields(['projectId']) },
  }, oneOf: [
    request('initialize', 'InitializeParams'), request('thread/start', 'ThreadStartParams'),
    request('thread/read', 'ThreadReadParams'), request('thread/list', 'ThreadListParams'),
    request('turn/start', 'TurnStartParams'), request('thread/settings/update', 'ThreadSettingsUpdateParams'),
    request('thread/metadata/update', 'ThreadMetadataUpdateParams'), request('command/exec', 'CommandExecParams'),
    request('project/list', 'ProjectListParams'), request('project/read', 'ProjectReadParams'),
    request('project/create', 'ProjectCreateParams'), request('project/import', 'ProjectImportParams'),
    request('project/update', 'ProjectUpdateParams'), request('project/move', 'ProjectMoveParams'),
    request('project/delete', 'ProjectDeleteParams'),
  ] };
  const empty = { definitions: {}, oneOf: [] };
  const note = { definitions: {}, oneOf: [
    { title: 'Thread/name/updatedNotification', properties: { method: { enum: ['thread/name/updated'] }, params: { type: 'object' } }, required: ['method', 'params'] },
    { title: 'ServerRequest/resolvedNotification', properties: { method: { enum: ['serverRequest/resolved'] }, params: { type: 'object' } }, required: ['method', 'params'] },
  ] };
  const serverRequest = { definitions: {}, oneOf: [{ title: 'Item/commandExecution/requestApprovalRequest', properties: { id: {}, method: { enum: ['item/commandExecution/requestApproval'] }, params: { type: 'object' } }, required: ['id', 'method', 'params'] }] };
  for (const [name, data] of [['ClientRequest.json', req], ['ClientNotification.json', empty], ['ServerRequest.json', serverRequest], ['ServerNotification.json', note]]) {
    require('node:fs').mkdirSync(out, { recursive: true });
    require('node:fs').writeFileSync(require('node:path').join(out, name), JSON.stringify(data));
  }
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const out = args[args.indexOf('--out') + 1];
  require('node:fs').mkdirSync(out, { recursive: true });
  require('node:fs').writeFileSync(require('node:path').join(out, 'ClientRequest.ts'), 'export type ClientRequest = { "method": "initialize" } | { "method": "thread/start" } | { "method": "thread/read" } | { "method": "thread/list" } | { "method": "turn/start" } | { "method": "thread/settings/update" } | { "method": "thread/metadata/update" } | { "method": "command/exec" } | { "method": "project/list" } | { "method": "project/read" } | { "method": "project/create" } | { "method": "project/import" } | { "method": "project/update" } | { "method": "project/move" } | { "method": "project/delete" };');
  require('node:fs').writeFileSync(require('node:path').join(out, 'ClientNotification.ts'), 'export type ClientNotification = never;');
  require('node:fs').writeFileSync(require('node:path').join(out, 'ServerRequest.ts'), 'export type ServerRequest = { "method": "item/commandExecution/requestApproval" };');
  require('node:fs').writeFileSync(require('node:path').join(out, 'ServerNotification.ts'), 'export type ServerNotification = { "method": "thread/name/updated" } | { "method": "serverRequest/resolved" };');
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'list') { process.stdout.write('[]\\n'); process.exit(0); }
if (args[0] !== 'app-server') process.exit(2);
const readlineInterface = readline.createInterface({ input: process.stdin });
const projects = new Map();
const threads = new Map();
const officialProjects = new Map();
let nextThread = 0;
function send(value) { process.stdout.write(JSON.stringify(value) + '\\n'); }
function projectFor(params) {
  const key = String(params?.idempotencyKey || '');
  let id = officialProjects.get(key);
  if (!id) { id = 'official-' + key; officialProjects.set(key, id); }
  return { id, name: params?.name || '', roots: params?.roots || [], metadata: params?.metadata || null };
}
readlineInterface.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') return send({ id: message.id, result: { codexHome: '/fake', platformFamily: 'unix', platformOs: 'linux' } });
  if (message.method === 'initialized') return;
  if (message.method === 'project/create') return send({ id: message.id, result: { project: projectFor(message.params) } });
  if (message.method === 'thread/start') {
    const cwd = String(message.params.cwd || '');
    let threadId = projects.get(cwd);
    if (!threadId) { threadId = 'thread-' + (++nextThread); projects.set(cwd, threadId); }
    const thread = { id: threadId, cwd, projectId: message.params.projectId || null, turns: [] };
    threads.set(threadId, thread);
    return send({ id: message.id, result: { thread } });
  }
  if (message.method === 'thread/read') {
    const thread = threads.get(String(message.params?.threadId || ''));
    return send({ id: message.id, result: { thread: thread || { id: message.params?.threadId || '', cwd: '/', turns: [] } } });
  }
  if (message.method === 'thread/list') {
    send({ id: message.id, result: { data: [...projects.entries()].map(([cwd, id]) => ({ id, cwd, preview: id })) } });
    setTimeout(() => {
      for (const threadId of projects.values()) send({ method: 'thread/name/updated', params: { threadId, name: 'updated-' + threadId } });
      for (const threadId of projects.values()) send({ id: 'approval-' + threadId, method: 'item/commandExecution/requestApproval', params: { threadId, command: ['echo', threadId] } });
    }, 20);
    return;
  }
  if (message.id !== undefined) send({ id: message.id, result: { echo: message.params || {} } });
});
`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function fakeBubblewrap(directory) {
  const file = path.join(directory, 'bubblewrap-test-shim');
  // This test exercises gateway event and approval routing, not OS isolation.
  // A private shim keeps that boundary test runnable on CI hosts without
  // bubblewrap while the separate runtime tests cover real Linux namespaces.
  fs.writeFileSync(file, `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'bubblewrap test shim\\n'
  exit 0
fi
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    exec "$@"
  fi
  shift
done
exit 2
`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

async function waitReady(base, child) {
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) throw new Error(`gateway exited ${child.exitCode}: ${output}`);
    try {
      if ((await fetch(`${base}/readyz`)).status === 200) return;
    } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`gateway readiness timeout: ${output}`);
}

function sseReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next() {
      for (;;) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = frame.split('\n').find((line) => line.startsWith('data: '));
          if (data) return JSON.parse(data.slice(6));
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancelBody() { return reader.cancel(); },
  };
}

async function nextMatching(reader, predicate, timeoutMs = 5_000) {
  let timer;
  return Promise.race([
    (async () => {
      for (;;) {
        const event = await reader.next();
        if (event === null) throw new Error('SSE ended before expected event');
        if (predicate(event)) return event;
      }
    })(),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        void Promise.resolve(reader.cancel()).catch(() => {});
        reject(new Error(`SSE timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

test('collection SSE and approvals stay isolated between projects', { timeout: 60_000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-collection-boundary-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const codex = fakeCollectionCodex(directory);
  const bwrap = fakeBubblewrap(directory);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const token = 'collection-boundary-test-token';
  const child = spawn(nodeBin, ['src/server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${path.dirname(nodeBin)}${path.delimiter}${process.env.PATH || ''}`,
      CWEB_CODEX_BIN: codex,
      CWEB_BWRAP_BIN: bwrap,
      CWEB_STATE_DIR: path.join(directory, 'state'),
      CWEB_COLLECTION_ROOT: path.join(directory, 'collections'),
      CWEB_WORKSPACE: directory,
      CWEB_HOST: '127.0.0.1',
      CWEB_PORT: String(port),
      CWEB_PUBLIC_ORIGIN: base,
      CWEB_REQUIRE_AUTH: '1',
      CWEB_TOKEN: token,
      CWEB_MCP_APPS: '0',
      CWEB_SCHEMA_REFRESH: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stopped = false;
  const streams = [];
  t.after(async () => {
    for (const stream of streams) stream.cancel();
    if (stopped || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    await new Promise((resolve) => {
      const force = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5_000);
      child.once('exit', () => { clearTimeout(force); resolve(); });
      child.kill('SIGTERM');
    });
  });
  await waitReady(base, child);
  const origin = base;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ token }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const request = async (route, options = {}) => {
    const url = new URL(route, base);
    if (options.collection) {
      url.searchParams.set('collection', options.collection.id);
      if (options.project) url.searchParams.set('project', options.project.id);
    }
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: { origin, cookie, 'content-type': 'application/json', ...(options.headers || {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const body = await response.json();
    return { response, body };
  };
  const created = await request('/api/collections', { method: 'POST', body: { name: 'Boundary collection' } });
  assert.equal(created.response.status, 201);
  const collection = created.body.collection;
  assert.equal(collection.projects.length, 1);
  assert.equal(collection.projects[0].name, collection.name);
  assert.equal(fs.statSync(collection.projects[0].path).isDirectory(), true);
  const existingProject = await request(`/api/collections/${collection.id}/projects`, { method: 'POST', body: { name: '旧空集合入口', ifEmpty: true } });
  assert.equal(existingProject.response.status, 201);
  assert.equal(existingProject.body.project.id, collection.projects[0].id);
  const projectAResponse = await request(`/api/collections/${collection.id}/projects`, { method: 'POST', body: { name: 'Project A' } });
  const projectBResponse = await request(`/api/collections/${collection.id}/projects`, { method: 'POST', body: { name: 'Project B' } });
  assert.equal(projectAResponse.response.status, 201);
  assert.equal(projectBResponse.response.status, 201);
  const projectA = projectAResponse.body.project;
  const projectB = projectBResponse.body.project;
  const scopeA = { collection, project: projectA };
  const scopeB = { collection, project: projectB };
  const openEvents = async (scope) => {
    const url = new URL('/api/events', base);
    url.searchParams.set('collection', scope.collection.id);
    if (scope.project) url.searchParams.set('project', scope.project.id);
    const controller = new AbortController();
    const response = await fetch(url, { headers: { cookie }, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = sseReader(response);
    reader.cancel = () => { controller.abort(); };
    return reader;
  };
  const eventsA = await openEvents(scopeA);
  const eventsB = await openEvents(scopeB);
  const eventsAll = await openEvents({ collection });
  streams.push(eventsA, eventsB, eventsAll);
  assert.equal((await nextMatching(eventsA, (event) => event.type === 'connected')).type, 'connected');
  assert.equal((await nextMatching(eventsB, (event) => event.type === 'connected')).type, 'connected');
  assert.equal((await nextMatching(eventsAll, (event) => event.type === 'connected')).type, 'connected');
  const rpc = async (scope, method, params = {}) => {
    const result = await request('/api/rpc', { method: 'POST', collection: scope.collection, project: scope.project, body: { method, params } });
    return { result: result.body.result, response: result.response, body: result.body };
  };
  const threadA = (await rpc(scopeA, 'thread/start')).result.thread;
  const threadB = (await rpc(scopeB, 'thread/start')).result.thread;
  assert.notEqual(threadA.id, threadB.id);
  await rpc(scopeA, 'thread/list');
  const nameA = await nextMatching(eventsA, (event) => event.type === 'notification' && event.payload?.method === 'thread/name/updated');
  const approvalA = await nextMatching(eventsA, (event) => event.type === 'serverRequest');
  const nameB = await nextMatching(eventsB, (event) => event.type === 'notification' && event.payload?.method === 'thread/name/updated');
  const approvalB = await nextMatching(eventsB, (event) => event.type === 'serverRequest');
  const allNames = [];
  for (let index = 0; index < 2; index += 1) {
    allNames.push(await nextMatching(eventsAll, (event) => event.type === 'notification' && event.payload?.method === 'thread/name/updated'));
  }
  const allApprovals = [];
  for (let index = 0; index < 2; index += 1) {
    allApprovals.push(await nextMatching(eventsAll, (event) => event.type === 'serverRequest'));
  }
  assert.equal(nameA.payload.params.threadId, threadA.id);
  assert.equal(nameB.payload.params.threadId, threadB.id);
  assert.equal(approvalA.payload.params.threadId, threadA.id);
  assert.equal(approvalB.payload.params.threadId, threadB.id);
  assert.deepEqual(new Set(allNames.map((event) => event.payload.params.threadId)), new Set([threadA.id, threadB.id]));
  assert.deepEqual(new Set(allApprovals.map((event) => event.payload.params.threadId)), new Set([threadA.id, threadB.id]));
  const wholeList = await rpc({ collection }, 'thread/list');
  assert.equal(wholeList.response.status, 200);
  assert.deepEqual(new Set(wholeList.result.data.map((thread) => thread.id)), new Set([threadA.id, threadB.id]));
  assert.deepEqual(new Set(wholeList.result.data.map((thread) => thread.cwd)), new Set([projectA.path, projectB.path]));
  const wholeReadB = await rpc({ collection }, 'thread/read', { threadId: threadB.id });
  assert.equal(wholeReadB.response.status, 200);
  assert.equal(wholeReadB.result.thread.cwd, projectB.path);
  const wholeTurnB = await rpc({ collection }, 'turn/start', { threadId: threadB.id, input: [], cwd: projectA.path });
  assert.equal(wholeTurnB.response.status, 200);
  assert.equal(wholeTurnB.result.echo.cwd, projectB.path);
  const wholeStart = await rpc({ collection }, 'thread/start');
  assert.equal(wholeStart.response.status, 200);
  assert.equal(wholeStart.result.thread.cwd, collection.projects[0].path);
  const crossResponse = await request('/api/respond', { method: 'POST', collection: collection, project: projectA, body: { id: approvalB.payload.id, result: {} } });
  assert.equal(crossResponse.response.status, 403);
  assert.equal(crossResponse.body.error, 'SERVER_REQUEST_PROJECT_MISMATCH');
  const ownResponse = await request('/api/respond', { method: 'POST', collection: collection, project: projectA, body: { id: approvalA.payload.id, result: {} } });
  assert.equal(ownResponse.response.status, 200);
  const otherOwnResponse = await request('/api/respond', { method: 'POST', collection: collection, project: projectB, body: { id: approvalB.payload.id, result: {} } });
  assert.equal(otherOwnResponse.response.status, 200);

  // The official protocol exposes cwd and project identity on several
  // methods.  A collection runtime is shared by its Web projects, so every
  // one of those fields must be scoped before the request reaches Codex.
  const turn = await rpc(scopeA, 'turn/start', { threadId: threadA.id, input: [], cwd: projectB.path });
  assert.equal(turn.response.status, 200);
  assert.equal(turn.result.echo.cwd, projectA.path);
  const settings = await rpc(scopeA, 'thread/settings/update', { threadId: threadA.id, cwd: projectB.path });
  assert.equal(settings.response.status, 200);
  assert.equal(settings.result.echo.cwd, projectA.path);
  const foreignMetadata = await rpc(scopeA, 'thread/metadata/update', { threadId: threadA.id, projectId: threadB.projectId });
  assert.equal(foreignMetadata.response.status, 403);
  assert.equal(foreignMetadata.body.error, 'PROJECT_PROJECT_MISMATCH');
  const ownMetadata = await rpc(scopeA, 'thread/metadata/update', { threadId: threadA.id, projectId: threadA.projectId });
  assert.equal(ownMetadata.response.status, 200);
  assert.equal(ownMetadata.result.echo.projectId, threadA.projectId);
  const clearedMetadata = await rpc(scopeA, 'thread/metadata/update', { threadId: threadA.id, projectId: '' });
  assert.equal(clearedMetadata.response.status, 200);
  assert.equal(clearedMetadata.result.echo.projectId, threadA.projectId);
  const rawCreate = await rpc(scopeA, 'project/create', {
    idempotencyKey: 'foreign-idempotency-key', name: 'Foreign project', roots: [{ path: projectB.path }],
    metadata: { collectionId: 'foreign-collection', webProjectId: 'foreign-project' },
  });
  assert.equal(rawCreate.response.status, 200);
  assert.equal(rawCreate.result.project.id, threadA.projectId);
  assert.equal(rawCreate.result.project.name, projectA.name);
  assert.deepEqual(rawCreate.result.project.roots, [{ path: projectA.path }]);
  assert.deepEqual(rawCreate.result.project.metadata, { collectionId: collection.id, webProjectId: projectA.id });
  const foreignRead = await rpc(scopeA, 'project/read', { projectId: threadB.projectId });
  assert.equal(foreignRead.response.status, 403);
  assert.equal(foreignRead.body.error, 'PROJECT_PROJECT_MISMATCH');
  const ownRead = await rpc(scopeA, 'project/read', { projectId: threadA.projectId });
  assert.equal(ownRead.response.status, 200);
  const update = await rpc(scopeA, 'project/update', { projectId: threadA.projectId, name: 'Foreign name', roots: [{ path: projectB.path }] });
  assert.equal(update.response.status, 200);
  assert.equal(update.result.echo.name, projectA.name);
  assert.deepEqual(update.result.echo.roots, [{ path: projectA.path }]);
  const metadataUpdate = await rpc(scopeA, 'project/update', {
    projectId: threadA.projectId, metadata: { collectionId: 'foreign-collection', webProjectId: 'foreign-project' },
  });
  assert.equal(metadataUpdate.response.status, 200);
  assert.deepEqual(metadataUpdate.result.echo.metadata, { collectionId: collection.id, webProjectId: projectA.id });
  const foreignMove = await rpc(scopeA, 'project/move', { projectId: threadA.projectId, beforeProjectId: threadB.projectId });
  assert.equal(foreignMove.response.status, 403);
  assert.equal(foreignMove.body.error, 'PROJECT_PROJECT_MISMATCH');
  const foreignDelete = await rpc(scopeA, 'project/delete', { projectId: threadB.projectId });
  assert.equal(foreignDelete.response.status, 400);
  assert.equal(foreignDelete.body.error, 'COLLECTION_PROJECT_DELETE_UNSUPPORTED');
  const list = await rpc(scopeA, 'project/list');
  assert.equal(list.response.status, 403);
  assert.equal(list.body.error, 'COLLECTION_PROJECT_LIST_UNAVAILABLE');
  const imported = await rpc(scopeA, 'project/import', { idempotencyKey: 'foreign', name: 'Foreign', roots: [{ path: projectB.path }] });
  assert.equal(imported.response.status, 400);
  assert.equal(imported.body.error, 'COLLECTION_PROJECT_IMPORT_UNSUPPORTED');
  const foreignCommand = await rpc(scopeA, 'command/exec', { command: ['pwd'], cwd: projectB.path });
  assert.equal(foreignCommand.response.status, 403);
  assert.equal(foreignCommand.body.error, 'COMMAND_PROJECT_CWD_MISMATCH');
  const ownCommand = await rpc(scopeA, 'command/exec', { command: ['pwd'], cwd: projectA.path });
  assert.equal(ownCommand.response.status, 200);
  assert.equal(ownCommand.result.echo.cwd, projectA.path);
  const foreignParent = await rpc(scopeA, 'thread/list', { parentThreadId: threadB.id });
  assert.equal(foreignParent.response.status, 403);
  assert.equal(foreignParent.body.error, 'THREAD_PROJECT_MISMATCH');
  eventsA.cancel(); eventsB.cancel();
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
  stopped = true;
});
