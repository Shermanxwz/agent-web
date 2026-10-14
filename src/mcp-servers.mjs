import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { sanitizedCodexEnv } from './codex-client.mjs';

const execFileAsync = promisify(execFile);
const LIST_TIMEOUT_MS = 10_000;
const LIST_MAX_BYTES = 1024 * 1024;
const MAX_SERVERS = 256;
const NAME_LIMIT = 100;

function failure(code, message, status = 503) {
  return Object.assign(new Error(message), { code, status });
}

function transportType(transport) {
  const type = typeof transport === 'string' ? transport : transport?.type;
  return typeof type === 'string' && type ? type.slice(0, 32) : 'unknown';
}

// Only the name, a fixed kind and the transport type leave this module. The
// CLI output also carries URLs, headers, commands and environment values; they
// are dropped here and never logged or echoed in an error message.
export async function listCodexMcpServers({ codexBin = 'codex', codexHome, timeoutMs = LIST_TIMEOUT_MS } = {}) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(codexBin, ['mcp', 'list', '--json'], {
      env: { ...sanitizedCodexEnv(), CODEX_HOME: codexHome },
      timeout: timeoutMs,
      maxBuffer: LIST_MAX_BYTES,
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
    if (!name || name.length > NAME_LIMIT || seen.has(name)) continue;
    seen.add(name);
    servers.push({ name, kind: 'config', transport: { type: transportType(entry.transport) } });
    if (servers.length >= MAX_SERVERS) break;
  }
  return servers;
}

function tomlKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

// Returns flat `-c key=value` pairs that disable every available server the
// collection did not choose. Callers append them last so nothing earlier can
// re-enable them.
export function mcpDisabledConfigArgs(available, chosen) {
  const allowed = new Set(chosen);
  return available
    .filter((name) => !allowed.has(name))
    .flatMap((name) => ['-c', `mcp_servers.${tomlKey(name)}.enabled=false`]);
}
