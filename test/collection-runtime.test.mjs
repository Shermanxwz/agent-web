import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServer } from '../src/codex-client.mjs';
import { createCollectionRuntime, getCapabilities } from '../src/collection-runtime.mjs';

const node = process.execPath;
const capabilities = getCapabilities();

function skipWithoutBubblewrap(t) {
  if (!capabilities.available) {
    t.skip(`bubblewrap isolation is unavailable: ${capabilities.reason}`);
    return true;
  }
  return false;
}

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-collection-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFakeCodex(root, { daemon = false, stderrBytes = 0, ignoreTerm = false } = {}) {
  const file = path.join(root, `fake-codex-${Math.random().toString(16).slice(2)}.mjs`);
  const script = `#!${node}
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    ${stderrBytes ? `process.stderr.write('x'.repeat(${stderrBytes}));` : ''}
    const result = {
      home: process.env.HOME,
      codexHome: process.env.CODEX_HOME,
      sqliteHome: process.env.CODEX_SQLITE_HOME,
      tmp: process.env.TMPDIR,
      xdgCache: process.env.XDG_CACHE_HOME,
      npmCache: process.env.NPM_CONFIG_CACHE,
      pipCache: process.env.PIP_CACHE_DIR,
      cargoHome: process.env.CARGO_HOME,
      goPath: process.env.GOPATH,
      uvCache: process.env.UV_CACHE_DIR,
      cwebSecretPresent: Boolean(process.env.CWEB_SECRET),
      resolverReadable: (() => { try { return fs.readFileSync('/etc/resolv.conf', 'utf8').trim().length > 0; } catch { return false; } })(),
    };
    if (process.env.MEMORY_TARGET) { try { result.memoryRead = fs.readFileSync(process.env.MEMORY_TARGET, 'utf8'); } catch (error) { result.memoryRead = error.code; } }
    if (process.env.PROBE_FILE) { try { fs.writeFileSync(process.env.PROBE_FILE, JSON.stringify(result)); } catch (error) { result.probeError = error.code; } }
    try {
      const aliasDir = process.env.CODEX_HOME + '/tmp/arg0';
      fs.mkdirSync(aliasDir, { recursive: true });
      fs.symlinkSync(process.execPath, aliasDir + '/probe-alias');
      result.privateCodexTmp = true;
    } catch (error) { result.privateCodexTmp = error.code; }
    if (process.env.PROJECT_FILE) { try { fs.writeFileSync(process.env.PROJECT_FILE, 'project-write'); } catch (error) { result.projectError = error.code; } }
    if (process.env.HOST_SENTINEL) { try { fs.writeFileSync(process.env.HOST_SENTINEL, 'host-write'); result.hostWrite = true; } catch (error) { result.hostWrite = error.code; } }
    if (process.env.AUTH_TARGET) { try { fs.appendFileSync(process.env.AUTH_TARGET, 'mutated'); result.authWrite = true; } catch (error) { result.authWrite = error.code; } }
    if (process.env.CONFIG_TARGET) { try { fs.appendFileSync(process.env.CONFIG_TARGET, 'mutated'); result.configWrite = true; } catch (error) { result.configWrite = error.code; } }
    if (process.env.PROBE_FILE) { try { fs.writeFileSync(process.env.PROBE_FILE, JSON.stringify(result)); } catch {} }
    ${daemon ? `const child = spawn(${JSON.stringify(node)}, ['-e', ${JSON.stringify("import fs from 'node:fs'; setInterval(() => fs.appendFileSync(process.env.DAEMON_HEARTBEAT_FILE, 'x'), 20);")}], { stdio: 'ignore' }); fs.writeFileSync(process.env.DAEMON_PID_FILE, String(child.pid));` : ''}
    console.log(JSON.stringify({ id: message.id, result: { platformOs: 'linux', clientCapabilities: message.params.capabilities } }));
    return;
  }
  if (message.method === 'initialized') return;
  if (message.id !== undefined) console.log(JSON.stringify({ id: message.id, result: { ok: true } }));
});
`;
  fs.writeFileSync(file, script, { mode: 0o700 });
  return file;
}

