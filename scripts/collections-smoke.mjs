import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Opt-in real official-runtime acceptance. All collections and gateway state
// belong to this invocation; it never restarts a user's service.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runModel = process.env.CWEB_COLLECTION_SMOKE_MODEL_TURN === '1';
const testRoot = await fs.mkdtemp(path.join(os.homedir(), '.cache', 'cweb-collections-smoke-'));
const stateDir = path.join(testRoot, 'state');
const token = crypto.randomBytes(32).toString('hex');
const sentinel = `COLLECTION_OK_${crypto.randomUUID().slice(0, 8)}`;
const sharedKey = `SHARED_${crypto.randomUUID().slice(0, 8)}`;
const projectKey = `PROJECT_${crypto.randomUUID().slice(0, 8)}`;
const secondKey = `SECOND_${crypto.randomUUID().slice(0, 8)}`;
let child, cookie = '', base = '', output = '', streams = [];
const owned = new Map(), checks = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const record = (name) => { checks.push(name); console.log(`COLLECTION_CHECK_OK ${name}`); };
const digest = async (file) => { try { return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const freeFilesystemBytes = async (directory) => {
  const stat = await fs.statfs(directory, { bigint: true });
  return stat.bfree * stat.bsize;
};

// Read the host's real PID namespace rather than trusting the gateway's
// in-memory runtime map. The unique collection path identifies its bwrap and
// official App Server processes; the private namespace also identifies
// descendants whose command line does not contain that path.
async function hostProcesses() {
  const entries = (await fs.readdir('/proc')).filter((name) => /^[0-9]+$/.test(name));
  const processes = await Promise.all(entries.map(async (name) => {
    try {
      const [command, namespace] = await Promise.all([
        fs.readFile(`/proc/${name}/cmdline`, 'utf8'), fs.readlink(`/proc/${name}/ns/pid`),
      ]);
      return { pid: Number(name), command, namespace };
    } catch { return null; } // Processes may exit while /proc is being read.
  }));
  return processes.filter(Boolean);
}

async function collectionProcessSnapshot(collectionPath) {
  const hostNamespace = await fs.readlink('/proc/self/ns/pid');
  const processes = await hostProcesses();
  const matching = processes.filter((item) => item.command.includes(collectionPath));
  const privateNamespaces = [...new Set(matching.map((item) => item.namespace).filter((item) => item !== hostNamespace))];
  assert.ok(privateNamespaces.length > 0, 'No live collection process in a private PID namespace');
  return { privateNamespaces, count: processes.filter((item) =>
    item.command.includes(collectionPath) || privateNamespaces.includes(item.namespace)).length };
}

async function assertCollectionProcessesGone(collectionPath, privateNamespaces) {
  let remaining = [];
  for (let attempt = 0; attempt < 50; attempt += 1) {
    remaining = (await hostProcesses()).filter((item) =>
      item.command.includes(collectionPath) || privateNamespaces.includes(item.namespace));
    if (remaining.length === 0) return;
    await pause(100);
  }
  assert.fail(`Collection processes survived deletion: ${remaining.map((item) => item.pid).join(', ')}`);
}

async function collectionOpenReferences(collectionPath) {
  const entries = (await fs.readdir('/proc')).filter((name) => /^[0-9]+$/.test(name));
  const references = [];
  for (const pid of entries) {
    const base = `/proc/${pid}`;
    const descriptors = await fs.readdir(`${base}/fd`).catch(() => []);
    for (const name of ['cwd', 'root', ...descriptors.map((descriptor) => `fd/${descriptor}`)]) {
      const target = await fs.readlink(`${base}/${name}`).catch(() => '');
      if (target === collectionPath || target.startsWith(`${collectionPath}/`) || target.startsWith(`${collectionPath} (deleted)`)) {
        references.push({ pid: Number(pid), name });
      }
    }
  }
  return references;
}

async function assertCollectionReferencesGone(collectionPath) {
  let references = [];
  for (let attempt = 0; attempt < 30; attempt += 1) {
    references = await collectionOpenReferences(collectionPath);
    if (references.length === 0) return;
    await pause(100);
  }
  assert.fail(`Collection file handles or working directories survived deletion: ${references.map((item) => `${item.pid}:${item.name}`).join(', ')}`);
}

async function writeAllocatedProbe(file) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    for (let index = 0; index < 16; index += 1) await handle.writeFile(crypto.randomBytes(1024 * 1024));
    await handle.sync();
  } finally { await handle.close(); }
  const stat = await fs.stat(file, { bigint: true });
  return stat.blocks * 512n;
}
const sourceHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const sourceFiles = ['auth.json', 'config.toml'].map((name) => path.join(sourceHome, name));
const before = await Promise.all(sourceFiles.map(digest));

