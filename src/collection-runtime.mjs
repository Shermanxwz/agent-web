import fs from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { CodexAppServer, sanitizedCodexEnv } from './codex-client.mjs';
import { mcpDisabledConfigArgs, readCodexMcpServers } from './mcp-servers.mjs';
import { OwnerAuth } from './owner-auth.mjs';

const DEFAULT_BWRAP = process.env.CWEB_BWRAP_BIN || 'bwrap';
const DEFAULT_CODEX = process.env.CWEB_CODEX_BIN || 'codex';
const COLLECTION_ID = /^c-[A-Za-z0-9][A-Za-z0-9._-]*$/;
const INTERNAL_CONFIG_KEYS = new Set(['sqlite_home', 'log_dir']);
const CAPABILITY_CACHE = new Map();

function runtimeError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function executablePath(command) {
  if (!command || path.isAbsolute(command)) return command || '';
  const searchPath = process.env.PATH || '';
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* continue */ }
  }
  return command;
}

function probeBubblewrap(bwrapBin = DEFAULT_BWRAP) {
  const executable = executablePath(bwrapBin);
  try {
    const result = spawnSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sanitizedCodexEnv(),
    });
    if (result.error || result.status !== 0) {
      return {
        available: false,
        executable,
        version: '',
        reason: result.error?.code || (result.stderr || `exit:${result.status}`).trim(),
      };
    }
    const version = String(result.stdout || result.stderr || '').trim();
    if (!/\bbubblewrap\b/i.test(version)) {
      return { available: false, executable, version, reason: 'configured isolation backend is not bubblewrap' };
    }
    const namespace = spawnSync(executable, [
      '--unshare-user', '--disable-userns', '--unshare-pid', '--die-with-parent', '--new-session',
      '--cap-drop', 'ALL', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev',
      '--tmpfs', '/tmp', '--tmpfs', '/run', '--', '/usr/bin/true',
    ], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sanitizedCodexEnv(),
    });
    if (namespace.error || namespace.status !== 0) {
      return {
        available: false,
        executable,
        version,
        reason: namespace.error?.code || String(namespace.stderr || `namespace exit:${namespace.status}`).trim(),
      };
    }
    return { available: true, executable, version, reason: '' };
  } catch (error) {
    return { available: false, executable, version: '', reason: error.code || error.message };
  }
}

/**
 * Report whether this host can create the collection isolation used below.
 * This is deliberately a synchronous capability check so a host can cache it
 * before it starts wiring collection routes. It never falls back to a direct
 * Codex process when bubblewrap is unavailable.
 */
export function getCapabilities({ bwrapBin = DEFAULT_BWRAP } = {}) {
  const cacheKey = String(bwrapBin);
  const cached = CAPABILITY_CACHE.get(cacheKey);
  const bwrap = cached || probeBubblewrap(bwrapBin);
  if (!cached) CAPABILITY_CACHE.set(cacheKey, bwrap);
  const available = Boolean(bwrap.available);
  return Object.freeze({
    available,
    supported: available,
    isolated: available,
    backend: available ? 'bubblewrap' : null,
    bwrap,
    // Network stays shared so the official runtime can reach its provider.
    // /run and the temporary directory are private, which hides the common
    // host UNIX socket locations. Loopback TCP services remain reachable.
    network: 'shared',
    writableScope: 'collection',
    features: Object.freeze({
      readOnlyHostRoot: true,
      privateProc: true,
      privateDev: true,
      privateTmp: true,
      privateRun: true,
      unsharePid: true,
      dieWithParent: true,
      newSession: true,
      capabilitiesDropped: true,
      userNamespacesDisabledAfterSetup: true,
    }),
    reason: available ? '' : `bubblewrap is unavailable: ${bwrap.reason || 'unknown error'}`,
    message: available ? '' : `bubblewrap is unavailable: ${bwrap.reason || 'unknown error'}`,
  });
}