test('collection runtime reports real bubblewrap capability and refuses an unavailable backend', async (t) => {
  assert.equal(typeof capabilities.available, 'boolean');
  if (capabilities.available) {
    assert.equal(capabilities.backend, 'bubblewrap');
    assert.equal(capabilities.features.readOnlyHostRoot, true);
    assert.equal(capabilities.features.dieWithParent, true);
  }
  await assert.rejects(
    createCollectionRuntime({ collection: { root: os.tmpdir(), id: `missing-${Date.now()}` }, bwrapBin: '/definitely/not-a-bwrap' }),
    (error) => error.code === 'COLLECTION_RUNTIME_UNAVAILABLE',
  );
});

test('collection runtime launches the official stdio server with collection-owned state, read-only shared config and a private owner login copy', async (t) => {
  if (skipWithoutBubblewrap(t)) return;
  const root = makeRoot(t);
  const sourceHome = path.join(root, 'source-codex-home');
  fs.mkdirSync(sourceHome);
  const auth = path.join(sourceHome, 'auth.json');
  const config = path.join(sourceHome, 'config.toml');
  fs.writeFileSync(auth, '{"access_token":"test-token"}');
  fs.writeFileSync(config, 'sqlite_home = "/host/state"\nlog_dir = "/host/logs"\n');
  const collectionId = '123e4567-e89b-12d3-a456-426614174000';
  const collectionRoot = path.join(root, `c-${collectionId}`);
  const memoryFile = path.join(collectionRoot, '.gateway', 'memory', 'projects', 'private.json');
  fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
  fs.writeFileSync(memoryFile, 'project-private-memory', { mode: 0o600 });
  const hostSentinel = path.join('/var/tmp', `cweb-sentinel-${process.pid}-${Date.now()}`);
  fs.writeFileSync(hostSentinel, 'original');
  t.after(() => { try { fs.unlinkSync(hostSentinel); } catch {} });
  const fake = writeFakeCodex(root, { stderrBytes: 3 * 1024 * 1024 });
  const projectFile = path.join(collectionRoot, 'projects', 'created.txt');
  const probeFile = path.join(collectionRoot, 'projects', 'probe.json');
  const client = await createCollectionRuntime({
    collection: { root, id: collectionId },
    sourceCodexHome: sourceHome,
    codexOptions: {
      codexBin: fake,
      env: {
        CWEB_SECRET: 'must-not-enter-runtime',
        PROBE_FILE: probeFile,
        PROJECT_FILE: projectFile,
        HOST_SENTINEL: hostSentinel,
        AUTH_TARGET: path.join(collectionRoot, 'home', '.codex', 'auth.json'),
        CONFIG_TARGET: path.join(collectionRoot, 'home', '.codex', 'config.toml'),
        MEMORY_TARGET: memoryFile,
      },
    },
  });
  t.after(() => client.close());
  const initialize = await client.start();
  assert.equal(client.initializeTimeoutMs, 120_000);
  assert.equal(initialize.platformOs, 'linux');
  const paths = client.collectionPaths;
  assert.equal(fs.existsSync(paths.projects), true);
  assert.equal(fs.existsSync(paths.home), true);
  assert.equal(fs.existsSync(paths.codexHome), true);
  assert.equal(fs.existsSync(paths.cache), true);
  assert.equal(fs.existsSync(paths.tmp), true);
  const probe = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
  for (const key of ['home', 'codexHome', 'sqliteHome', 'xdgCache', 'npmCache', 'pipCache', 'cargoHome', 'goPath', 'uvCache']) {
    assert.equal(probe[key].startsWith(paths.root), true, `${key} escaped collection`);
  }
  assert.equal(probe.tmp, '/tmp', 'transient Codex files must use the private sandbox tmpfs');
  assert.equal(probe.privateCodexTmp, true);
  assert.equal(fs.existsSync(path.join(paths.codexTmp, 'arg0', 'probe-alias')), false,
    'startup helper aliases must not be written to the collection filesystem');
  assert.equal(probe.cwebSecretPresent, false);
  if (fs.realpathSync('/etc/resolv.conf').startsWith('/run/')) assert.equal(probe.resolverReadable, true);
  assert.equal(probe.memoryRead, 'ENOENT');
  assert.equal(probe.hostWrite, 'EROFS');
  assert.equal(probe.projectError, undefined);
  assert.equal(probe.authWrite, true, 'the collection login copy is writable inside the collection');
  assert.equal(probe.configWrite, 'EROFS');
  assert.equal(fs.readFileSync(projectFile, 'utf8'), 'project-write');
  assert.equal(fs.readFileSync(hostSentinel, 'utf8'), 'original');
  assert.equal(fs.readFileSync(auth, 'utf8'), '{"access_token":"test-token"}');
  assert.equal(fs.readFileSync(config, 'utf8'), 'sqlite_home = "/host/state"\nlog_dir = "/host/logs"\n');
  assert.equal(fs.readFileSync(memoryFile, 'utf8'), 'project-private-memory');
  const stderrPath = path.join(paths.gateway, 'runtime.stderr.log');
  assert.equal(fs.statSync(stderrPath).size <= 2 * 1024 * 1024, true);
  await client.closeAsync();
});

