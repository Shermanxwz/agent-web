import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { sanitizedCodexEnv } from './codex-client.mjs';

const execFileAsync = promisify(execFile);
const LIST_TIMEOUT_MS = 10_000;
const NAME_LIMIT = 100;

function failure(code, message, status = 503) {
  return Object.assign(new Error(message), { code, status });
}

function transportType(transport) {
  const type = typeof transport === 'string' ? transport : transport?.type;
  return typeof type === 'string' && type ? type.slice(0, 32) : 'unknown';
}

// Expose a route category only. Never send a URL, command or credential
// to a browser to decide where a configured server runs.
function connectionKind(transport) {
  if (transportType(transport) === 'stdio') return 'process';
  try {
    const url = new URL(transport?.url);
    if (!['http:', 'https:'].includes(url.protocol)) return 'unknown';
    return /^(?:localhost\.?|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(url.hostname) ? 'loopback' : 'network';
  } catch { return 'unknown'; }
}

// Every configured server name, without display limits. The collection runtime
// must disable each name it was not given, so an unusable entry is a failure
// rather than a silently skipped server.
export async function readCodexMcpServers({ codexBin = 'codex', codexHome, describeConnection = false, timeoutMs = LIST_TIMEOUT_MS } = {}) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(codexBin, ['mcp', 'list', '--json'], {
      env: { ...sanitizedCodexEnv(), CODEX_HOME: codexHome },
      timeout: timeoutMs,
      maxBuffer: Infinity, // The local CLI returns the entire server catalog in one JSON document.
      windowsHide: true,
    }));
  } catch {
    throw failure('MCP_SERVERS_UNAVAILABLE', '无法读取这台主机的 MCP 服务器列表。');
  }
  let entries = null;
  try { entries = JSON.parse(stdout); } catch { /* reported below */ }
  if (!Array.isArray(entries)) throw failure('MCP_SERVERS_UNAVAILABLE', '这台主机的 MCP 服务器列表格式无效。');
  const seen = new Set();
  const servers = [];
  for (const entry of entries) {
    const name = typeof entry?.name === 'string' ? entry.name : '';
    if (!name) throw failure('MCP_SERVERS_UNAVAILABLE', '这台主机的 MCP 服务器列表包含无法识别的名称。');
    if (seen.has(name)) continue;
    seen.add(name);
    // URLs, headers, commands and environment values are dropped here.
    servers.push({ name, kind: 'config', transport: { type: transportType(entry.transport) },
      ...(describeConnection ? { connection: connectionKind(entry.transport), enabled: entry.enabled !== false } : {}) });
  }
  return servers;
}

// The display list for the create and edit dialogs. It may drop names longer
// than a user can choose. The runtime always reads the unfiltered inventory.
export async function listCodexMcpServers(options) {
  const servers = await readCodexMcpServers(options);
  return servers.filter((server) => server.name.length <= NAME_LIMIT);
}

function tomlKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

// Returns flat `-c key=value` pairs that disable every server in `available`
// that the collection did not choose. Callers append them last so nothing earlier can
// re-enable them.
export function mcpDisabledConfigArgs(available, chosen) {
  const allowed = new Set(chosen);
  return available
    .filter((name) => !allowed.has(name))
    .flatMap((name) => ['-c', `mcp_servers.${tomlKey(name)}.enabled=false`]);
}
