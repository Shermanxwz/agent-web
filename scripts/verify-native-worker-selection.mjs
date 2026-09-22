// Opt-in upstream acceptance. Two tiny response-only delegations; no project
// access or development delegation. Uses the same turn builder as the Web UI.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { CodexAppServer } from '../src/codex-client.mjs';
import { buildOfficialWorkerMainTurnParams } from '../public/worker-integration.js';

if (!process.argv.includes('--run')) throw new Error('Paid upstream test: explicitly pass --run');
const client = new CodexAppServer({ transport: 'websocket', serverUrl: 'ws://127.0.0.1:43999', cwd: '/tmp', experimental: true });
const digest = async () => crypto.createHash('sha256').update(JSON.stringify((await client.request('config/read', { cwd: '/tmp', includeLayers: false })).config)).digest('hex');
const received = [];
client.on('notification', message => received.push(message));
const selected = [{ model: 'gpt-5.6-luna', effort: 'low' }, { model: 'gpt-5.5', effort: 'medium' }];
try {
  const before = await digest();
  const catalog = await client.request('model/list', {});
  for (const selection of selected) {
    const model = catalog.data.find(model => (model.model || model.id) === selection.model);
    assert.ok(model && model.supportedReasoningEfforts.some(item => (item.reasoningEffort || item) === selection.effort), 'selection must be in actual model/list');
  }
  for (const [index, selection] of selected.entries()) {
    const main = await client.request('thread/start', { ephemeral: true, model: 'gpt-5.6-luna', cwd: '/tmp', sandbox: 'read-only', approvalPolicy: 'never' });
    const threadId = main.thread.id, marker = `NATIVE_SELECTION_${index}_OK`, offset = received.length;
    const params = buildOfficialWorkerMainTurnParams({ threadId, model: 'gpt-5.6-luna', effort: 'low', input: [{ type: 'text', text: `Integration acceptance only. Use exactly one official native spawn_agent with the panel selection supplied in developer instructions. Its only task is to reply exactly ${marker}. No files, commands, MCP worker tools, network tools or additional agents. Wait for its completion, then your Main final answer must be exactly ${marker}. If the native tool is unavailable or fails, explicitly report failure rather than returning the marker.` }] }, { enabled: true, workerModel: selection.model, workerEffort: selection.effort });
    const started = await client.request('turn/start', params);
    const deadline = Date.now() + 180000;
    while (!received.slice(offset).some(m => m.method === 'turn/completed' && m.params?.threadId === threadId)) {
      if (Date.now() > deadline) { await client.request('turn/interrupt', { threadId, turnId: started.turn.id }); throw new Error('Native acceptance timed out'); }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const messages = received.slice(offset).filter(m => m.params?.threadId === threadId);
    const spawns = messages.filter(m => m.method === 'item/completed' && m.params?.item?.type === 'collabAgentToolCall' && /spawn/i.test(m.params.item.tool));
    if (spawns.length !== 1) console.log(JSON.stringify({ threadId, diagnostics: messages.filter(m => m.method === 'item/completed' && ['agentMessage', 'collabAgentToolCall', 'mcpToolCall'].includes(m.params?.item?.type) || m.method === 'error').map(m => ({ method: m.method, item: m.params?.item, error: m.params?.error })) }));
    assert.equal(spawns.length, 1, 'Main must really create exactly one official child');
    const child = spawns[0].params.item;
    assert.equal(child.model, selection.model); assert.equal(child.reasoningEffort, selection.effort);
    const final = messages.filter(m => m.method === 'item/completed' && m.params?.item?.type === 'agentMessage').at(-1)?.params.item.text;
    assert.equal(final?.trim(), marker); assert.equal(await digest(), before, 'official effective configuration must remain unchanged');
    console.log(JSON.stringify({ threadId, childIds: child.receiverThreadIds, selected: selection, actual: { model: child.model, effort: child.reasoningEffort }, final, globalConfigUnchanged: true }));
  }
} finally { client.close(); }