function collectionInputs(collection) {
  if (!collection || typeof collection !== 'object') {
    throw runtimeError('COLLECTION_INVALID', 'A collection record is required');
  }
  const existingPath = collection.path || collection.directory || collection.dir || '';
  let root = collection.root || collection.rootDir || collection.storageRoot || collection.parentDir || '';
  let id = collection.id || collection.uuid || collection.collectionId || '';
  if (!root && existingPath) {
    root = path.dirname(existingPath);
    id = id || path.basename(existingPath);
  }
  if (!root || !id) {
    throw runtimeError('COLLECTION_INVALID', 'Collection root and id are required');
  }
  let directoryName = String(id);
  if (!directoryName.startsWith('c-')) directoryName = `c-${directoryName}`;
  if (!COLLECTION_ID.test(directoryName)) {
    throw runtimeError('COLLECTION_INVALID', 'Collection id contains unsafe path characters');
  }
  const rootPath = path.resolve(String(root));
  const collectionPath = path.resolve(rootPath, directoryName);
  if (existingPath && path.resolve(String(existingPath)) !== collectionPath) {
    throw runtimeError('COLLECTION_INVALID', 'Collection path does not match collection root and id');
  }
  const relative = path.relative(rootPath, collectionPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw runtimeError('COLLECTION_INVALID', 'Collection directory must be below its root');
  }
  return { rootPath, collectionPath, id: directoryName };
}

async function ensureDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

async function ensureDirectoryWithinRoot(directory, root) {
  const target = path.resolve(directory);
  const boundary = path.resolve(root);
  if (!pathInside(boundary, target)) {
    throw runtimeError('COLLECTION_INVALID', 'Collection runtime path escaped the collection root');
  }
  const relative = path.relative(boundary, target);
  let current = boundary;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const item = await fs.promises.lstat(current);
      if (item.isSymbolicLink() || !item.isDirectory()) {
        throw runtimeError('COLLECTION_INVALID', `Collection runtime path is not a real directory: ${current}`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await mkdir(current, { mode: 0o700 });
      const item = await fs.promises.lstat(current);
      if (item.isSymbolicLink() || !item.isDirectory()) {
        throw runtimeError('COLLECTION_INVALID', `Collection runtime path could not be created safely: ${current}`);
      }
    }
  }
}

async function ensureRegularTarget(file) {
  try {
    const item = await fs.promises.lstat(file);
    if (item.isSymbolicLink() || item.isDirectory()) {
      throw runtimeError('COLLECTION_INVALID', `Collection runtime target is not a regular file: ${file}`);
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      await writeFile(file, '', { mode: 0o600, flag: 'wx' });
      return;
    }
    throw error;
  }
}