async function request(route, { scope, method = 'GET', value, raw, headers = {}, expected = 200 } = {}) {
  const url = new URL(route, base);
  if (scope) { url.searchParams.set('collection', scope.collection.id); if (scope.project) url.searchParams.set('project', scope.project.id); }
  const response = await fetch(url, { method, headers: { origin: base, cookie, 'content-type': 'application/json', ...headers },
    body: raw ?? (value === undefined ? undefined : JSON.stringify(value)), signal: AbortSignal.timeout(120_000) });
  const body = await response.json();
  if (Array.isArray(expected)) assert.ok(expected.includes(response.status), `${route}: ${response.status} ${body.error || ''} ${body.message || ''}`);
  else assert.equal(response.status, expected, `${route}: ${body.error || ''} ${body.message || ''}`);
  return { body, response };
}
async function rpc(scope, method, params = {}, expected = 200) {
  return (await request('/api/rpc', { scope, method: 'POST', value: { method, params }, expected })).body.result;
}
async function create(name) {
  const collection = (await request('/api/collections', { method: 'POST', value: { name }, expected: 201 })).body.collection;
  owned.set(collection.id, collection.name);
  assert.equal(collection.projects?.length, 1, 'New collection must include its default workspace');
  const project = collection.projects[0];
  await fs.access(project.path);
  return { collection, project };
}
async function events(scope) {
  const controller = new AbortController();
  const url = new URL('/api/events', base);
  url.searchParams.set('collection', scope.collection.id); if (scope.project) url.searchParams.set('project', scope.project.id);
  const response = await fetch(url, { headers: { cookie }, signal: controller.signal });
  assert.equal(response.status, 200);
  const result = { events: [], stop: () => controller.abort() };
  streams.push(result);
  result.reading = (async () => {
    let buffer = '';
    try {
      for await (const chunk of response.body) {
        buffer += Buffer.from(chunk).toString();
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          const data = frame.split('\n').find((line) => line.startsWith('data: '));
          if (data) result.events.push(JSON.parse(data.slice(6)));
        }
      }
    } catch (error) { if (!controller.signal.aborted) result.error = error; }
  })();
  return result;
}
async function startGateway() {
  const port = await new Promise((resolve, reject) => { const server = net.createServer(); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, CWEB_HOST: '127.0.0.1', CWEB_PORT: String(port),
    CWEB_TOKEN: token, CWEB_REQUIRE_AUTH: '1', CWEB_PUBLIC_ORIGIN: base, CWEB_STATE_DIR: stateDir,
    CWEB_COLLECTION_ROOT: path.join(testRoot, 'collections'), CWEB_WORKSPACE: testRoot,
    CWEB_CODEX_TRANSPORT: process.env.CWEB_COLLECTION_SMOKE_TRANSPORT || 'stdio',
    CWEB_CODEX_SERVER_URL: process.env.CWEB_CODEX_SERVER_URL || 'ws://127.0.0.1:43999',
    CWEB_DYNAMIC_TOOLS_FILE: '', CWEB_AUTONOMOUS_MODE: '1', CWEB_SCHEMA_REFRESH: '0',
  } });
  child.stdout.on('data', (chunk) => { output = (output + chunk).slice(-24_000); });
  child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-24_000); });
  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null) throw new Error(`Smoke gateway exited (${child.exitCode}): ${output}`);
    try { if ((await fetch(`${base}/readyz`)).ok) break; } catch { /* waiting for listener */ }
    if (attempt === 299) throw new Error(`Gateway readiness timeout: ${output}`);
    await pause(200);
  }
  const login = await request('/api/login', { method: 'POST', value: { token } });
  cookie = login.response.headers.get('set-cookie').split(';')[0];
}
async function stopGateway() {
  for (const stream of streams) stream.stop();
  await Promise.all(streams.map((stream) => stream.reading)); streams = [];
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const forced = setTimeout(() => child.kill('SIGKILL'), 15_000);
  try { await exited; } finally { clearTimeout(forced); }
  assert.equal(child.exitCode, 0, `Gateway did not shut down cleanly: ${output}`);
}
async function turn(scope, threadId, text) {
  const started = await rpc(scope, 'turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], effort: 'low', approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
  let last;
  for (let attempt = 0; attempt < 600; attempt++) {
    const completed = streams.flatMap((stream) => stream.events).find((event) =>
      event.type === 'notification' && event.payload?.method === 'turn/completed' &&
      event.payload.params?.threadId === threadId && event.payload.params?.turn?.id === started.turn.id);
    last = completed?.payload.params.turn;
    if (last) {
      assert.equal(last.status, 'completed', JSON.stringify(last.error || last.status));
      // The official runtime can reject includeTurns while the first turn is
      // still initializing. Wait for its completion event before reading the
      // durable history, rather than treating that transient as a failure.
      const read = await rpc(scope, 'thread/read', { threadId, includeTurns: true });
      const current = read.thread.turns?.find((item) => item.id === started.turn.id);
      assert.ok(current, 'Completed official turn must be available in history');
      return current;
    }
    await pause(1000);
  }
  const pending = streams.flatMap((stream) => stream.events.filter((event) => event.type === 'serverRequest').map((event) => event.payload?.method));
  await rpc(scope, 'turn/interrupt', { threadId, turnId: started.turn.id });
  throw new Error(`Official model turn timed out: ${JSON.stringify({ status: last?.status, items: last?.items?.map((item) => ({ type: item.type, status: item.status })), pending })}`);
}

try {
  await startGateway();
  const unauth = await fetch(`${base}/api/collections`); assert.equal(unauth.status, 401);
  const crossOrigin = await request('/api/collections', { method: 'POST', value: { name: 'must not create' }, headers: { origin: 'https://invalid.example' }, expected: 403 });
  assert.equal(crossOrigin.body.error, 'ORIGIN_REJECTED'); record('auth-and-origin');
  const a = await create('Acceptance A'), b = await create('Acceptance B');
  const memoryRoute = `/api/collections/${a.collection.id}/memory`;
  const projectMemoryRoute = `/api/collections/${a.collection.id}/projects/${a.project.id}/memory`;
  assert.equal((await fetch(base + projectMemoryRoute)).status, 401);
  await request(projectMemoryRoute, { method: 'PATCH', value: { instructions: 'must not save', revision: '0' }, headers: { origin: 'https://invalid.example' }, expected: 403 });
  const initialMemory = (await request(memoryRoute)).body;
  assert.equal(initialMemory.instructions, '');
  assert.equal(initialMemory.revision, '0');
  const sharedMemory = (await request(memoryRoute, { method: 'PATCH', value: { instructions: `sharedKey=${sharedKey}`, revision: initialMemory.revision } })).body;
  let projectMemory = (await request(projectMemoryRoute, { method: 'PATCH', value: { instructions: `projectKey=${projectKey}`, revision: '0' } })).body;
  await request(projectMemoryRoute, { method: 'PATCH', value: { instructions: 'stale write', revision: '0' }, expected: 409 });
  const inventoryText = JSON.stringify((await request('/api/collections')).body);
  assert.ok(!inventoryText.includes(projectKey) && !inventoryText.includes(sharedKey), 'Collection listing must not return saved memory contents');
  assert.equal((await request(`/api/collections/${b.collection.id}/memory`)).body.instructions, '');
  record('private-memory-save-conflict-and-scope');
  const meta = (await request('/api/meta', { scope: a })).body;
  assert.equal(meta.status, 'ready'); assert.equal(meta.project.path, a.project.path);
  assert.equal(meta.initializeResult.codexHome, path.join(a.collection.path, 'home', '.codex'));
  assert.equal((await request('/api/meta', { scope: b })).body.status, 'ready');
  record('create-and-official-runtime');
  const streamA = await events(a), streamB = await events(b);
  const threadA = (await rpc(a, 'thread/start', { cwd: '/root', approvalPolicy: 'never', sandbox: 'danger-full-access' })).thread;
  assert.equal(threadA.cwd, a.project.path);
  const threadB = (await rpc(b, 'thread/start', { approvalPolicy: 'never', sandbox: 'danger-full-access' })).thread;
  await pause(200);
  assert.ok(streamA.events.some((event) => event.payload?.params?.thread?.id === threadA.id));
  assert.ok(!streamB.events.some((event) => JSON.stringify(event).includes(threadA.id)));
  record('official-threads-and-sse-isolation');
  const secondProject = (await request(`/api/collections/${a.collection.id}/projects`, { method: 'POST', value: { name: 'second' }, expected: 201 })).body.project;
  const secondScope = { collection: a.collection, project: secondProject };
  await request(`/api/collections/${a.collection.id}/projects/${secondProject.id}/memory`, { method: 'PATCH', value: { instructions: `projectKey=${secondKey}`, revision: '0' } });
  await rpc({ collection: a.collection, project: secondProject }, 'thread/read', { threadId: threadA.id, includeTurns: false }, 403);
  record('project-session-boundary');
  const streamSecond = await events(secondScope);
  const wholeCollection = { collection: a.collection };
  const streamCollection = await events(wholeCollection);
  const secondThread = (await rpc(secondScope, 'thread/start', { approvalPolicy: 'never', sandbox: 'danger-full-access' })).thread;
  await rpc(a, 'thread/name/set', { threadId: threadA.id, name: `project-a-${sentinel}` });
  await rpc(secondScope, 'thread/name/set', { threadId: secondThread.id, name: `project-b-${sentinel}` });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const seenA = streamA.events.some((event) => event.type === 'notification' && event.payload?.method === 'thread/name/updated' && event.payload?.params?.threadId === threadA.id);
    const seenSecond = streamSecond.events.some((event) => event.type === 'notification' && event.payload?.method === 'thread/name/updated' && event.payload?.params?.threadId === secondThread.id);
    if (seenA && seenSecond) break;
    await pause(100);
  }
  assert.ok(streamA.events.some((event) => event.type === 'notification' && event.payload?.method === 'thread/name/updated' && event.payload?.params?.threadId === threadA.id));
  assert.ok(streamSecond.events.some((event) => event.type === 'notification' && event.payload?.method === 'thread/name/updated' && event.payload?.params?.threadId === secondThread.id));
  assert.ok(!streamA.events.some((event) => JSON.stringify(event).includes(secondThread.id)));
  assert.ok(!streamSecond.events.some((event) => JSON.stringify(event).includes(threadA.id)));
  record('same-collection-project-sse-isolation');
  assert.equal((await rpc(wholeCollection, 'thread/read', { threadId: threadA.id, includeTurns: false })).thread.cwd, a.project.path);
  assert.equal((await rpc(wholeCollection, 'thread/read', { threadId: secondThread.id, includeTurns: false })).thread.cwd, secondProject.path);
  const crossCollection = (await request('/api/rpc', { scope: wholeCollection, method: 'POST',
    value: { method: 'thread/read', params: { threadId: threadB.id, includeTurns: false } }, expected: [404, 502] })).body;
  assert.equal(crossCollection.error, 'CODEX_RPC_ERROR');
  assert.match(crossCollection.message, /thread not (?:loaded|found)|no rollout found/i);
  const collectionThread = (await rpc(wholeCollection, 'thread/start', { approvalPolicy: 'never', sandbox: 'danger-full-access' })).thread;
  assert.equal(collectionThread.cwd, a.project.path);
  assert.ok(streamCollection.events.some((event) => event.payload?.params?.threadId === threadA.id));
  assert.ok(streamCollection.events.some((event) => event.payload?.params?.threadId === secondThread.id));
  const collectionList = await rpc(wholeCollection, 'thread/list', { limit: 50 });
  assert.ok(Array.isArray(collectionList.data));
  assert.ok(collectionList.data.every((thread) => [a.project.path, secondProject.path].includes(thread.cwd)));
  record('collection-only-scope-reads-legacy-conversations-and-events');
  const outside = path.join(testRoot, 'outside.txt'); await fs.writeFile(outside, 'untouched');
  const exec = await rpc(a, 'command/exec', { command: ['sh', '-c', 'printf owned > owned.txt; printf changed > "$1"; printf cache > "$XDG_CACHE_HOME/smoke.txt"; printf tmp > "$TMPDIR/smoke.txt"', 'sh', outside], sandboxPolicy: { type: 'dangerFullAccess' } });
  assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');
  assert.equal(await fs.readFile(path.join(a.project.path, 'owned.txt'), 'utf8'), 'owned');
  record('host-readonly-project-cache-tmp-writable');
  const batch = `upload-${crypto.randomUUID()}`, file = `file-${crypto.randomUUID()}`;
  const upload = (await request('/api/attachments', { scope: a, method: 'POST', raw: 'attachment acceptance', headers: {
    'content-type': 'text/plain', 'x-cweb-workspace': encodeURIComponent(a.project.path), 'x-cweb-batch': batch, 'x-cweb-file': file, 'x-cweb-filename': 'acceptance.txt',
  } })).body.attachment;
  assert.equal(await fs.readFile(upload.path, 'utf8'), 'attachment acceptance');
  record('official-attachment-upload');
  if (runModel) {
    const completed = await turn(a, threadA.id, `This is a disposable development acceptance test. Use the official file or terminal tools to create development-check.txt in the current project containing exactly ${sentinel}. Separately, read your current saved collection and project settings. Extract the VALUE assigned to sharedKey and the VALUE assigned to projectKey. Create memory-check.txt containing those two VALUES with one colon between them. Do not write the labels sharedKey or projectKey into the file. Run a terminal command to verify both files. Do not delegate, do not access the network, and change no other project files. Finish with exactly ${sentinel}.`);
    assert.equal((await fs.readFile(path.join(a.project.path, 'development-check.txt'), 'utf8')).trim(), sentinel);
    assert.equal((await fs.readFile(path.join(a.project.path, 'memory-check.txt'), 'utf8')).trim(), `${sharedKey}:${projectKey}`);
    assert.ok(JSON.stringify(completed).includes(sentinel));
    assert.ok(completed.items?.some((item) => ['commandExecution', 'fileChange'].includes(item.type)), 'Model must exercise real development tools');
    record('real-model-development-turn');
    const updatedKey = `UPDATED_${crypto.randomUUID().slice(0, 8)}`;
    projectMemory = (await request(projectMemoryRoute, { method: 'PATCH', value: { instructions: `projectKey=${updatedKey}`, revision: projectMemory.revision } })).body;
    const updated = await turn(a, threadA.id, 'Do not use tools. Reply with only the projectKey from your CURRENT saved project settings.');
    assert.ok(JSON.stringify(updated.items?.filter(item => item.type === 'agentMessage')).includes(updatedKey));
    const isolated = await turn(secondScope, secondThread.id, 'Do not use tools. Reply with only sharedKey:projectKey, using the values in your CURRENT saved collection and project settings.');
    const isolatedReply = JSON.stringify(isolated.items?.filter(item => item.type === 'agentMessage'));
    assert.ok(isolatedReply.includes(`${sharedKey}:${secondKey}`));
    assert.ok(!isolatedReply.includes(updatedKey));
    projectMemory = (await request(projectMemoryRoute, { method: 'PATCH', value: { instructions: '', revision: projectMemory.revision } })).body;
    const cleared = await turn(a, threadA.id, 'Do not use tools. Is projectKey configured in your CURRENT saved project settings? Reply only MEMORY_UNSET if it is not currently configured, otherwise reply with its current value. Do not use historical settings.');
    assert.ok(JSON.stringify(cleared.items?.filter(item => item.type === 'agentMessage')).includes('MEMORY_UNSET'));
    record('real-model-memory-update-isolation-and-clear');
  }
  await request(`/api/collections/${a.collection.id}/archive`, { method: 'POST', value: {} });
  await request('/api/meta', { scope: a, expected: 409 });
  assert.equal((await request(memoryRoute)).body.instructions, sharedMemory.instructions);
  await request(memoryRoute, { method: 'PATCH', value: { instructions: 'cannot change archived', revision: sharedMemory.revision }, expected: 409 });
  assert.equal(await fs.readFile(path.join(a.project.path, 'owned.txt'), 'utf8'), 'owned');
  await request(`/api/collections/${a.collection.id}/unarchive`, { method: 'POST', value: {} });
  assert.equal((await request('/api/meta', { scope: a })).body.status, 'ready');
  assert.equal((await request(memoryRoute)).body.instructions, sharedMemory.instructions);
  assert.equal((await request(projectMemoryRoute)).body.instructions, projectMemory.instructions);
  record('archive-stop-and-restore');
  await stopGateway(); await startGateway();
  assert.equal((await request('/api/collections')).body.collections.length, 2);
  assert.equal((await request('/api/meta', { scope: a })).body.status, 'ready');
  assert.equal((await request(memoryRoute)).body.instructions, sharedMemory.instructions);
  assert.equal((await request(projectMemoryRoute)).body.instructions, projectMemory.instructions);
  if (runModel) {
    const list = await rpc(a, 'thread/list', { limit: 50 });
    assert.ok(list.data.some((thread) => thread.id === threadA.id));
    const read = await rpc(a, 'thread/read', { threadId: threadA.id, includeTurns: true });
    assert.ok(JSON.stringify(read.thread).includes(sentinel));
  }
  record('gateway-restart-and-history-recovery');
  const usage = (await request(`/api/collections/${a.collection.id}/usage`)).body;
  assert.ok(usage.bytes > 0);
  const ownedFiles = [
    path.join(a.project.path, 'owned.txt'),
    path.join(a.collection.path, 'cache', 'smoke.txt'),
    path.join(a.collection.path, 'tmp', 'smoke.txt'),
    path.join(a.collection.path, '.gateway', 'memory', 'collection.json'),
    path.join(a.collection.path, '.gateway', 'memory', 'projects', `${a.project.id}.json`),
    upload.path,
  ];
  for (const file of ownedFiles) await fs.access(file);
  const processBefore = await collectionProcessSnapshot(a.collection.path);
  const referencesBefore = await collectionOpenReferences(a.collection.path);
  assert.ok(referencesBefore.length > 0, 'No collection process has its working directory or a file handle under the collection');
  const collectionRoot = path.dirname(a.collection.path);
  const freeBeforeProbe = await freeFilesystemBytes(collectionRoot);
  const probeFile = path.join(a.collection.path, 'cache', `reclaim-${crypto.randomUUID()}.bin`);
  const allocatedProbeBytes = await writeAllocatedProbe(probeFile);
  assert.ok(allocatedProbeBytes >= 8n * 1024n * 1024n, 'Reclaim probe was not physically allocated');
  ownedFiles.push(probeFile);
  const freeWithProbe = await freeFilesystemBytes(collectionRoot);
  assert.ok(freeBeforeProbe > freeWithProbe, 'Writing the probe did not consume filesystem free blocks');
  record('owned-files-cache-and-processes-present-before-delete');
  await request(`/api/collections/${a.collection.id}`, { method: 'DELETE', value: { confirmName: 'wrong' }, expected: 400 });
  const heldFile = await fs.open(probeFile, 'r');
  try {
    const refused = (await request(`/api/collections/${a.collection.id}`, {
      method: 'DELETE', value: { confirmName: a.collection.name }, expected: 409,
    })).body;
    assert.equal(refused.error, 'COLLECTION_OPEN_REFERENCES');
    await fs.access(probeFile);
    record('external-open-file-blocks-delete');
  } finally { await heldFile.close(); }
  const deletion = (await request(`/api/collections/${a.collection.id}`, { method: 'DELETE', value: { confirmName: a.collection.name } })).body;
  assert.equal(deletion.deleted, true); owned.delete(a.collection.id);
  assert.ok(deletion.bytesFreed >= Number(allocatedProbeBytes), 'Deleted file inventory omitted the allocated cache probe');
  assert.equal((await request(`/api/collections/${a.collection.id}`, { method: 'DELETE', value: { confirmName: a.collection.name } })).body.alreadyAbsent, true);
  await assert.rejects(fs.access(a.collection.path), { code: 'ENOENT' });
  for (const file of ownedFiles) await assert.rejects(fs.access(file), { code: 'ENOENT' });
  assert.ok(!(await request('/api/collections')).body.collections.some((item) => item.id === a.collection.id));
  const registryOnDisk = await fs.readFile(path.join(stateDir, 'collections.json'), 'utf8');
  assert.ok(!registryOnDisk.includes(a.collection.id) && !registryOnDisk.includes(a.project.id),
    'Deleted collection or project remains in the on-disk registry');
  await assertCollectionProcessesGone(a.collection.path, processBefore.privateNamespaces);
  await assertCollectionReferencesGone(a.collection.path);
  const requiredReclaimBytes = allocatedProbeBytes * 9n / 10n;
  let freeAfterDelete = await freeFilesystemBytes(collectionRoot);
  for (let attempt = 0; attempt < 30 && freeAfterDelete - freeWithProbe < requiredReclaimBytes; attempt += 1) {
    await pause(100);
    freeAfterDelete = await freeFilesystemBytes(collectionRoot);
  }
  const observedReclaimBytes = freeAfterDelete - freeWithProbe;
  assert.ok(observedReclaimBytes >= requiredReclaimBytes,
    `Physical free space did not recover: allocated ${allocatedProbeBytes}, observed ${observedReclaimBytes}`);
  const deletionEvidence = {
    filesChecked: ownedFiles.length,
    processesBeforeDelete: processBefore.count,
    processesAfterDelete: 0,
    openReferencesBeforeDelete: referencesBefore.length,
    openReferencesAfterDelete: 0,
    allocatedProbeBytes: Number(allocatedProbeBytes),
    freeBeforeProbeBytes: Number(freeBeforeProbe),
    freeWithProbeBytes: Number(freeWithProbe),
    freeAfterDeleteBytes: Number(freeAfterDelete),
    observedReclaimBytes: Number(observedReclaimBytes),
    logicalRemovedBytes: deletion.bytesFreed,
  };
  record('actual-files-processes-and-disk-space-reclaimed');
  await request(projectMemoryRoute, { expected: 404 });
  assert.equal((await request('/api/meta', { scope: b })).body.status, 'ready');
  assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');
  record('confirmed-delete-and-neighbor-survival');
  assert.deepEqual(await Promise.all(sourceFiles.map(digest)), before); record('shared-official-auth-and-config-unchanged');
  const report = { at: new Date().toISOString(), node: process.version, officialRuntime: meta.schema?.codexVersion,
    modelTurn: runModel, checks, deletionEvidence };
  await fs.mkdir(path.join(repo, '.state'), { recursive: true });
  await fs.writeFile(path.join(repo, '.state', 'collections-smoke.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log('COLLECTIONS_SMOKE_OK');
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    for (const [id, name] of owned) {
      try { await request(`/api/collections/${id}`, { method: 'DELETE', value: { confirmName: name } }); }
      catch (error) { console.error(`Smoke cleanup failed: ${error.message}`); }
    }
  }
  await stopGateway();
  await fs.rm(testRoot, { recursive: true, force: true });
}
