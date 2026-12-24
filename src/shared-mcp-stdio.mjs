// Managed stdio entry point. Account tokens are never present in this process.
import readline from 'node:readline';
const endpoint = process.env.CWEB_SHARED_MCP_URL;
const token = process.env.CWEB_SHARED_MCP_LEASE;
const standalone = process.argv.includes('--standalone') || process.env.CWEB_SHARED_MCP_STANDALONE === '1';
const connected = /^http:\/\/127\.0\.0\.1:\d+\/rpc$/.test(endpoint || '') && /^[a-f0-9]{64}$/.test(token || '');
if (standalone && !connected) {
  const { runStandaloneStdioMcp } = await import('./cweb-chatgpt-mcp.mjs');
  const scopeArg = process.argv.find(a => a.startsWith('--scope='));
  const scopeMode = scopeArg ? scopeArg.split('=')[1] : (process.argv.includes('--all') ? 'all' : (process.env.CWEB_CHATGPT_SCOPE || 'personal'));
  await runStandaloneStdioMcp({ scopeMode });
} else {
const input = readline.createInterface({ input: process.stdin });
const pending = new Set();
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
async function handle(line) {
  let message;
  try { message = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); }
  if (message?.id === undefined) return;
  try {
    if (Buffer.byteLength(line) > 8 * 1024 * 1024) throw Error('MCP request too large');
    if (!connected) {
      const results = { initialize: { protocolVersion: message.params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'Codex Web shared MCP (outside Web task)', version: '1.0.0' } },
        'tools/list': { tools: [] }, 'resources/list': { resources: [] }, 'resources/templates/list': { resourceTemplates: [] }, 'prompts/list': { prompts: [] }, ping: {}, 'server/discover': {} };
      if (!Object.hasOwn(results, message.method)) throw Error('共享 MCP 只在 Codex Web 启动的任务中可用。');
      return send({ jsonrpc: '2.0', id: message.id, result: results[message.method] });
    }
    const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(message), signal: AbortSignal.timeout(610_000), redirect: 'error' });
    if (!response.ok) throw Error(response.status === 403 ? '任务已结束，MCP 连接已失效。' : `共享 MCP 暂不可用（${response.status}）。`);
    send(await response.json());
  } catch (error) { send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message || 'MCP request failed' } }); }
}
input.on('line', line => { const task = handle(line); pending.add(task); void task.finally(() => pending.delete(task)); });
input.on('close', () => { void Promise.allSettled([...pending]).then(() => process.exit(0)); });
process.stdout.on('error', () => process.exit(0));
}