async function existingRegularFile(file) {
  try {
    const item = await stat(file);
    return item.isFile() ? file : '';
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function tomlValue(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (value === null) return '""';
  return JSON.stringify(value);
}

function pathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function resolveCwd(projects, collectionRoot, requested) {
  if (!requested) return projects;
  const candidate = path.isAbsolute(String(requested))
    ? path.resolve(String(requested))
    : path.resolve(projects, String(requested));
  if (!pathInside(collectionRoot, candidate)) {
    throw runtimeError('COLLECTION_CWD_OUTSIDE', 'Codex working directory must be inside the collection');
  }
  return candidate;
}

function cacheEnvironment(paths, base) {
  const nodeBinDir = path.dirname(process.execPath);
  const inheritedPath = String(base.PATH || '');
  const pathEntries = inheritedPath.split(path.delimiter).filter(Boolean);
  const runtimePath = pathEntries.includes(nodeBinDir)
    ? inheritedPath
    : [nodeBinDir, inheritedPath].filter(Boolean).join(path.delimiter);
  return {
    ...base,
    PATH: runtimePath,
    HOME: paths.home,
    CODEX_HOME: paths.codexHome,
    CODEX_SQLITE_HOME: paths.sqliteHome,
    CODEX_LOG_DIR: paths.logs,
    // The collection may live on SSHFS or another remote mount. Codex creates
    // transient files during startup. Keep them on the private tmpfs rather
    // than the project FS; CODEX_HOME/tmp needs a separate mount below too.
    TMPDIR: '/tmp',
    TMP: '/tmp',
    TEMP: '/tmp',
    XDG_CONFIG_HOME: paths.configHome,
    XDG_CACHE_HOME: paths.cache,
    XDG_DATA_HOME: paths.dataHome,
    XDG_STATE_HOME: paths.stateHome,
    XDG_RUNTIME_DIR: paths.run,
    NPM_CONFIG_CACHE: paths.npmCache,
    npm_config_cache: paths.npmCache,
    NPM_CONFIG_PREFIX: paths.npmPrefix,
    npm_config_prefix: paths.npmPrefix,
    PIP_CACHE_DIR: paths.pipCache,
    CARGO_HOME: paths.cargoHome,
    CARGO_TARGET_DIR: paths.cargoTarget,
    RUSTUP_HOME: paths.rustupHome,
    GOPATH: paths.goPath,
    GOMODCACHE: paths.goModCache,
    GOCACHE: paths.goCache,
    UV_CACHE_DIR: paths.uvCache,
    YARN_CACHE_FOLDER: paths.yarnCache,
    PNPM_HOME: paths.pnpmHome,
    BUN_INSTALL: paths.bunInstall,
    COMPOSER_CACHE_DIR: paths.composerCache,
    PYTHONUSERBASE: paths.pythonUserBase,
  };
}

function buildCodexArgs(codexOptions, paths, mcpArgs = []) {
  const supplied = codexOptions.extraArgs || codexOptions.args || [];
  if (!Array.isArray(supplied) || supplied.some((value) => typeof value !== 'string')) {
    throw runtimeError('COLLECTION_OPTIONS_INVALID', 'codexOptions.extraArgs must be an array of strings');
  }
  if (supplied.some((value) => value === '--listen' || value === '--stdio' || value.startsWith('stdio://'))) {
    throw runtimeError('COLLECTION_OPTIONS_INVALID', 'Collection runtimes only support the official stdio transport');
  }
  const config = codexOptions.config && typeof codexOptions.config === 'object' ? codexOptions.config : {};
  const configArgs = [];
  for (const [key, value] of Object.entries(config)) {
    if (!key || INTERNAL_CONFIG_KEYS.has(key)) continue;
    configArgs.push('-c', `${key}=${tomlValue(value)}`);
  }
  // These overrides are appended last so a shared config.toml cannot send
  // session state or logs back to the host. User supplied values for these
  // keys are intentionally ignored rather than silently weakening isolation.
  configArgs.push('-c', `sqlite_home=${tomlString(paths.sqliteHome)}`);
  configArgs.push('-c', `log_dir=${tomlString(paths.logs)}`);
  // MCP disables come after every other override, so no earlier setting can
  // re-enable a server that this collection did not choose.
  configArgs.push(...mcpArgs);
  return ['app-server', ...supplied, ...configArgs, '--listen', 'stdio://'];
}

function bwrapArgs({ bwrap, paths, cwd, codexBin, codexArgs, readOnlyFiles, readOnlyDirectories = [], resolverPath = '' }) {
  const args = [
    '--unshare-user',
    '--disable-userns',
    '--unshare-pid',
    '--die-with-parent',
    '--new-session',
    '--cap-drop', 'ALL',
    '--ro-bind', '/', '/',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    '--tmpfs', '/run',
    // This bind is deliberately after /tmp and /run. A user may choose a
    // collection root below either directory; the collection must remain
    // writable while the rest of the mount stays private.
    '--bind', paths.root, paths.root,
    // Gateway-owned memory and diagnostics do not belong in the developer
    // namespace. The host still writes the real directory; the child sees
    // only a disposable empty mount at the same path.
    '--tmpfs', paths.gateway,
    // Codex helper executables live under CODEX_HOME/tmp, not TMPDIR. SSHFS
    // symlink creation and stale-alias cleanup can exhaust initialize's RPC
    // deadline here. Only this disposable directory is private; sessions,
    // SQLite, config, and other collection state retain their existing paths.
    '--tmpfs', paths.codexTmp,
  ];
  if (resolverPath) {
    // /etc/resolv.conf can point into /run/systemd/resolve. Keep /run private,
    // but expose only that resolver file so the shared network can use DNS.
    let parent = '/run';
    for (const segment of path.relative('/run', path.dirname(resolverPath)).split(path.sep).filter(Boolean)) {
      parent = path.join(parent, segment);
      args.push('--dir', parent);
    }
    args.push('--ro-bind', resolverPath, resolverPath);
  }
  for (const [source, target] of readOnlyDirectories) args.push('--ro-bind', source, target);
  for (const [source, target] of readOnlyFiles) args.push('--ro-bind', source, target);
  args.push('--chdir', cwd, '--', codexBin, ...codexArgs);
  return { command: bwrap, args };
}

async function privateRunResolverPath() {
  let resolver;
  try { resolver = await fs.promises.realpath('/etc/resolv.conf'); }
  catch (error) { if (error?.code === 'ENOENT') return ''; throw error; }
  if (resolver === '/run' || !pathInside('/run', resolver)) return '';
  if (!await existingRegularFile(resolver)) {
    throw runtimeError('COLLECTION_DNS_UNAVAILABLE', 'Host resolver target is not a regular file');
  }
  return resolver;
}

function hiddenByPrivateMount(file) {
  return file === '/tmp' || file.startsWith('/tmp/') || file === '/run' || file.startsWith('/run/');
}

async function verifySandbox(spec, environment) {
  const separator = spec.args.indexOf('--');
  const probeArgs = separator < 0
    ? [...spec.args, '--', '/usr/bin/true']
    : [...spec.args.slice(0, separator), '--', '/usr/bin/true'];
  const result = spawnSync(spec.command, probeArgs, {
    cwd: environment.cwd,
    env: environment.env,
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.code || String(result.stderr || '').trim() || `exit:${result.status}`;
    throw runtimeError('COLLECTION_ISOLATION_UNAVAILABLE', `Bubblewrap isolation probe failed: ${detail}`, result.error);
  }
}

/**
 * Create a Codex App Server whose stdio child is always launched inside a
 * collection-owned bubblewrap namespace. The returned client is lazy: callers
 * can wire events first and call start/request afterwards.
 */
export async function createCollectionRuntime({
  collection,
  codexOptions = {},
  sourceCodexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  bwrapBin = DEFAULT_BWRAP,
  ownerAuth = null,
} = {}) {
  const inputs = collectionInputs(collection);
  const capabilities = getCapabilities({ bwrapBin });
  if (!capabilities.available) {
    throw runtimeError('COLLECTION_RUNTIME_UNAVAILABLE', capabilities.reason);
  }
  await ensureDirectory(inputs.rootPath);
  try {
    const existing = await fs.promises.lstat(inputs.collectionPath);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw runtimeError('COLLECTION_INVALID', 'Collection directory must be a real directory');
    }
  } catch (error) {
    if (error?.code === 'ENOENT') await ensureDirectory(inputs.collectionPath);
    else throw error;
  }
  const root = inputs.collectionPath;
  const sharedRustupHome = process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup');
  // Keep the environment path collection-owned while exposing an existing
  // shared toolchain read-only at that path. A host without one gets a normal
  // collection-owned directory where an explicit rustup install can report a
  // contained write failure instead of touching the host.
  const rustupHome = path.join(root, 'cache', 'rustup');
  const paths = {
    root,
    projects: path.join(root, 'projects'),
    home: path.join(root, 'home'),
    codexHome: path.join(root, 'home', '.codex'),
    codexTmp: path.join(root, 'home', '.codex', 'tmp'),
    cache: path.join(root, 'cache'),
    tmp: path.join(root, 'tmp'),
    run: path.join(root, 'run'),
    gateway: path.join(root, '.gateway'),
    logs: path.join(root, 'logs'),
    configHome: path.join(root, 'home', '.config'),
    dataHome: path.join(root, 'home', '.local', 'share'),
    stateHome: path.join(root, 'home', '.local', 'state'),
    sqliteHome: path.join(root, 'home', '.codex', 'sqlite'),
    npmCache: path.join(root, 'cache', 'npm'),
    npmPrefix: path.join(root, 'cache', 'npm-global'),
    pipCache: path.join(root, 'cache', 'pip'),
    cargoHome: path.join(root, 'cache', 'cargo'),
    cargoTarget: path.join(root, 'cache', 'cargo-target'),
    rustupHome,
    goPath: path.join(root, 'cache', 'go'),
    goModCache: path.join(root, 'cache', 'go', 'pkg', 'mod'),
    goCache: path.join(root, 'cache', 'go-build'),
    uvCache: path.join(root, 'cache', 'uv'),
    yarnCache: path.join(root, 'cache', 'yarn'),
    pnpmHome: path.join(root, 'cache', 'pnpm'),
    bunInstall: path.join(root, 'cache', 'bun'),
    composerCache: path.join(root, 'cache', 'composer'),
    pythonUserBase: path.join(root, 'home', '.local'),
  };
  for (const directory of new Set(Object.values(paths))) {
    if (pathInside(root, directory)) await ensureDirectoryWithinRoot(directory, root);
  }

  const sourceHome = path.resolve(String(sourceCodexHome || ''));
  if (!sourceHome) throw runtimeError('COLLECTION_AUTH_INVALID', 'sourceCodexHome is empty');
  const readOnlyFiles = [];
  const readOnlyDirectories = [];
  try {
    const rustupStat = await fs.promises.lstat(sharedRustupHome);
    if (rustupStat.isDirectory() && !pathInside(root, path.resolve(sharedRustupHome))) {
      readOnlyDirectories.push([path.resolve(sharedRustupHome), paths.rustupHome]);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  // The owner's auth.json is never bound into a collection: a bind pins the
  // old inode after the owner's Codex refreshes, and a collection that rotates
  // the token could not save it. OwnerAuth writes a private copy instead.
  const configSource = await existingRegularFile(path.join(sourceHome, 'config.toml'));
  if (configSource) {
    if (pathInside(root, path.resolve(configSource))) {
      throw runtimeError('COLLECTION_AUTH_INVALID', 'config.toml source must be outside the collection');
    }
    const target = path.join(paths.codexHome, 'config.toml');
    await ensureRegularTarget(target);
    if (path.resolve(configSource) === path.resolve(target)) {
      throw runtimeError('COLLECTION_AUTH_INVALID', 'config.toml source must be outside the collection');
    }
    readOnlyFiles.push([configSource, target]);
  }

  const baseEnvironment = sanitizedCodexEnv({
    ...process.env,
    ...(codexOptions.env && typeof codexOptions.env === 'object' ? codexOptions.env : {}),
  });
  const env = cacheEnvironment(paths, baseEnvironment);
  const cwd = resolveCwd(paths.projects, root, codexOptions.cwd);
  const codexBin = codexOptions.codexBin || DEFAULT_CODEX;
  if (path.isAbsolute(String(codexBin)) && hiddenByPrivateMount(path.resolve(String(codexBin)))) {
    const codexFile = await existingRegularFile(path.resolve(String(codexBin)));
    if (!codexFile) throw runtimeError('COLLECTION_CODEX_INVALID', 'Configured Codex executable does not exist');
    readOnlyFiles.push([codexFile, codexFile]);
  }
  // A record with an explicit choice starts only the servers it chose. If the
  // host cannot list its servers, the choice cannot be enforced, so the
  // runtime refuses to start rather than inheriting every server.
  let mcpArgs = [];
  if (Array.isArray(collection.mcpServers)) {
    let available;
    try { available = await readCodexMcpServers({ codexBin, codexHome: sourceHome }); }
    catch (error) { throw Object.assign(runtimeError('COLLECTION_MCP_UNAVAILABLE', '无法确认这台主机的 MCP 服务器，集合未启动。', error), { status: 503 }); }
    mcpArgs = mcpDisabledConfigArgs(available.map((server) => server.name), collection.mcpServers);
  }
  const codexArgs = buildCodexArgs(codexOptions, paths, mcpArgs);
  const resolverPath = await privateRunResolverPath();
  const launch = bwrapArgs({
    bwrap: capabilities.bwrap.executable || bwrapBin,
    paths,
    cwd,
    codexBin,
    codexArgs,
    readOnlyFiles,
    readOnlyDirectories,
    resolverPath,
  });
  const launchEnvironment = { cwd, env };
  await verifySandbox(launch, launchEnvironment);

  const clientOptions = { ...codexOptions };
  for (const key of ['codexBin', 'cwd', 'env', 'args', 'extraArgs', 'config', 'launch', 'transport', 'serverUrl']) {
    delete clientOptions[key];
  }
  const client = new CodexAppServer({
    // Persistent collection state may be on a high-latency remote mount.
    // Give its bounded cold start time to finish instead of restarting every
    // 30 seconds while SQLite and the configuration tree are still loading.
    initializeTimeoutMs: 120_000,
    ...clientOptions,
    codexBin,
    cwd,
    transport: 'stdio',
    env,
    launch,
    stderrPath: path.join(paths.gateway, 'runtime.stderr.log'),
  });
  // Keep runtime metadata available to the collection host without making it
  // part of the protocol or serializing secrets into logs/events.
  const releaseOwnerAuth = await (ownerAuth || new OwnerAuth({ sourceCodexHome: sourceHome, codexBin })).attach(path.join(paths.codexHome, 'auth.json'));
  Object.defineProperties(client, {
    collectionRuntime: { value: Object.freeze({ id: inputs.id, paths: Object.freeze(paths), capabilities, launch: Object.freeze({ command: launch.command, args: [...launch.args] }) }), enumerable: false },
    collectionPaths: { value: Object.freeze(paths), enumerable: false },
    collectionCapabilities: { value: capabilities, enumerable: false },
    releaseOwnerAuth: { value: releaseOwnerAuth, enumerable: false },
  });
  return client;
}