test('closeAsync tears down descendants in the collection pid namespace', async (t) => {
  if (skipWithoutBubblewrap(t)) return;
  const root = makeRoot(t);
  const collectionId = 'daemon-test';
  const collectionRoot = path.join(root, `c-${collectionId}`);
  const daemonPidFile = path.join(collectionRoot, 'projects', 'daemon.pid');
  const daemonHeartbeatFile = path.join(collectionRoot, 'projects', 'daemon.heartbeat');
  const fake = writeFakeCodex(root, { daemon: true });
  const client = await createCollectionRuntime({
    collection: { root, id: collectionId },
    codexOptions: { codexBin: fake, env: { DAEMON_PID_FILE: daemonPidFile, DAEMON_HEARTBEAT_FILE: daemonHeartbeatFile, PROBE_FILE: path.join(collectionRoot, 'projects', 'probe.json'), PROJECT_FILE: path.join(collectionRoot, 'projects', 'project.txt'), HOST_SENTINEL: '/var/tmp/cweb-unused', AUTH_TARGET: path.join(collectionRoot, 'home/.codex/auth.json'), CONFIG_TARGET: path.join(collectionRoot, 'home/.codex/config.toml') } },
  });
  await client.start();
  const daemonPid = Number(fs.readFileSync(daemonPidFile, 'utf8'));
  assert.equal(Number.isInteger(daemonPid) && daemonPid > 0, true);
  for (let attempt = 0; attempt < 20 && !fs.existsSync(daemonHeartbeatFile); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(fs.existsSync(daemonHeartbeatFile), true);
  await client.closeAsync();
  const heartbeatSize = fs.statSync(daemonHeartbeatFile).size;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(fs.statSync(daemonHeartbeatFile).size, heartbeatSize);
});

test('CodexAppServer closeAsync force-kills a stop-resistant child within its grace bound', async (t) => {
  const root = makeRoot(t);
  const fake = writeFakeCodex(root, { ignoreTerm: true });
  const client = new CodexAppServer({ codexBin: fake, cwd: root, closeGraceMs: 100, timeoutMs: 2_000 });
  t.after(() => client.close());
  await client.start();
  const started = Date.now();
  await client.closeAsync();
  assert.equal(Date.now() - started < 2_000, true);
});

// The argument assembly is under test, not the namespace itself. This stub
// satisfies the capability and sandbox probes, so these tests run on hosts
// whose bubblewrap is older than the runtime's flags.
function writeStubBwrap(root) {
  const file = path.join(root, `stub-bwrap-${Math.random().toString(16).slice(2)}`);
  fs.writeFileSync(file, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "bubblewrap 0.0-stub"; fi\nexit 0\n', { mode: 0o755 });
  return file;
}

function writeMcpListingCodex(root, { names = [], exitCode = null } = {}) {
  const file = path.join(root, `fake-mcp-codex-${Math.random().toString(16).slice(2)}`);
  const listing = JSON.stringify(names.map((name) => ({ name, transport: { type: 'stdio', command: 'SECRET-COMMAND' } })));
  const body = exitCode === null ? `printf '%s' '${listing}'` : `exit ${exitCode}`;
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

test('collection runtime starts only its chosen MCP servers and disables the rest after every other override', async (t) => {
  const root = makeRoot(t);
  const sourceHome = path.join(root, 'source-codex-home');
  fs.mkdirSync(sourceHome);
  const codexBin = writeMcpListingCodex(root, { names: ['alpha', 'beta', 'gamma.dot'] });
  const client = await createCollectionRuntime({
    collection: { root, id: '123e4567-e89b-12d3-a456-426614174111', mcpServers: ['beta'] },
    sourceCodexHome: sourceHome,
    bwrapBin: writeStubBwrap(root),
    codexOptions: { codexBin },
  });
  t.after(() => client.close());
  const args = client.collectionRuntime.launch.args;
  const listen = args.indexOf('--listen');
  assert.deepEqual(args.slice(listen - 4, listen), [
    '-c', 'mcp_servers.alpha.enabled=false',
    '-c', 'mcp_servers."gamma.dot".enabled=false',
  ]);
  assert.equal(args.filter((arg) => arg.startsWith('mcp_servers.')).length, 2);
  assert.equal(args.some((arg) => arg.includes('SECRET-COMMAND')), false);
});

test('collection runtime disables a 150-character server name and the 300th listed server when not chosen', async (t) => {
  const root = makeRoot(t);
  const sourceHome = path.join(root, 'source-codex-home');
  fs.mkdirSync(sourceHome);
  const longName = 'L'.repeat(150);
  const names = ['alpha', longName, ...Array.from({ length: 298 }, (_, index) => `srv-${index}`)];
  const client = await createCollectionRuntime({
    collection: { root, id: '123e4567-e89b-12d3-a456-426614174114', mcpServers: ['alpha'] },
    sourceCodexHome: sourceHome,
    bwrapBin: writeStubBwrap(root),
    codexOptions: { codexBin: writeMcpListingCodex(root, { names }) },
  });
  t.after(() => client.close());
  const args = client.collectionRuntime.launch.args;
  assert.equal(args.includes(`mcp_servers.${longName}.enabled=false`), true);
  assert.equal(args.includes('mcp_servers.srv-297.enabled=false'), true);
  assert.equal(args.filter((arg) => arg.startsWith('mcp_servers.')).length, names.length - 1);
});

test('collection runtime copies the owner login with a blank refresh token instead of binding it', async (t) => {
  const root = makeRoot(t);
  const sourceHome = path.join(root, 'source-codex-home');
  fs.mkdirSync(sourceHome);
  fs.writeFileSync(path.join(sourceHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'a', refresh_token: 'r' } }));
  const client = await createCollectionRuntime({
    collection: { root, id: '123e4567-e89b-12d3-a456-426614174115' },
    sourceCodexHome: sourceHome,
    bwrapBin: writeStubBwrap(root),
  });
  t.after(() => client.close());
  const copy = path.join(client.collectionPaths.codexHome, 'auth.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(copy, 'utf8')), { tokens: { access_token: 'a', refresh_token: '' } });
  assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  assert.equal(client.collectionRuntime.launch.args.some((arg) => arg.endsWith('/auth.json')), false);
  client.releaseOwnerAuth();
});

test('legacy collections keep today\'s MCP servers and a choice that cannot be listed never starts', async (t) => {
  const root = makeRoot(t);
  const sourceHome = path.join(root, 'source-codex-home');
  fs.mkdirSync(sourceHome);
  const bwrapBin = writeStubBwrap(root);
  const legacy = await createCollectionRuntime({
    collection: { root, id: '123e4567-e89b-12d3-a456-426614174112' },
    sourceCodexHome: sourceHome,
    bwrapBin,
    codexOptions: { codexBin: writeMcpListingCodex(root, { names: ['alpha'] }) },
  });
  t.after(() => legacy.close());
  assert.equal(legacy.collectionRuntime.launch.args.some((arg) => arg.includes('mcp_servers')), false);
  await assert.rejects(
    createCollectionRuntime({
      collection: { root, id: '123e4567-e89b-12d3-a456-426614174113', mcpServers: [] },
      sourceCodexHome: sourceHome,
      bwrapBin,
      codexOptions: { codexBin: writeMcpListingCodex(root, { exitCode: 3 }) },
    }),
    { code: 'COLLECTION_MCP_UNAVAILABLE' },
  );
});
