import { readFile, writeFile, mkdir, rename, lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { SHARED_MCP_NAME } from './shared-mcp.mjs';
const queues = new Map();
export const sharedMcpScript = fileURLToPath(new URL('./shared-mcp-stdio.mjs', import.meta.url));

// One credential-free entry is managed per engine. The scope and short-lived
// capability are inherited from each Web task, never written into this file.
export async function ensureSharedMcpConfig(file) {
  const previous = queues.get(file) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    let raw = '';
    try { if ((await lstat(file)).isSymbolicLink()) throw Error('Refusing symlinked shared MCP config'); raw = await readFile(file, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const document = raw.trim() ? JSON.parse(raw) : {};
    if (!document || typeof document !== 'object' || Array.isArray(document)
      || (document.mcpServers !== undefined && (!document.mcpServers || typeof document.mcpServers !== 'object' || Array.isArray(document.mcpServers)))) throw Error('Invalid engine MCP configuration; original preserved');
    const entry = { command: process.execPath, args: [sharedMcpScript] };
    const existing = document.mcpServers?.[SHARED_MCP_NAME];
    if (existing && JSON.stringify(existing) !== JSON.stringify(entry)) throw Error('The managed shared MCP name is already used by another configuration');
    if (existing) return;
    document.mcpServers = { ...document.mcpServers, [SHARED_MCP_NAME]: entry };
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      let current = ''; try { current = await readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (current !== raw) throw Error('Engine MCP configuration changed concurrently; please retry');
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
  });
  queues.set(file, next);
  try { return await next; } finally { if (queues.get(file) === next) queues.delete(file); }
}
