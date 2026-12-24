import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveFlowOutputsDir } from '../src/flow-credits.mjs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MUSE_WATCH_SCRIPT = path.join(REPO_ROOT, 'scripts', 'muse-hook', 'codex-web-watch.sh');
const MUSE_WARM_WAIT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'muse-hook', 'codex-web-warm-wait.sh');

import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { setTimeout as waitForCompanion } from 'node:timers/promises';
import { createCompanionsHub } from '../src/companions/hub.mjs';
import { BlindDoorbell } from '../src/companions/doorbell.mjs';
import { chronologicalCompanionMessages } from '../public/companion-timeline.js';
import { DotsStore } from '../src/companions/dots-store.mjs';
import { GeminiStore } from '../src/companions/gemini-store.mjs';
import { MuseStore } from '../src/companions/muse-store.mjs';
import { EmailDoorbell } from '../src/companions/email-doorbell.mjs';
import { createDotsBridgeHandler } from '../src/dots-bridge.mjs';
import { createGeminiBridgeHandler } from '../src/gemini-bridge.mjs';
import { createCloudBrowserHandler } from '../src/cloud-browser.mjs';
import { createMuseJarvisHandler } from '../src/muse-jarvis.mjs';

const VALID_WHSEC = `whsec_${crypto.randomBytes(32).toString('base64')}`;
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

test('companion timeline ordering is stable and uses the timestamps printed on bubbles', () => {
  const created = '2026-01-02T03:04:05.000Z';
  const updated = '2026-01-02T03:05:06.000Z';
  const draft = { id: 'draft', role: 'assistant', created_at: created, updated_at: updated };
  const userA = { id: 'a', role: 'user', created_at: created, updated_at: updated };
  const userB = { id: 'b', role: 'user', created_at: created };
  const legacy = { id: 'legacy', role: 'assistant', created_at: created };
  const messages = [draft, userB, userA, legacy];
  assert.deepEqual(chronologicalCompanionMessages(messages), [userB, userA, legacy, draft]);
  assert.deepEqual(messages, [draft, userB, userA, legacy]);
});

for (const Store of [GeminiStore, DotsStore, MuseStore]) {
  test(`${Store.name} moves an interleaved assistant reply without changing its identity`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T03:00:00.000Z') });
    const store = new Store({ stateDir: '/unused-companion-ordering' });
    store.save = () => Promise.resolve();
    const writeReply = (options) => Store === MuseStore
      ? store.postAssistantReply(options)
      : store.upsertAssistantReply(options).message;

    const first = store.addUserMessage({ text: 'First turn' });
    t.mock.timers.tick(1000);
    const draft = writeReply({ turnId: first.turn_id, content: 'Streaming draft', final: false });
    const id = draft.id;
    const created = draft.created_at;
    t.mock.timers.tick(1000);
    const second = store.addUserMessage({ text: 'Sent while streaming' });
    const anotherTopic = store.addUserMessage({ threadId: 'other', text: 'Unrelated topic' });
    assert.deepEqual(store.getMessages().map((message) => message.id), [first.id, id, second.id]);

    t.mock.timers.tick(1000);
    const final = writeReply({ turnId: first.turn_id, content: 'Final reply', final: true });
    assert.equal(final.id, id);
    assert.equal(final.turn_id, first.turn_id);
    assert.equal(final.created_at, created);
    assert.equal(final.content, 'Final reply');
    assert.ok(final.updated_at > second.created_at);
    assert.deepEqual(store.state.messages.map((message) => message.id), [first.id, second.id, anotherTopic.id, id]);

    // Simulate a pre-fix persisted draft updated in place. Sort before applying the read limit.
    store.state.messages = [first, final, second, anotherTopic];
    assert.deepEqual(store.getMessages('main', 2).map((message) => message.id), [second.id, id]);
    assert.deepEqual(store.getMessages('main', 1).map((message) => message.id), [id]);
    assert.deepEqual(store.getMessages('other').map((message) => message.id), [anotherTopic.id]);
    assert.deepEqual(store.state.messages.map((message) => message.id), [first.id, id, second.id, anotherTopic.id]);
  });
}

test('Muse Hook reports a polling gap independently of task state', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const statuses = [];
  const doorbell = new BlindDoorbell({ getSeq: () => 1, onStatusChange: (status) => statuses.push(status) });
  t.after(() => doorbell.close());
  await doorbell.poll({ since: 0 });
  assert.equal(statuses.at(-1).online, true);
  t.mock.timers.tick(120_000);
  assert.equal(statuses.at(-1).online, false);
  await doorbell.poll({ since: 0 });
  assert.equal(statuses.at(-1).online, true);
});

function jsonHelper(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
  return true;
}

async function readJsonHelper(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function startEmbeddedHarness({ speculativeApprovalHints = false, onWebhook = null, geminiAgentMainDoorbellTag = '', geminiDrainDelayMs = 40, geminiRetryDelaysMs = undefined, geminiCooldownMs = undefined, geminiStandbyBetweenSliceMs = undefined, geminiHotHandoffFallbackMs = undefined, geminiStandbyMinIdleGraceMs = undefined, geminiStandbyMaxWaitSec = undefined, geminiStandbyMaxIdleSlices = undefined, dotsDrainDelayMs = 0, museDrainDelayMs = 0 } = {}) {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cweb-companions-test-'));
  const dotsStateDir = path.join(tmpRoot, 'dots');
  const museStateDir = path.join(tmpRoot, 'muse');
  const geminiStateDir = path.join(tmpRoot, 'gemini');
  const doorbellId = 'doorbell_secret_id_1234567890abcdef';
  const webhooksReceived = [];
  const emailsSent = [];
  const dotsEvents = [];
  const museEvents = [];
  const geminiEvents = [];

  const hub = createCompanionsHub({
    config: {
      dotsStateDir,
      museStateDir,
      geminiStateDir,
      geminiResendApiKey: 're_mock_test',
      geminiDoorbellFrom: 'Codex Web Doorbell <onboarding@example.net>',
      geminiDoorbellTo: 'owner@example.com',
      ...(geminiAgentMainDoorbellTag ? { geminiAgentMainDoorbellTag } : {}),
      museDoorbellId: doorbellId,
      companionsPublicMcpUrl: 'https://api.example.com/companions/mcp',
    },
    oauthConfig: {
      public_url: 'https://api.example.com/companions/mcp',
      metadata_url: 'https://api.example.com/.well-known/oauth-protected-resource/companions/mcp',
      issuer: 'https://api.example.com/memorybridge-auth/realms/memorybridge',
      required_scope: 'companions',
    },
    verifyBearerImpl: async (auth) => (
      auth === 'Bearer valid-owner-token'
        ? { ok: true, principal: 'owner-sub-1', claims: { sub: 'owner-sub-1', scope: 'companions' } }
        : { ok: false, reason: 'invalid_token' }
    ),
    webhookTransport: async (url, bodyBuf, headers) => {
      const parsed = JSON.parse(Buffer.from(bodyBuf).toString('utf8'));
      if (parsed.type === 'verification') {
        return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
      }
      webhooksReceived.push({ url, headers, payload: parsed });
      if (onWebhook) return onWebhook(parsed);
      return { status: 200, body: '{}' };
    },
    retryDelaysMs: [10],
    dotsDrainDelayMs,
    museDrainDelayMs,
    geminiDrainDelayMs,
    geminiRetryDelaysMs,
    geminiCooldownMs,
    ...(geminiStandbyBetweenSliceMs !== undefined ? { geminiStandbyBetweenSliceMs } : {}),
    ...(geminiHotHandoffFallbackMs !== undefined ? { geminiHotHandoffFallbackMs } : {}),
    ...(geminiStandbyMinIdleGraceMs !== undefined ? { geminiStandbyMinIdleGraceMs } : {}),
    ...(geminiStandbyMaxWaitSec !== undefined ? { geminiStandbyMaxWaitSec } : {}),
    ...(geminiStandbyMaxIdleSlices !== undefined ? { geminiStandbyMaxIdleSlices } : {}),
    emailDoorbellTransport: async (url, opts) => {
      emailsSent.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `email_mock_${emailsSent.length}` }),
      };
    },
  });
  await hub.init();

  const common = {
    json: jsonHelper,
    readJson: readJsonHelper,
    requireAuth: () => true,
    requireOrigin: () => true,
    secureHeaders: () => ({ 'X-Content-Type-Options': 'nosniff' }),
    companionsHub: hub,
    speculativeApprovalHints,
  };
  const dotsApi = createDotsBridgeHandler({
    ...common,
    config: { dotsLabel: 'Dots', cloudBrowserUrl: 'https://browser.example.com' },
    onEvent: (ev) => dotsEvents.push(ev),
  });
  const museApi = createMuseJarvisHandler({
    ...common,
    config: { museLabel: 'J.A.R.V.I.S', cloudBrowserUrl: 'https://browser.example.com' },
    onEvent: (ev) => museEvents.push(ev),
  });
  const geminiApi = createGeminiBridgeHandler({
    ...common,
    config: { geminiLabel: 'Gemini', cloudBrowserUrl: 'https://browser.example.com' },
    onEvent: (ev) => geminiEvents.push(ev),
  });
  dotsApi.startEventRelay();
  museApi.startProactiveMonitor();
  geminiApi.startEventRelay();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (await hub.handlePublicRequest(req, res, url)) return;
    if (url.pathname.startsWith('/api/companions/')) {
      return void (await hub.handleAdminApi(req, res, url, common));
    }
    if (url.pathname.startsWith('/api/dots/')) return void (await dotsApi(req, res, url));
    if (url.pathname.startsWith('/api/muse/')) return void (await museApi(req, res, url));
    if (url.pathname.startsWith('/api/gemini/')) return void (await geminiApi(req, res, url));
    jsonHelper(res, 404, { error: 'NOT_FOUND' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  async function mcpCall(method, params = {}, headers = {}) {
    const resp = await fetch(`${base}/companions/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-owner-token',
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return {
      status: resp.status,
      headers: resp.headers,
      body: await resp.json(),
    };
  }

  return {
    base,
    tmpRoot,
    geminiStateDir,
    hub,
    dotsApi,
    museApi,
    geminiApi,
    doorbellId,
    webhooksReceived,
    emailsSent,
    dotsEvents,
    museEvents,
    geminiEvents,
    mcpCall,
    async cleanup() {
      dotsApi.stopEventRelay();
      museApi.stopProactiveMonitor();
      geminiApi.stopEventRelay();
      await hub.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    },
  };
}

test('Dots unbind verifies the settings revision, clears only subscriptions and reconnects via MCP', async (t) => {
  const h = await startEmbeddedHarness();
  t.after(() => h.cleanup());
  const url = h.base + '/api/companions/dots/unbind';
  const read = async () => (await (await fetch(h.base + '/api/companions/status')).json()).dots;
  const post = body => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const delivery = { mode: 'webhook', url: 'https://events.openai.example/hook', secret: VALID_WHSEC };
  async function subscribe(name) {
    const r = await h.mcpCall('events/subscribe', { name, delivery });
    assert.ok(r.body.result.id);
  }
  const store = h.hub.dotsStore;
  store.addUserMessage({ text: 'Preserve my history' });
  const history = structuredClone(store.state.messages);
  await subscribe('interaction.responded');
  const partial = await read();
  assert.equal(partial.subscriptions.activeCount, 1);
  assert.equal(partial.online, false);
  assert.equal(h.hub.dots.isOnline().online, false);
  await subscribe('message.created');
  const current = await read();
  const { revision } = current.subscriptions;
  assert.equal(current.online, true);
  assert.equal(current.subscriptions.activeCount, 2);
  assert.equal(current.subscriptions.bound, true);
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await post({ revision })).status, 400);
  assert.equal((await post({ confirm: true, revision: partial.subscriptions.revision })).status, 409);
  assert.equal((await read()).subscriptions.activeCount, 2);
  const beforeMuse = h.hub.museStore.listThreads();
  const beforeGemini = h.hub.geminiStore.listThreads();
  const unbind = await post({ confirm: true, revision });
  assert.equal(unbind.status, 200);
  assert.equal((await unbind.json()).removed, 2);
  assert.equal(h.dotsEvents.at(-1).type, 'subscription');
  assert.equal(h.dotsEvents.at(-1).subscriptions.bound, false);
  assert.equal(h.dotsApi.getSnapshot().subscriptions.activeCount, 0);
  assert.equal(h.hub.dots.getScheduleMeta().online, false);
  assert.equal((await read()).online, false);
  assert.deepEqual(h.hub.museStore.listThreads(), beforeMuse);
  assert.deepEqual(h.hub.geminiStore.listThreads(), beforeGemini);
  const persisted = JSON.parse(await fsp.readFile(store.statePath, 'utf8'));
  assert.deepEqual(persisted.subscriptions, []);
  assert.deepEqual(persisted.verifiedCallbacks, {});
  assert.deepEqual(persisted.messages, history);
  assert.equal((await (await post({ confirm: true, revision })).json()).removed, 0);
  await subscribe('message.created');
  assert.equal((await read()).online, true);
  assert.equal(h.dotsApi.getSnapshot().subscriptions.bound, true);
  assert.equal((await post({ confirm: true, revision })).status, 409);
  assert.equal(h.hub.dots.isOnline().online, true);
});

test('failed Dots disconnect does not report success or publish a false unbind', async (t) => {
  const h = await startEmbeddedHarness();
  t.after(() => h.cleanup());
  const store = h.hub.dotsStore;
  await h.mcpCall('events/subscribe', { name: 'message.created', delivery: {
    mode: 'webhook', url: 'https://events.openai.example/hook', secret: VALID_WHSEC,
  } });
  await store.flush({ verify: true });
  const { revision } = h.hub.mcp.summarizeDotsSubscriptions();
  const lastEvent = h.dotsEvents.at(-1);
  const save = store.save;
  try {
    store.save = async () => { throw new Error('disk busy'); };
    const res = await fetch(h.base + '/api/companions/dots/unbind', {
      method: 'POST', body: JSON.stringify({ confirm: true, revision }),
    });
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error, 'DOTS_UNBIND_WRITE_FAILED');
    assert.equal(h.hub.dots.isOnline().online, true);
    assert.equal(h.dotsEvents.at(-1), lastEvent);
    assert.equal(store.disconnecting, false);
  } finally {
    store.save = save;
  }
});

test('embedded unified companions hub: OAuth metadata, MCP 2.0 discovery, 12 merged tools, and zero cross-talk routing', async () => {
  const h = await startEmbeddedHarness();
  try {
    // 1. RFC 9728 Metadata
    const metaResp = await fetch(`${h.base}/.well-known/oauth-protected-resource/companions/mcp`);
    assert.equal(metaResp.status, 200);
    const meta = await metaResp.json();
    assert.equal(meta.resource, 'https://api.example.com/companions/mcp');
    assert.deepEqual(meta.scopes_supported, ['companions']);

    // 2. Unauthorized + Origin checks
    const unauth = await fetch(`${h.base}/companions/mcp`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate') || '', /scope="companions"/);

    const badOrigin = await fetch(`${h.base}/companions/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-owner-token', Origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);

    // 3. MCP 2.0 server/discover + tools/list
    const disc = await h.mcpCall('server/discover');
    assert.equal(disc.status, 200);
    assert.equal(disc.body.result.resultType, 'complete');
    assert.deepEqual(disc.body.result.supportedVersions, ['2026-07-28']);
    assert.deepEqual(disc.body.result.capabilities, { tools: {}, events: {} });
    assert.equal(disc.body.result.serverInfo.name, 'codex-web-companions');

    const toolsRes = await h.mcpCall('tools/list');
    const tools = toolsRes.body.result.tools;
    assert.equal(tools.length, 12);
    for (const tool of tools) {
      assert.equal(tool.annotations.openWorldHint, false, `${tool.name} must keep openWorldHint=false`);
    }

    // 4. OpenAI Dots subscribe + message.created webhook + auto-routing without explicit companion
    const subRes = await h.mcpCall('events/subscribe', {
      name: 'message.created',
      delivery: { mode: 'webhook', url: 'https://events.openai.example/hook', secret: VALID_WHSEC },
    });
    assert.ok(subRes.body.result.id);

    const dotsSend = await (await fetch(`${h.base}/api/dots/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Hello Dots!' }),
    })).json();
    assert.equal(dotsSend.ok, true);
    assert.match(dotsSend.message.turn_id, /^turn_dots_/);
    assert.equal(h.webhooksReceived.length, 1);
    assert.equal(h.webhooksReceived[0].payload.data.companion, 'dots');

    // Cross-talk guard: passing companion:"muse" with turn_dots_* MUST fail
    const mismatch = await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'muse', turn_id: dotsSend.message.turn_id, content: 'wrong' },
    });
    assert.equal(mismatch.body.result.isError, true);
    assert.equal(mismatch.body.result.structuredContent.error, 'COMPANION_MISMATCH');

    // Auto-route WITHOUT companion parameter using turn_dots_*
    const dotsReply = await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { thread_id: 'main', turn_id: dotsSend.message.turn_id, content: 'Dots reply ok!', final: true },
    });
    assert.equal(dotsReply.body.result.structuredContent.ok, true);
    assert.equal(dotsReply.body.result.structuredContent.companion, 'dots');

    // Verify Dots state has the reply, Muse state does NOT
    const dotsState = await (await fetch(`${h.base}/api/dots/state?thread_id=main`)).json();
    assert.equal(dotsState.messages.some((m) => m.role === 'assistant' && m.content === 'Dots reply ok!'), true);
    const museState0 = await (await fetch(`${h.base}/api/muse/state?thread_id=main`)).json();
    assert.equal(museState0.messages.length, 0);

    // 5. Meta Muse Blind Doorbell (both /companions/doorbell/:id and legacy /muse-mcp/doorbell/:id) + auto-routing
    const legacyPollPromise = fetch(`${h.base}/muse-mcp/doorbell/${h.doorbellId}?since=0&wait=5`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 40));

    const museSend = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Hello Muse!' }),
    })).json();
    assert.equal(museSend.ok, true);
    assert.match(museSend.message.turn_id, /^turn_muse_/);

    const bellResult = await legacyPollPromise;
    assert.equal(bellResult.changed, true);
    assert.ok(bellResult.seq >= 1);

    const newBellCheck = await (await fetch(`${h.base}/companions/doorbell/${h.doorbellId}?since=0&wait=1`)).json();
    assert.equal(newBellCheck.changed, true);

    const pendingRes = await h.mcpCall('tools/call', { name: 'companion_check_pending', arguments: {} });
    const pendingData = pendingRes.body.result.structuredContent;
    assert.equal(pendingData.companion, 'muse');
    assert.equal(pendingData.messages.length, 1);
    assert.equal(pendingData.messages[0].turn_id, museSend.message.turn_id);

    // Reply WITHOUT companion using turn_muse_*
    const museReply = await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { turn_id: museSend.message.turn_id, content: 'Muse reply ok!', final: true },
    });
    assert.equal(museReply.body.result.structuredContent.ok, true);
    assert.equal(museReply.body.result.structuredContent.companion, 'muse');

    // 6. Stateless proactive guard (no companion, no caller hint -> COMPANION_REQUIRED)
    const ambiguous = await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { proactive: true, content: 'Ambiguous alert' },
    }, { 'User-Agent': 'cweb-chatgpt-mcp/1.0' });
    assert.equal(ambiguous.body.result.isError, true);
    assert.equal(ambiguous.body.result.structuredContent.error, 'COMPANION_REQUIRED');

    // Proactive with Origin: https://muse.ai auto-routes to Muse
    const museProactive = await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { proactive: true, content: 'Muse proactive alert', source: '巡检' },
    }, { Origin: 'https://muse.ai' });
    assert.equal(museProactive.body.result.structuredContent.ok, true);
    assert.equal(museProactive.body.result.structuredContent.companion, 'muse');

    // 7. Muse official quota usage telemetry -> directly visible via museApi.getPlatformUsage()
    const usageRes = await h.mcpCall('tools/call', {
      name: 'companion_report_usage',
      arguments: {
        has_subscription: false,
        plan_name: 'Free',
        weekly_used_percent: 23,
        weekly_remaining_percent: 77,
        weekly_resets_at: '2026-12-07T15:53:00Z',
        additional_tokens_left: '31B',
      },
    });
    assert.equal(usageRes.body.result.structuredContent.ok, true);
    const platUsage = await h.museApi.getPlatformUsage();
    assert.equal(platUsage.windows[0].remainingPercent, 77);
    assert.equal(platUsage.extraLeft, '31B');

    // 8. Unified worker delegation + auto-located companion_get_task
    const delegatePromise = h.mcpCall('tools/call', {
      name: 'companion_delegate_task',
      arguments: {
        companion: 'muse',
        task_id: 'task_uni_1',
        prompt: 'Check status',
        sender: 'Antigravity',
        wait_seconds: 5,
      },
    }, { 'User-Agent': 'cweb-chatgpt-mcp/1.0' });

    await new Promise((r) => setTimeout(r, 40));
    const pending2 = (await h.mcpCall('tools/call', { name: 'companion_check_pending', arguments: {} })).body.result.structuredContent;
    const workerTurn = pending2.messages[0].turn_id;
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { turn_id: workerTurn, content: 'Worker done!', final: true },
    });

    const delOut = (await delegatePromise).body.result.structuredContent;
    assert.equal(delOut.ok, true);
    assert.equal(delOut.companion, 'muse');
    assert.equal(delOut.status, 'completed');
    assert.equal(delOut.reply, 'Worker done!');

    // companion_get_task WITHOUT specifying companion auto-locates by task_id
    const getOut = (await h.mcpCall('tools/call', {
      name: 'companion_get_task',
      arguments: { task_id: 'task_uni_1', wait_seconds: 0 },
    })).body.result.structuredContent;
    assert.equal(getOut.ok, true);
    assert.equal(getOut.companion, 'muse');
    assert.equal(getOut.reply, 'Worker done!');

    // 9. Attachment upload + direct in-memory media read + MCP companion_read_attachment auto-locate
    const up = await (await fetch(`${h.base}/api/dots/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'shot.png', mime: 'image/png', data_base64: TINY_PNG_B64 }),
    })).json();
    assert.equal(up.ok, true);
    await fetch(`${h.base}/api/dots/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'See image', attachments: [up.attachment] }),
    });
    const mediaResp = await fetch(`${h.base}/api/dots/media/${encodeURIComponent(up.attachment.stored_name)}`);
    assert.equal(mediaResp.status, 200);
    assert.equal(mediaResp.headers.get('content-type'), 'image/png');

    const attRead = await h.mcpCall('tools/call', {
      name: 'companion_read_attachment',
      arguments: { stored_name: up.attachment.stored_name },
    });
    assert.equal(attRead.body.result.structuredContent.companion, 'dots');
    assert.equal(attRead.body.result.content.some((c) => c.type === 'image'), true);

    // 10. Settings Admin API (/api/companions/status) exposes zero secrets/doorbellId
    const adminStatus = await (await fetch(`${h.base}/api/companions/status`)).json();
    assert.equal(adminStatus.ok, true);
    assert.equal(adminStatus.embedded, true);
    assert.equal(adminStatus.dots.online, true);
    assert.equal(adminStatus.muse.doorbellConfigured, true);
    assert.equal(adminStatus.muse.usage.weekly_remaining_percent, 77);
    assert.equal(JSON.stringify(adminStatus).includes(h.doorbellId), false);

    // 11. Muse fast-path: companion_check_pending bundles compact recent_context + working hint (skips read_thread & update_status)
    const museSend2 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Follow-up fast question?' }),
    })).json();
    assert.equal(museSend2.ok, true);
    const fastPending = (await h.mcpCall('tools/call', { name: 'companion_check_pending', arguments: {} })).body.result.structuredContent;
    assert.equal(fastPending.status_marked_working, true);
    assert.equal(fastPending.next_action_hint, undefined);
    assert.ok(Array.isArray(fastPending.recent_context) && fastPending.recent_context.length >= 2);
    assert.equal(fastPending.recent_context.some((c) => c.content === 'Follow-up fast question?'), false);
    assert.equal(fastPending.recent_context.some((c) => c.content === 'Muse reply ok!'), true);

    const noCtxPending = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { include_context: false },
    })).body.result.structuredContent;
    assert.equal(noCtxPending.recent_context, undefined);
    assert.equal(noCtxPending.messages.length, 0);

    // 12. Dots subscription deduplication: migrating connector URL on same host supersedes old subscription (deliveredCount === 1)
    const subNew = await h.mcpCall('events/subscribe', {
      name: 'message.created',
      delivery: { mode: 'webhook', url: 'https://events.openai.example/hook-v2', secret: VALID_WHSEC },
    });
    assert.ok(subNew.body.result.id);
    assert.notEqual(subNew.body.result.id, subRes.body.result.id);
    const beforeWhCount = h.webhooksReceived.length;
    const dotsSendAfterMigrate = await (await fetch(`${h.base}/api/dots/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Single delivery after migration!' }),
    })).json();
    assert.equal(dotsSendAfterMigrate.delivery.deliveredCount, 1);
    assert.equal(h.webhooksReceived.length, beforeWhCount + 1);
    assert.equal(h.webhooksReceived.at(-1).url, 'https://events.openai.example/hook-v2');

    // 13. An idle dashboard read cannot retire or replay a picked-up turn.
    const turnId = museSend2.message.turn_id;
    const pickedUp = h.hub.museStore.state.messages.find((m) => m.turn_id === turnId);
    pickedUp.picked_up_at = new Date(Date.now() - 8 * 60 * 1000).toISOString();
    h.hub.museStore.state.runs.main.updated_at = pickedUp.picked_up_at;
    const museStateAfterGap = await (await fetch(`${h.base}/api/muse/state?thread_id=main`)).json();
    assert.equal(museStateAfterGap.active_run.turn_id, turnId);
    assert.equal(museStateAfterGap.active_run.status, 'running');
    assert.equal(pickedUp.turn_status, 'working');
    assert.deepEqual(h.hub.museStore.getPendingItems({ markPickedUp: false }).messages, []);
    const conflict = await fetch(`${h.base}/api/muse/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: pickedUp.id }),
    });
    assert.equal(conflict.status, 409);

    for (const [content, final] of [['Draft received', false], ['Final after delay', true], ['Late draft', false]]) {
      await h.mcpCall('tools/call', { name: 'companion_post_reply', arguments: {
        companion: 'muse', thread_id: 'main', turn_id: turnId, content, final,
      } });
    }
    const draft = h.museEvents.find((ev) => ev.type === 'reply_chunk' && ev.run_id === turnId);
    assert.equal(draft?.message.content, 'Draft received');
    assert.equal(draft.run.turn_id, turnId);
    const concluded = await (await fetch(`${h.base}/api/muse/state?thread_id=main`)).json();
    assert.equal(concluded.active_run, null);
    assert.equal(concluded.messages.find((m) => m.turn_id === turnId && m.role === 'assistant').content, 'Final after delay');
    assert.equal(pickedUp.turn_status, 'replied');
    // 14. Google Gemini Zero-Inbox Email Doorbell + MCP pull/reply/delegation + zero PII/secret leak
    const secretText = 'SUPER_SECRET_USER_PROMPT_PAYLOAD_9911';
    const gemSend = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: secretText }),
    })).json();
    assert.equal(gemSend.ok, true);
    assert.equal(gemSend.delivery.status, 'delivered');
    assert.equal(h.emailsSent.length, 1);
    const rawBeacon = JSON.stringify(h.emailsSent[0].body);
    assert.equal(rawBeacon.includes(secretText), false);
    assert.equal(h.emailsSent[0].body.subject.includes('[CWEB-GEMINI-DOORBELL]'), true);

    // Default companion_check_pending({}) still defaults to Muse (0 items), while companion="gemini" pulls Gemini
    const defaultMusePull = (await h.mcpCall('tools/call', { name: 'companion_check_pending', arguments: {} })).body.result.structuredContent;
    assert.equal(defaultMusePull.companion, 'muse');
    assert.equal(defaultMusePull.messages.length, 0);

    const gemPending = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(gemPending.companion, 'gemini');
    assert.equal(gemPending.messages.length, 1);
    assert.equal(gemPending.messages[0].content, secretText);
    assert.equal(gemPending.status_marked_working, true);

    // Auto-routes by turn_gemini_* prefix even when companion is omitted
    const gemReply = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { turn_id: gemSend.message.turn_id, content: 'Gemini Web quota reply!', final: true },
    })).body.result.structuredContent;
    assert.equal(gemReply.ok, true);
    assert.equal(gemReply.companion, 'gemini');

    const gemState = await (await fetch(`${h.base}/api/gemini/state?thread_id=main`)).json();
    assert.equal(gemState.ok, true);
    assert.equal(gemState.activeRun, null);
    assert.equal(gemState.doorbell.pullCount, 1);
    assert.equal(gemState.messages.some((m) => m.content === 'Gemini Web quota reply!'), true);

    // External orchestrator delegation to Gemini + auto-located companion_get_task
    const gemDelegatePromise = h.mcpCall('tools/call', {
      name: 'companion_delegate_task',
      arguments: { companion: 'gemini', prompt: 'Synthesize weekly report', task_id: 'task_gem_1', wait_seconds: 5 },
    });
    await new Promise((r) => setTimeout(r, 40));
    const gemWorkerPending = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(gemWorkerPending.messages.length, 1);
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: gemWorkerPending.messages[0].turn_id, content: 'Gemini worker done!', final: true },
    });
    const gemDelegated = (await gemDelegatePromise).body.result.structuredContent;
    assert.equal(gemDelegated.status, 'completed');
    assert.equal(gemDelegated.reply, 'Gemini worker done!');

    const gemGetTask = (await h.mcpCall('tools/call', {
      name: 'companion_get_task',
      arguments: { task_id: 'task_gem_1', wait_seconds: 0 },
    })).body.result.structuredContent;
    assert.equal(gemGetTask.companion, 'gemini');
    assert.equal(gemGetTask.reply, 'Gemini worker done!');

    // Admin status exposes zero Resend API key
    const adminStatus2 = await (await fetch(`${h.base}/api/companions/status`)).json();
    assert.equal(adminStatus2.gemini.enabled, true);
    assert.equal(adminStatus2.gemini.online, true);
    assert.equal(JSON.stringify(adminStatus2).includes('re_mock_test'), false);

    const gemMaint = await h.geminiApi.runMaintenance();
    assert.equal(gemMaint.ok, true);
  } finally {
    await h.cleanup();
  }
});

test('EmailDoorbell uses SMTP primary with automatic Resend failover and ignores host SMTP file in test runtime', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cweb-email-doorbell-test-'));
  try {
    // 1. Default constructor in node --test must NOT implicitly read /etc/codex-web/gemini-smtp.json
    const resendCalls = [];
    const isolated = new EmailDoorbell({
      apiKey: 're_test_key',
      from: 'Codex Web Doorbell <onboarding@example.net>',
      to: 'owner@example.com',
      fetchImpl: async (url, opts) => {
        resendCalls.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ id: 'resend_1' }) };
      },
    });
    const r0 = await isolated.ring({ threadId: 'main', seq: 1 });
    assert.equal(r0.ok, true);
    assert.equal(r0.provider, 'resend');
    assert.equal(r0.providerLabel, 'Resend');
    assert.equal(isolated.getStatus().providerLabel, 'Resend');
    assert.equal(isolated.getStatus().hasSmtp, false);
    assert.equal(isolated.getStatus().hasResend, true);
    assert.equal(resendCalls.length, 1);

    // 2. Explicit smtpConfigFile uses SMTP primary first, then fails over to Resend on SMTP error
    const smtpFile = path.join(tmpDir, 'smtp.json');
    await fsp.writeFile(smtpFile, JSON.stringify({
      host: 'smtp.mail.me.com',
      port: 587,
      user: 'sender@example.org',
      pass: 'app-pass',
      from: 'Codex Web Doorbell <sender@example.org>',
    }), 'utf8');

    let failSmtp = false;
    const smtpCalls = [];
    const dual = new EmailDoorbell({
      apiKey: 're_test_key',
      smtpConfigFile: smtpFile,
      from: 'Codex Web Doorbell <onboarding@example.net>',
      to: 'owner@example.com',
      smtpTransport: async (opts) => {
        smtpCalls.push(opts);
        if (failSmtp) throw new Error('SMTP 421 temporary failure');
        return { id: '<smtp_msg_1@example.com>' };
      },
      fetchImpl: async (url, opts) => {
        resendCalls.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ id: 'resend_failover_2' }) };
      },
    });

    assert.equal(dual.getConfiguredProviderLabel(), 'iCloud SMTP');
    assert.equal(dual.getStatus().providerLabel, 'iCloud SMTP');
    assert.equal(dual.getStatus().hasSmtp, true);
    assert.equal(dual.getStatus().hasResend, true);

    const r1 = await dual.ring({ threadId: 'main', seq: 2 });
    assert.equal(r1.ok, true);
    assert.equal(r1.provider, 'smtp');
    assert.equal(r1.providerLabel, 'iCloud SMTP');
    assert.equal(dual.getStatus().providerLabel, 'iCloud SMTP');
    assert.equal(smtpCalls.length, 1);
    assert.equal(smtpCalls[0].from, 'Codex Web Doorbell <sender@example.org>');

    failSmtp = true;
    const r2 = await dual.ring({ threadId: 'main', seq: 3 });
    assert.equal(r2.ok, true);
    assert.equal(r2.provider, 'resend');
    assert.equal(r2.providerLabel, 'Resend');
    assert.equal(dual.getStatus().providerLabel, 'Resend');
    assert.equal(smtpCalls.length, 2);
    assert.equal(resendCalls.length, 2);

    // 3. GeminiStore dynamically renders real provider labels instead of hardcoding Resend
    const { GeminiStore } = await import('../src/companions/gemini-store.mjs');
    const gStore = new GeminiStore({ stateDir: path.join(tmpDir, 'gemini-store') });
    await gStore.init();
    const m = gStore.addUserMessage({ threadId: 'main', text: 'hello', providerLabel: 'iCloud SMTP' });
    assert.ok(gStore.state.runs.main.steps[0].text.includes('iCloud SMTP'));
    assert.equal(gStore.state.runs.main.steps[0].text.includes('Resend'), false);
    gStore.updateMessageDelivery(m.id, { status: 'delivered', provider: 'smtp', providerLabel: 'iCloud SMTP', deliveredCount: 1, failedCount: 0 });
    assert.ok(gStore.state.runs.main.steps.at(-1).text.includes('iCloud SMTP'));
    assert.equal(gStore.state.runs.main.steps.at(-1).text.includes('Resend'), false);
    assert.equal(m.delivery.providerLabel, 'iCloud SMTP');
    await gStore.flush();
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Companions support raw binary uploads (20 MiB limit), server-persisted hold queues, steering dispatch, and automatic drain across Dots/Muse/Gemini', async () => {
  const h = await startEmbeddedHarness({ dotsDrainDelayMs: 5, museDrainDelayMs: 5, geminiDrainDelayMs: 30 });
  try {
    const pngBytes = Buffer.from(TINY_PNG_B64, 'base64');

    // 1. Raw binary uploads across Gemini, Dots, and Muse (zero base64 overhead)
    for (const [comp, name] of [['gemini', '屏幕截图 1.png'], ['dots', 'chart.png'], ['muse', 'photo.png']]) {
      const res = await fetch(`${h.base}/api/${comp}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'X-CWEB-Filename': encodeURIComponent(name),
        },
        body: pngBytes,
      });
      assert.equal(res.status, 200, `${comp} binary upload failed`);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.attachment.size, pngBytes.length);
      assert.equal(body.attachment.is_image, true);
      assert.ok(body.attachment.stored_name);

      // Verify stored media is immediately readable
      const mediaRes = await fetch(`${h.base}/api/${comp}/media/${encodeURIComponent(body.attachment.stored_name)}`);
      assert.equal(mediaRes.status, 200);
      assert.deepEqual(Buffer.from(await mediaRes.arrayBuffer()), pngBytes);
    }

    // 2. Oversized binary upload fails fast with 413 FILE_TOO_LARGE via Content-Length guard
    const oversizeRes = await fetch(`${h.base}/api/gemini/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-CWEB-Filename': 'huge.bin',
        'Content-Length': String(21 * 1024 * 1024),
      },
      body: Buffer.alloc(16),
    }).catch(() => null);
    // Node fetch refuses mismatched Content-Length; test actual >20 MiB JSON check via hub directly:
    const bigRes = await h.hub.gemini.request('/v1/gemini/upload', {
      method: 'POST',
      body: { name: 'huge.bin', mime: 'application/octet-stream', buffer: Buffer.alloc(20 * 1024 * 1024 + 1) },
    });
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.data.error, 'FILE_TOO_LARGE');
    void oversizeRes;

    // 3. Gemini server-persisted holdQueue: enqueue while running, edit/delete, immediate steer dispatch, and auto-drain after 30ms delay
    const gSend1 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'First Gemini task' }),
    })).json();
    assert.equal(gSend1.ok, true);
    const gTurn1 = gSend1.message.turn_id;

    // Upload an attachment to attach to a queued message
    const gAtt = (await (await fetch(`${h.base}/api/gemini/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-CWEB-Filename': 'queued.png' },
      body: pngBytes,
    })).json()).attachment;

    // Enqueue 2 items while first run is active
    const gQ1 = await (await fetch(`${h.base}/api/gemini/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Queued item to cancel' }),
    })).json();
    assert.equal(gQ1.ok, true);
    assert.equal(gQ1.queue.length, 1);

    const gQ2 = await (await fetch(`${h.base}/api/gemini/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Queued item to auto-drain', attachments: [gAtt] }),
    })).json();
    assert.equal(gQ2.ok, true);
    assert.equal(gQ2.queue.length, 2);

    // State & status expose persisted queue
    const gStateBefore = await (await fetch(`${h.base}/api/gemini/state?thread_id=main`)).json();
    assert.equal(gStateBefore.queue.length, 2);
    const gStatusBefore = await (await fetch(`${h.base}/api/gemini/status`)).json();
    assert.equal(gStatusBefore.queues.main.length, 2);

    // Maintenance does NOT prune media referenced by holdQueue even with retention=0
    const gMaint = await h.hub.geminiStore.runMaintenance({ mediaRetentionMs: 0, nowMs: Date.now() + 10_000 });
    assert.equal(gMaint.ok, true);
    const gMediaStillThere = await fetch(`${h.base}/api/gemini/media/${encodeURIComponent(gAtt.stored_name)}`);
    assert.equal(gMediaStillThere.status, 200);

    // Cancel first item (simulating Edit or Cancel)
    const gDel = await (await fetch(`${h.base}/api/gemini/queue?thread_id=main&id=${encodeURIComponent(gQ1.item.id)}`, {
      method: 'DELETE',
    })).json();
    assert.equal(gDel.ok, true);
    assert.equal(gDel.removed.length, 1);
    assert.equal(gDel.removed[0].text, 'Queued item to cancel');
    assert.equal(gDel.queue.length, 1);

    // Enqueue a 3rd item and immediately dispatch as steering while run 1 is still active
    const gQ3 = await (await fetch(`${h.base}/api/gemini/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Urgent steer instruction' }),
    })).json();
    const gSteer = await (await fetch(`${h.base}/api/gemini/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dispatch', thread_id: 'main', id: gQ3.item.id }),
    })).json();
    assert.equal(gSteer.ok, true);
    assert.equal(gSteer.dispatched, true);
    assert.equal(gSteer.steered, true);
    assert.equal(gSteer.message.queued_while_running, true);
    assert.equal(gSteer.queue.length, 1);

    // Complete Gemini turn 1 while steered message is still pending -> run stays active, queue remains held
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'main', turn_id: gTurn1, content: 'Done with turn 1', final: true },
    });
    await new Promise((r) => setTimeout(r, 50));
    const gStateMid = await (await fetch(`${h.base}/api/gemini/state?thread_id=main`)).json();
    assert.equal(gStateMid.queue.length, 1);

    // Complete steered turn -> thread becomes idle and server automatically drains remaining queued item after geminiDrainDelayMs!
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'main', turn_id: gSteer.message.turn_id, content: 'Done with steered turn', final: true },
    });
    await new Promise((r) => setTimeout(r, 90));
    const gStateAfter = await (await fetch(`${h.base}/api/gemini/state?thread_id=main`)).json();
    assert.equal(gStateAfter.queue.length, 0);
    assert.ok(gStateAfter.messages.some((m) => m.role === 'user' && m.content === 'Queued item to auto-drain'));

    // 4. Muse server-side queue respects blocking approval interactions and auto-drains on interaction_resolved
    const mSend1 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Muse task 1' }),
    })).json();
    assert.equal(mSend1.ok, true);
    const mTurn1 = mSend1.message.turn_id;

    // Muse requests a blocking approval
    const mIntRes = (await h.mcpCall('tools/call', {
      name: 'companion_request_interaction',
      arguments: {
        companion: 'muse',
        thread_id: 'main',
        turn_id: mTurn1,
        kind: 'approval',
        title: 'Approve deploy?',
        buttons: [{ id: 'ok', label: 'Approve' }],
      },
    })).body.result.structuredContent;
    const mIntId = mIntRes.interaction.id;

    const mQ1 = await (await fetch(`${h.base}/api/muse/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Muse queued after approval' }),
    })).json();
    assert.equal(mQ1.ok, true);
    assert.equal(mQ1.queue.length, 1);

    // Immediate dispatch is blocked while approval is pending
    const blockedDispatch = await fetch(`${h.base}/api/muse/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dispatch', thread_id: 'main', id: mQ1.item.id }),
    });
    assert.equal(blockedDispatch.status, 409);

    // Finish turn 1 reply while approval still pending -> should NOT drain yet
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'muse', thread_id: 'main', turn_id: mTurn1, content: 'Awaiting approval', final: true },
    });
    await new Promise((r) => setTimeout(r, 40));
    const mStateStillHeld = await (await fetch(`${h.base}/api/muse/state?thread_id=main`)).json();
    assert.equal(mStateStillHeld.queue.length, 1);

    // Resolving the approval releases the block and triggers server auto-drain!
    await fetch(`${h.base}/api/muse/interact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interaction_id: mIntId, action_id: 'ok', label: 'Approve' }),
    });
    await new Promise((r) => setTimeout(r, 60));
    const mStateDrained = await (await fetch(`${h.base}/api/muse/state?thread_id=main`)).json();
    assert.equal(mStateDrained.queue.length, 0);
    assert.ok(mStateDrained.messages.some((m) => m.role === 'user' && m.content === 'Muse queued after approval'));

    // 5. Dots server-side queue auto-drains immediately on final reply
    const dSend1 = await (await fetch(`${h.base}/api/dots/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Dots task 1' }),
    })).json();
    assert.equal(dSend1.ok, true);
    const dQ1 = await (await fetch(`${h.base}/api/dots/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Dots queued follow-up' }),
    })).json();
    assert.equal(dQ1.ok, true);
    assert.equal(dQ1.queue.length, 1);

    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'dots', thread_id: 'main', turn_id: dSend1.message.turn_id, content: 'Dots done', final: true },
    });
    await new Promise((r) => setTimeout(r, 50));
    const dStateDrained = await (await fetch(`${h.base}/api/dots/state?thread_id=main`)).json();
    assert.equal(dStateDrained.queue.length, 0);
    assert.ok(dStateDrained.messages.some((m) => m.role === 'user' && m.content === 'Dots queued follow-up'));
  } finally {
    await h.cleanup();
  }
});

test('BlindDoorbell tracks warm-wait polling mode independently of outer hook polls', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const statuses = [];
  const doorbell = new BlindDoorbell({ getSeq: () => 5, onStatusChange: (status) => statuses.push(status) });
  t.after(() => doorbell.close());

  await doorbell.poll({ since: 0, mode: 'hook' });
  assert.equal(statuses.at(-1).online, true);
  assert.equal(statuses.at(-1).warmOnline, false);
  assert.equal(statuses.at(-1).warmPollCount, 0);

  await doorbell.poll({ since: 0, mode: 'warm' });
  assert.equal(statuses.at(-1).online, true);
  assert.equal(statuses.at(-1).warmOnline, true);
  assert.equal(statuses.at(-1).warmPollCount, 1);

  // After 66s (> 65s WARM_RECENT_POLL_MS, < 120s RECENT_POLL_MS), warmOnline clears while hook online stays true.
  t.mock.timers.tick(66_000);
  assert.equal(statuses.at(-1).warmOnline, false);
  assert.equal(statuses.at(-1).online, true);

  // After another 55s (> 120s RECENT_POLL_MS), online also clears.
  t.mock.timers.tick(55_000);
  assert.equal(statuses.at(-1).online, false);

  // Long-poll completion refreshes lastPollAt so a 50s hold + 60s handoff stays continuously online.
  const holdPromise = doorbell.poll({ since: 5, waitSec: 50, mode: 'hook' });
  t.mock.timers.tick(50_000);
  await holdPromise;
  t.mock.timers.tick(60_000);
  assert.equal(doorbell.getStatus().online, true);
  t.mock.timers.tick(61_000);
  assert.equal(doorbell.getStatus().online, false);
});

test('Muse Hook v2: companion_post_reply warm-wait hints + bash watch/warm-wait mutual exclusion, cooldown dedup & self-healing', async () => {
  const h = await startEmbeddedHarness();
  const hookStateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cweb-muse-hook-v2-'));
  const doorbellUrl = `${h.base}/companions/doorbell/${h.doorbellId}`;
  const baseEnv = {
    ...process.env,
    CWEB_DOORBELL_URL: doorbellUrl,
    CWEB_HOOK_STATE_DIR: hookStateDir,
    CWEB_POLL_WAIT_SECS: '1',
    CWEB_WARM_STALE_SECS: '60',
    CWEB_WAKE_COOLDOWN_SECS: '30',
  };
  let warmChild = null;
  try {
    // 1. Baseline init: watch script records current cursor silently (zero false wakes)
    const initRun = await execFileAsync('bash', [MUSE_WATCH_SCRIPT], { env: baseEnv, timeout: 10_000 });
    assert.equal(initRun.stdout.trim(), '');
    const initCursor = Number((await fsp.readFile(path.join(hookStateDir, 'cursor.seq'), 'utf8')).trim());
    assert.equal(initCursor, 0);

    // 2. Owner sends message 1 -> outer hook wakes once & sets wake-cooldown.json
    const s1 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'First message' }),
    })).json();
    assert.equal(s1.ok, true);

    const wake1 = await execFileAsync('bash', [MUSE_WATCH_SCRIPT], { env: baseEnv, timeout: 10_000 });
    assert.match(wake1.stdout.trim(), /^WAKE codex_web_messages \{"seq":1\}$/);
    const cooldownRaw = JSON.parse(await fsp.readFile(path.join(hookStateDir, 'wake-cooldown.json'), 'utf8'));
    assert.equal(cooldownRaw.woken_seq, 1);

    // 3. Burst message 2 arrives during cold-start cooldown -> outer hook stays silent (no duplicate worker storm)
    const s2 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Burst follow-up during cold start' }),
    })).json();
    assert.equal(s2.ok, true);

    const suppressed = await execFileAsync('bash', [MUSE_WATCH_SCRIPT], { env: baseEnv, timeout: 10_000 });
    assert.equal(suppressed.stdout.trim(), '');
    assert.equal((await fsp.readFile(path.join(hookStateDir, 'cursor.seq'), 'utf8')).trim(), '1');

    // 4. Muse worker posts reply to turn 1 while message 2 is still pending -> returns pending_count > 0 + more_pending_notice (no warm_wait_seq)
    const reply1 = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'muse', thread_id: 'main', turn_id: s1.message.turn_id, content: 'Handled #1', final: true },
    })).body.result.structuredContent;
    assert.equal(reply1.ok, true);
    assert.ok(reply1.pending_count >= 1);
    assert.equal(reply1.warm_wait_seq, undefined);
    assert.match(reply1.more_pending_notice || '', /companion_check_pending/);

    // Muse picks up message 2 and finishes -> pending_count === 0 and warm_wait_seq === doorbell_seq
    const check2 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'muse' },
    })).body.result.structuredContent;
    assert.ok(check2.messages.some((m) => m.turn_id === s2.message.turn_id));

    const reply2 = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'muse', thread_id: 'main', turn_id: s2.message.turn_id, content: 'Handled #2', final: true },
    })).body.result.structuredContent;
    assert.equal(reply2.pending_count, 0);
    assert.equal(reply2.warm_wait_seq, reply2.doorbell_seq);
    assert.equal(reply2.more_pending_notice, undefined);

    // 5. Warm worker starts codex-web-warm-wait.sh <warm_wait_seq> -> clears cooldown, sets warmOnline=true, suppresses outer hook
    warmChild = spawn('bash', [MUSE_WARM_WAIT_SCRIPT, String(reply2.warm_wait_seq)], {
      env: { ...baseEnv, CWEB_WARM_IDLE_SECS: '10', CWEB_WARM_POLL_SECS: '8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let warmOut = '';
    warmChild.stdout.on('data', (chunk) => { warmOut += chunk.toString('utf8'); });
    const warmExit = new Promise((resolve) => warmChild.once('close', (code) => resolve(code)));

    // Wait until warm poll registers on BlindDoorbell
    let status = null;
    for (let i = 0; i < 40; i += 1) {
      status = await (await fetch(`${h.base}/api/companions/status`)).json();
      if (status?.muse?.doorbell?.warmOnline && status.muse.doorbell.warmActiveWaiters >= 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(status?.muse?.doorbell?.warmOnline, true);
    assert.ok(status.muse.doorbell.warmActiveWaiters >= 1);
    await assert.rejects(() => fsp.access(path.join(hookStateDir, 'wake-cooldown.json')));

    // Outer hook yields silently while warm worker is holding warm.json
    const whileWarm = await execFileAsync('bash', [MUSE_WATCH_SCRIPT], { env: baseEnv, timeout: 10_000 });
    assert.equal(whileWarm.stdout.trim(), '');

    // Owner sends message 3 -> warm-wait wakes immediately (<1s) and commits cursor.seq
    const s3 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Warm follow-up #3' }),
    })).json();
    assert.equal(s3.ok, true);

    const code = await warmExit;
    warmChild = null;
    assert.equal(code, 0);
    assert.match(warmOut.trim(), /^NEW_MESSAGES seq=\d+$/);
    const seqAfterWarm = Number(warmOut.trim().split('=')[1]);
    assert.equal(seqAfterWarm, h.hub.museStore.getDoorbellSeq());
    assert.equal(Number((await fsp.readFile(path.join(hookStateDir, 'cursor.seq'), 'utf8')).trim()), seqAfterWarm);

    // 6. Self-healing: backdate warm.json heartbeat past CWEB_WARM_STALE_SECS + send message 4 -> outer hook wakes automatically
    const warmJsonPath = path.join(hookStateDir, 'warm.json');
    const staleWarm = JSON.parse(await fsp.readFile(warmJsonPath, 'utf8'));
    staleWarm.heartbeat = Math.floor(Date.now() / 1000) - 180;
    await fsp.writeFile(warmJsonPath, JSON.stringify(staleWarm), 'utf8');

    const s4 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Message after warm crash' }),
    })).json();
    assert.equal(s4.ok, true);

    const healedWake = await execFileAsync('bash', [MUSE_WATCH_SCRIPT], { env: baseEnv, timeout: 10_000 });
    assert.match(healedWake.stdout.trim(), /^WAKE codex_web_messages \{"seq":\d+\}$/);

    // 7. Warm-wait clean IDLE_TIMEOUT removes warm.json
    const latestSeq = h.hub.museStore.getDoorbellSeq();
    const idleRun = await execFileAsync('bash', [MUSE_WARM_WAIT_SCRIPT, String(latestSeq)], {
      env: { ...baseEnv, CWEB_WARM_IDLE_SECS: '1', CWEB_WARM_POLL_SECS: '1' },
      timeout: 10_000,
    });
    assert.equal(idleRun.stdout.trim(), 'IDLE_TIMEOUT');
    await assert.rejects(() => fsp.access(warmJsonPath));
  } finally {
    if (warmChild && !warmChild.killed) {
      try { warmChild.kill('SIGTERM'); } catch {}
    }
    await fsp.rm(hookStateDir, { recursive: true, force: true });
    await h.cleanup();
  }
});

test('companion_check_pending recent_context and companion_read_thread exclude failed turns so safety-blocked messages cannot poison later turns', async () => {
  const h = await startEmbeddedHarness();
  try {
    // 1. Normal completed turn
    const s1 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: '正常历史消息' }),
    })).json();
    assert.equal(s1.ok, true);
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'muse', thread_id: 'main', turn_id: s1.turn_id, content: '正常回复', final: true },
    });

    // 2. Safety-blocked / failed turn
    const s2 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: '触发平台安全检查的敏感指令文本' }),
    })).json();
    assert.equal(s2.ok, true);
    await h.mcpCall('tools/call', {
      name: 'companion_update_status',
      arguments: { companion: 'muse', thread_id: 'main', turn_id: s2.turn_id, status: 'error', phase: '未通过安全检查，已跳过' },
    });

    // 3. Next normal message: check_pending recent_context and read_thread MUST NOT include the failed turn
    const s3 = await (await fetch(`${h.base}/api/muse/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: '对齐了吧' }),
    })).json();
    assert.equal(s3.ok, true);

    const pendingRes = await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'muse', include_context: true, context_limit: 6 },
    });
    const pendingData = pendingRes.body.result.structuredContent;
    assert.equal(pendingData.messages.length, 1);
    assert.equal(pendingData.messages[0].content, '对齐了吧');
    assert.ok(Array.isArray(pendingData.recent_context));
    assert.ok(pendingData.recent_context.some((m) => m.content === '正常历史消息'));
    assert.ok(pendingData.recent_context.some((m) => m.content === '正常回复'));
    assert.equal(pendingData.recent_context.some((m) => m.content.includes('触发平台安全检查')), false);

    const readRes = await h.mcpCall('tools/call', {
      name: 'companion_read_thread',
      arguments: { companion: 'muse', thread_id: 'main', limit: 20 },
    });
    const readData = readRes.body.result.structuredContent;
    assert.equal(readData.messages.some((m) => String(m.content || '').includes('触发平台安全检查')), false);
    assert.ok(readData.messages.some((m) => m.content === '对齐了吧'));
  } finally {
    await h.cleanup();
  }
});

test('companion_update_status preserves approval_hint when state is waiting_human or waiting_input across all 3 companions', async () => {
  const h = await startEmbeddedHarness();
  try {
    const geminiRes = await h.mcpCall('tools/call', {
      name: 'companion_update_status',
      arguments: {
        companion: 'gemini',
        thread_id: 'main',
        turn_id: 'turn_gemini_wait_hint',
        state: 'waiting_human',
        approval_hint: true,
        status_text: '等待原端授权执行写命令',
      },
    });
    assert.equal(geminiRes.body.result.structuredContent.run.state, 'waiting_human');
    assert.equal(geminiRes.body.result.structuredContent.run.approval_hint, true);

    const dotsRes = await h.mcpCall('tools/call', {
      name: 'companion_update_status',
      arguments: {
        companion: 'dots',
        thread_id: 'main',
        turn_id: 'turn_dots_wait_hint',
        state: 'waiting_input',
        approval_hint: true,
        status_text: '等待原端授权执行写命令',
      },
    });
    assert.equal(dotsRes.body.result.structuredContent.run.state, 'waiting_human');
    assert.equal(dotsRes.body.result.structuredContent.run.approval_hint, true);

    const museRes = await h.mcpCall('tools/call', {
      name: 'companion_update_status',
      arguments: {
        companion: 'muse',
        thread_id: 'main',
        turn_id: 'turn_muse_wait_hint',
        state: 'waiting_human',
        approval_hint: true,
        status_text: '等待原端授权执行写命令',
      },
    });
    assert.equal(museRes.body.result.structuredContent.run.status, 'waiting_input');
    assert.equal(museRes.body.result.structuredContent.run.approval_hint, true);
  } finally {
    await h.cleanup();
  }
});


test('Gemini doorbell executes stepped retries until picked up and auto-wakes pending messages queued while running', async () => {
  const h = await startEmbeddedHarness({
    geminiDrainDelayMs: 30,
    geminiRetryDelaysMs: [35, 45, 60],
  });
  try {
    // Part 1: Stepped retries fire while unpicked, then cancel immediately upon companion_check_pending
    const send1 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'First rapid message' }),
    })).json();
    assert.equal(send1.ok, true);
    assert.equal(h.emailsSent.length, 1);
    assert.match(h.emailsSent[0].body.subject, /kind=message/);

    // Each retry is armed after the preceding delivery. Observe the transport instead
    // of assuming the event loop ran all callbacks inside a fixed timing window.
    const waitForDelivery = async count => {
      const deadline = performance.now() + 3000;
      while (h.emailsSent.length < count && performance.now() < deadline) await waitForCompanion(5);
    };
    await waitForDelivery(3);
    assert.equal(h.emailsSent.length, 3);
    assert.match(h.emailsSent[1].body.subject, /kind=retry/);
    assert.match(h.emailsSent[2].body.subject, /kind=retry/);

    // Pick up message 1 -> 3rd retry must be cancelled!
    const pull1 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(pull1.messages.length, 1);

    await new Promise((r) => setTimeout(r, 85));
    assert.equal(h.emailsSent.length, 3);

    // Part 2: Message 2 arrives while Message 1 is actively working (reproduces seq=297 deadlock)
    const send2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Queued while turn 1 running' }),
    })).json();
    assert.equal(send2.ok, true);
    assert.equal(send2.message.queued_while_running, true);
    const countAfterSend2 = h.emailsSent.length;
    assert.equal(countAfterSend2, 4);

    // While turn 1 is still working, retry ticks do NOT waste beacons against busy conversation
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.emailsSent.length, countAfterSend2);

    // Complete turn 1 -> post-turn wake MUST fire kind=drain after geminiDrainDelayMs (30ms) + re-arm retries!
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: pull1.messages[0].turn_id, content: 'Turn 1 done', final: true },
    });

    await waitForDelivery(countAfterSend2 + 1);
    assert.ok(h.emailsSent.length >= countAfterSend2 + 1);
    assert.match(h.emailsSent[countAfterSend2].body.subject, new RegExp(`seq=${send2.message.doorbell_seq} thread=main kind=drain`));

    // And if drain still hit cooldown, stepped retry fires automatically after 35ms!
    const afterDrainCount = countAfterSend2 + 1;
    await waitForDelivery(afterDrainCount + 1);
    assert.ok(h.emailsSent.length >= afterDrainCount + 1);
    assert.match(h.emailsSent.at(-1).body.subject, new RegExp(`seq=${send2.message.doorbell_seq} thread=main kind=retry`));

    // Pick up & finish turn 2 -> zero further retries
    const pull2 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(pull2.messages.length, 1);
    assert.equal(pull2.messages[0].id, send2.message.id);
    const finalEmailCount = h.emailsSent.length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.emailsSent.length, finalEmailCount);
  } finally {
    await h.cleanup();
  }
});

test('Gemini hot-standby bridges 15m email cooldown with <1s zero-email follow-ups and precision cooldown fallback on disconnect', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 360,
    geminiStandbyMinIdleGraceMs: 80,
    geminiStandbyBetweenSliceMs: 120,
    geminiHotHandoffFallbackMs: 70,
    geminiStandbyMaxWaitSec: 2,
    geminiRetryDelaysMs: [],
  });
  try {
    const send1 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Cold start message' }),
    })).json();
    assert.equal(send1.ok, true);
    assert.equal(h.emailsSent.length, 1);

    const pull1 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(pull1.messages.length, 1);

    const rep1 = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: pull1.messages[0].turn_id, content: 'First reply', final: true },
    })).body.result.structuredContent;
    assert.equal(rep1.ok, true);
    assert.equal(rep1.hot_standby.should_standby, true);

    const standbyPromise = h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', after_seq: rep1.hot_standby.next_after_seq, wait_seconds: 2 },
    });
    await new Promise((r) => setTimeout(r, 25));
    const stWarm = await (await fetch(`${h.base}/api/gemini/status`)).json();
    assert.equal(stWarm.doorbell.warmOnline, true);

    const t0 = Date.now();
    const send2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Instant hot follow-up' }),
    })).json();
    assert.equal(send2.ok, true);
    assert.equal(send2.message.delivery.provider, 'hot_standby');
    assert.equal(h.emailsSent.length, 1);

    const standbyWake = (await standbyPromise).body.result.structuredContent;
    assert.ok(Date.now() - t0 < 200);
    assert.equal(standbyWake.messages.length, 1);
    assert.equal(standbyWake.messages[0].id, send2.message.id);
    assert.equal(standbyWake.messages[0].turn_status, 'working');

    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: send2.message.turn_id, content: 'Instant reply 2', final: true },
    });

    await new Promise((r) => setTimeout(r, 140));
    const stOffline = await (await fetch(`${h.base}/api/gemini/status`)).json();
    assert.equal(stOffline.doorbell.warmOnline, false);
    assert.ok(stOffline.doorbell.cooldownRemainingSec > 0);

    const send3 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Sent after disconnect inside cooldown' }),
    })).json();
    assert.equal(send3.ok, true);
    assert.equal(send3.message.delivery.status, 'cooldown_scheduled');
    assert.ok(send3.message.delivery.scheduledWakeAt);
    assert.equal(h.emailsSent.length, 1);

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(h.emailsSent.length, 2);
    assert.match(h.emailsSent[1].body.subject, /kind=cooldown_wake/);

    const pull3 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(pull3.messages.length, 1);

    await new Promise((r) => setTimeout(r, 390));
    const rep3 = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: pull3.messages[0].turn_id, content: 'Reply 3', final: true },
    })).body.result.structuredContent;
    await new Promise((r) => setTimeout(r, 100));
    const exitPoll = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', after_seq: rep3.doorbell_seq, wait_seconds: 0 },
    })).body.result.structuredContent;
    assert.equal(exitPoll.hot_standby.should_standby, false);
  } finally {
    await h.cleanup();
  }
});

test('Gemini MCP responses contain zero Sybill-triggering imperative instruction fields across pull, steering, and hot-standby', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 500,
    geminiStandbyMinIdleGraceMs: 200,
    geminiRetryDelaysMs: [],
  });
  try {
    await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'First turn' }),
    });
    const pullRes = await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    });
    const pullBody = pullRes.body.result;
    assert.equal(pullBody.structuredContent.progress_hint, undefined);
    assert.doesNotMatch(pullBody.content[0].text, /MANDATORY DELIVERY|Do NOT end|Immediately call/i);

    // Queue a mid-turn steering message while first turn is working
    await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Mid-turn steering note' }),
    });
    const stRes = await h.mcpCall('tools/call', {
      name: 'companion_update_status',
      arguments: { companion: 'gemini', turn_id: pullBody.structuredContent.messages[0].turn_id, status_text: '执行中' },
    });
    const stBody = stRes.body.result;
    assert.equal(stBody.structuredContent.pending_steering.length, 1);
    assert.equal(stBody.structuredContent.steering_notice, undefined);

    // Final reply while 2nd message is still pending -> immediate hot_standby with zero instruction text
    const rep1 = await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: pullBody.structuredContent.messages[0].turn_id, content: 'Done 1', final: true },
    });
    const rep1Sc = rep1.body.result.structuredContent;
    assert.equal(rep1Sc.hot_standby.should_standby, true);
    assert.equal(rep1Sc.hot_standby.immediate, true);
    assert.equal(rep1Sc.hot_standby.instruction, undefined);
    assert.doesNotMatch(rep1.body.result.content[0].text, /Do NOT end|Immediately call|instruction/i);

    // Drain 2nd message and verify normal hot_standby also has zero instruction text
    const pull2 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', after_seq: 0, wait_seconds: 0 },
    })).body.result.structuredContent;
    assert.equal(pull2.messages.length, 1);
    const rep2 = await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: pull2.messages[0].turn_id, content: 'Done 2', final: true },
    });
    assert.equal(rep2.body.result.structuredContent.hot_standby.should_standby, true);
    assert.equal(rep2.body.result.structuredContent.hot_standby.instruction, undefined);
  } finally {
    await h.cleanup();
  }
});

test('Gemini worst-case: HTTP mid-poll abort drops warmOnline immediately + 8s watchdog falls back in-cooldown and post-15m', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 260,
    geminiStandbyMinIdleGraceMs: 1600,
    geminiStandbyBetweenSliceMs: 200,
    geminiHotHandoffFallbackMs: 60,
    geminiStandbyMaxWaitSec: 3,
    geminiRetryDelaysMs: [],
  });
  try {
    // 1. Cold start -> enter long-poll -> abort HTTP socket mid-poll
    await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Cold wake' }),
    });
    const pull1 = (await h.mcpCall('tools/call', { name: 'companion_check_pending', arguments: { companion: 'gemini' } })).body.result.structuredContent;
    const rep1 = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: pull1.messages[0].turn_id, content: 'Reply 1', final: true },
    })).body.result.structuredContent;

    const ac = new AbortController();
    const abortedPoll = fetch(`${h.base}/companions/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-owner-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 99, method: 'tools/call',
        params: { name: 'companion_check_pending', arguments: { companion: 'gemini', after_seq: rep1.doorbell_seq, wait_seconds: 3 } },
      }),
      signal: ac.signal,
    }).catch(() => null);

    await new Promise((r) => setTimeout(r, 30));
    const stDuring = await (await fetch(`${h.base}/api/gemini/status`)).json();
    assert.equal(stDuring.doorbell.warmOnline, true);
    assert.equal(stDuring.doorbell.activeWaiters, 1);

    // Abort client connection -> warmOnline MUST drop to false immediately (no 200ms phantom between-slice grace!)
    ac.abort();
    await abortedPoll;
    await new Promise((r) => setTimeout(r, 35));
    const stAfterAbort = await (await fetch(`${h.base}/api/gemini/status`)).json();
    assert.equal(stAfterAbort.doorbell.activeWaiters, 0);
    assert.equal(stAfterAbort.doorbell.warmOnline, false);

    // 2. Re-enter normal short slice so between-slice grace is active, then wait past 15m cooldown (260ms)
    // and test post-15m watchdog rollover when Gemini hits single-turn step cap and never calls check_pending again!
    await new Promise((r) => setTimeout(r, 250));
    await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', after_seq: rep1.doorbell_seq, wait_seconds: 1 },
    });
    // Waiter finished 1s slice cleanly; between-slice grace (200ms) is now warmOnline=true AND cooldownRemainingSec === 0 (post-15m!)
    const stBetween = await (await fetch(`${h.base}/api/gemini/status`)).json();
    assert.equal(stBetween.doorbell.warmOnline, true);
    assert.equal(stBetween.doorbell.cooldownRemainingSec, 0);

    const emailsBefore = h.emailsSent.length;
    const sendPost15m = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Post-15m message right as turn hit step limit' }),
    })).json();
    assert.equal(sendPost15m.message.delivery.provider, 'hot_standby');
    assert.equal(h.emailsSent.length, emailsBefore);

    // Gemini never picks up -> after 60ms watchdog, because >15m cooldown already expired, email fires IMMEDIATELY!
    await new Promise((r) => setTimeout(r, 95));
    assert.equal(h.emailsSent.length, emailsBefore + 1);
    assert.match(h.emailsSent.at(-1).body.subject, /kind=message/);
  } finally {
    await h.cleanup();
  }
});

test('Gemini worst-case: manual resend during active 15m cooldown probes once without cancelling precision cooldown_wake, and uses hot_standby when warm', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 320,
    geminiStandbyMinIdleGraceMs: 120,
    geminiStandbyBetweenSliceMs: 30,
    geminiRetryDelaysMs: [55, 55],
  });
  try {
    // 1. Trigger initial email wake to start 320ms cooldown
    await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Wake 1' }),
    });
    const pull1 = (await h.mcpCall('tools/call', { name: 'companion_check_pending', arguments: { companion: 'gemini' } })).body.result.structuredContent;
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: pull1.messages[0].turn_id, content: 'Reply 1', final: true },
    });
    assert.equal(h.emailsSent.length, 1);

    // 2. Offline inside cooldown -> send message 2 -> cooldown_scheduled
    const send2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Msg 2 in cooldown' }),
    })).json();
    assert.equal(send2.message.delivery.status, 'cooldown_scheduled');
    assert.equal(h.emailsSent.length, 1);

    // 3. User clicks manual Resend inside cooldown -> sends 1 probe email (kind=resend), suppresses 55ms dead-zone retries, preserves cooldown_scheduled!
    const resendRes = await (await fetch(`${h.base}/api/gemini/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: send2.message.id }),
    })).json();
    assert.equal(resendRes.ok, true);
    assert.equal(resendRes.message.delivery.status, 'cooldown_scheduled');
    assert.ok(resendRes.message.delivery.scheduledWakeAt);
    assert.equal(h.emailsSent.length, 2);
    assert.match(h.emailsSent[1].body.subject, /kind=resend/);

    // After 120ms (past 2 x 55ms retry intervals, still inside 320ms cooldown), ZERO dead-zone retry spam!
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.emailsSent.length, 2);

    // Once 320ms cooldown expires, precision kind=cooldown_wake STILL fires!
    await new Promise((r) => setTimeout(r, 230));
    assert.ok(h.emailsSent.length >= 3);
    assert.match(h.emailsSent[2].body.subject, /kind=cooldown_wake/);
  } finally {
    await h.cleanup();
  }
});

test('Gemini worst-case: process restart mid-cooldown rehydrates pending cooldown_wake timer + post-15m reading grace extends hot-standby cleanly', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 300,
    geminiStandbyMinIdleGraceMs: 220,
    geminiStandbyBetweenSliceMs: 60,
    geminiRetryDelaysMs: [],
  });
  let hub2 = null;
  try {
    await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Msg 1' }),
    });
    const pull1 = (await h.mcpCall('tools/call', { name: 'companion_check_pending', arguments: { companion: 'gemini' } })).body.result.structuredContent;
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', turn_id: pull1.messages[0].turn_id, content: 'Reply 1', final: true },
    });

    // Queue Msg 2 inside cooldown -> status=cooldown_scheduled persisted to disk
    const send2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Msg 2 persisted before server restart' }),
    })).json();
    assert.equal(send2.message.delivery.status, 'cooldown_scheduled');
    assert.equal(h.emailsSent.length, 1);

    // Simulate process restart: close hub 1 (clears all in-memory timers!) and boot hub 2 on the same geminiStateDir
    await h.hub.close();
    const restartEmails = [];
    hub2 = createCompanionsHub({
      config: {
        geminiStateDir: h.geminiStateDir,
        geminiResendApiKey: 're_mock_test',
        geminiDoorbellFrom: 'Codex Web Doorbell <onboarding@example.net>',
        geminiDoorbellTo: 'owner@example.com',
      },
      geminiCooldownMs: 300,
      geminiStandbyMinIdleGraceMs: 220,
      geminiStandbyBetweenSliceMs: 60,
      geminiRetryDelaysMs: [],
      emailDoorbellTransport: async (url, opts) => {
        restartEmails.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ id: 'rehydrated_wake_1' }) };
      },
    });
    await hub2.init();

    // Wait for remaining cooldown -> hub2 MUST fire rehydrated kind=cooldown_wake!
    await new Promise((r) => setTimeout(r, 340));
    assert.equal(restartEmails.length, 1);
    assert.match(restartEmails[0].subject, /kind=cooldown_wake/);

    // Now test post-15m reading buffer: pick up Msg 2, wait until 300ms cooldown is 0, post reply -> reading grace (220ms) keeps hot-standby alive past 15m!
    const pull2 = (await hub2.mcp.handleJsonRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'companion_check_pending', arguments: { companion: 'gemini' } },
    }, { principal: 'owner' })).result.structuredContent;
    assert.equal(pull2.messages.length, 1);

    await new Promise((r) => setTimeout(r, 320));
    const rep2 = (await hub2.mcp.handleJsonRpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'companion_post_reply', arguments: { companion: 'gemini', turn_id: pull2.messages[0].turn_id, content: 'Reply past 15m', final: true } },
    }, { principal: 'owner' })).result.structuredContent;
    assert.equal(rep2.hot_standby.cooldown_remaining_sec, 0);
    assert.equal(rep2.hot_standby.should_standby, true);
    assert.ok(rep2.hot_standby.standby_remaining_sec >= 1);

    // Wait past 220ms reading grace -> cleanly exits with should_standby === false!
    await new Promise((r) => setTimeout(r, 250));
    const exitCheck = (await hub2.mcp.handleJsonRpc({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'companion_check_pending', arguments: { companion: 'gemini', after_seq: rep2.doorbell_seq, wait_seconds: 0 } },
    }, { principal: 'owner' })).result.structuredContent;
    assert.equal(exitCheck.hot_standby.should_standby, false);
  } finally {
    if (hub2) await hub2.close();
    await h.cleanup();
  }
});

test('Gemini busy working turn stays warmOnline across threads without false cooldown and still falls back if abandoned after finish', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 360,
    geminiStandbyMinIdleGraceMs: 120,
    geminiStandbyBetweenSliceMs: 40,
    geminiStandbyMaxWaitSec: 1,
    geminiHotHandoffFallbackMs: 55,
    geminiDrainDelayMs: 25,
    geminiRetryDelaysMs: [60],
  });
  try {
    // 1. Cold-start msg 1 on main -> triggers initial email & starts 360ms cooldown
    const send1 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Long running task on main' }),
    })).json();
    assert.equal(send1.ok, true);
    assert.equal(h.emailsSent.length, 1);

    // Pick up msg 1 -> Gemini is now actively working on main (NOT in standby long-poll)
    const pull1 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(pull1.messages.length, 1);
    assert.equal(pull1.messages[0].turn_status, 'working');

    // Wait longer than geminiStandbyBetweenSliceMs (40ms) while still working
    await new Promise((r) => setTimeout(r, 75));
    const stBusy = await (await fetch(`${h.base}/api/gemini/status`)).json();
    assert.equal(stBusy.doorbell.warmOnline, true);

    // 2. Owner opens a NEW thread ('ops') while main is busy -> MUST use hot_standby, NOT cooldown_scheduled!
    const sendOps = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'ops', title: '运维', text: 'Message in second thread while main busy' }),
    })).json();
    assert.equal(sendOps.ok, true);
    assert.equal(sendOps.message.delivery.provider, 'hot_standby');
    assert.equal(sendOps.message.delivery.status, 'delivered');
    assert.equal(h.emailsSent.length, 1);

    // Even after geminiHotHandoffFallbackMs (55ms) elapses while main is STILL working, watchdog re-arms without false cooldown!
    await new Promise((r) => setTimeout(r, 85));
    const opsMsgsStillBusy = (await (await fetch(`${h.base}/api/gemini/state?thread_id=ops`)).json()).messages;
    assert.equal(opsMsgsStillBusy[0].delivery.provider, 'hot_standby');
    assert.equal(opsMsgsStillBusy[0].delivery.status, 'delivered');
    assert.equal(h.emailsSent.length, 1);

    // 3. Finish main turn -> reply signals immediate pending work, and Gemini picks up 'ops' with zero emails
    const rep1 = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'main', turn_id: pull1.messages[0].turn_id, content: 'Main done', final: true },
    })).body.result.structuredContent;
    assert.equal(rep1.pending_count, 1);
    assert.equal(rep1.hot_standby.should_standby, true);
    assert.equal(rep1.hot_standby.immediate, true);

    const pullOps = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(pullOps.messages.length, 1);
    assert.equal(pullOps.messages[0].thread_id, 'ops');
    assert.equal(h.emailsSent.length, 1);

    // 4. Worst-case safety net: another msg arrives on 'ops2' while 'ops' is working, then 'ops' finishes and Gemini disconnects!
    const sendOps2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'ops2', title: '运维2', text: 'Queued then abandoned' }),
    })).json();
    assert.equal(sendOps2.message.delivery.provider, 'hot_standby');

    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'ops', turn_id: pullOps.messages[0].turn_id, content: 'Ops done', final: true },
    });

    // Gemini never calls companion_check_pending again -> after drain + cooldown expires, fallback wake MUST fire for ops2!
    await new Promise((r) => setTimeout(r, 320));
    assert.ok(h.emailsSent.length >= 2, `Expected fallback email for abandoned ops2 thread, got ${h.emailsSent.length}`);
    assert.match(h.emailsSent.at(-1).body.subject, /thread=ops2/);
  } finally {
    await h.cleanup();
  }
});

test('Gemini hot-standby resets idle_slices and extends reading grace across non-main subthreads', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 360,
    geminiStandbyMinIdleGraceMs: 420,
    geminiStandbyBetweenSliceMs: 60,
    geminiStandbyMaxWaitSec: 1,
    geminiStandbyMaxIdleSlices: 2,
    geminiRetryDelaysMs: [],
  });
  try {
    // 1. Cold-start on non-main thread 'project'
    const send1 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'project', title: 'Project', text: 'First msg in subthread' }),
    })).json();
    assert.equal(send1.ok, true);
    assert.equal(h.emailsSent.length, 1);

    const pull1 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    const rep1 = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'project', turn_id: pull1.messages[0].turn_id, content: 'Subthread reply 1', final: true },
    })).body.result.structuredContent;
    assert.equal(rep1.hot_standby.should_standby, true);
    assert.equal(rep1.hot_standby.idle_slices, 0);

    // 2. One global empty standby slice -> idle_slices becomes 1 (< maxSlices 2)
    const slice1 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', after_seq: rep1.doorbell_seq, wait_seconds: 0.05 },
    })).body.result.structuredContent;
    assert.equal(slice1.hot_standby.idle_slices, 1);
    assert.equal(slice1.hot_standby.should_standby, true);

    // 3. Second turn on non-main thread 'project' MUST reset global idle_slices back to 0 (not accumulate to 2 and prematurely exit!)
    const send2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'project', text: 'Follow-up in subthread' }),
    })).json();
    assert.equal(send2.message.delivery.provider, 'hot_standby');

    const pull2 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', after_seq: rep1.doorbell_seq },
    })).body.result.structuredContent;
    assert.equal(pull2.messages.length, 1);

    // Wait past initial 360ms email cooldown before posting reply 2 so reading grace from 'project' must carry global standby!
    await new Promise((r) => setTimeout(r, 380));
    const rep2 = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'project', turn_id: pull2.messages[0].turn_id, content: 'Subthread reply 2', final: true },
    })).body.result.structuredContent;
    assert.equal(rep2.hot_standby.cooldown_remaining_sec, 0);
    assert.equal(rep2.hot_standby.should_standby, true);
    assert.equal(rep2.hot_standby.idle_slices, 0);

    // Next global standby slice sees idle_slices = 1 (< 2) AND reading grace from 'project' -> stays warm!
    const sliceAfterRep2 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', after_seq: rep2.doorbell_seq, wait_seconds: 0.05 },
    })).body.result.structuredContent;
    assert.equal(sliceAfterRep2.hot_standby.idle_slices, 1);
    assert.equal(sliceAfterRep2.hot_standby.should_standby, true);
  } finally {
    await h.cleanup();
  }
});

test('Gemini cooldown_scheduled message can be withdrawn cleanly, cancelling cooldown wake timer and rejecting already-working turns', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 240,
    geminiStandbyMinIdleGraceMs: 0,
    geminiStandbyBetweenSliceMs: 20,
    geminiRetryDelaysMs: [],
  });
  try {
    // 1. Cold-start turn 1 -> triggers initial email & starts 240ms cooldown, then Gemini exits
    await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'project', title: 'Project', text: 'Turn 1' }),
    });
    const pull1 = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;

    // Cannot withdraw a turn that Gemini has already picked up ('working')!
    const rejectWorking = await fetch(`${h.base}/api/gemini/withdraw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: pull1.messages[0].id }),
    });
    assert.equal(rejectWorking.status, 409);

    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'project', turn_id: pull1.messages[0].turn_id, content: 'Done 1', final: true },
    });

    // 2. Send Turn 2 while offline inside cooldown -> status=cooldown_scheduled
    const send2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        thread_id: 'project',
        text: 'Withdraw me back to composer',
      }),
    })).json();
    assert.equal(send2.message.delivery.status, 'cooldown_scheduled');
    assert.equal(h.emailsSent.length, 1);

    // 3. Withdraw Turn 2 -> removes message, clears activeRun, cancels scheduled cooldown wake email!
    const bootSnapshot = async () => (await (await fetch(`${h.base}/api/gemini/config`)).json()).snapshot;
    assert.equal(h.geminiApi.getSnapshot().runs.project.turn_id, send2.message.turn_id);
    const wRes = await fetch(`${h.base}/api/gemini/withdraw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: send2.message.id }),
    });
    assert.equal(wRes.status, 200);
    const wBody = await wRes.json();
    assert.equal(wBody.ok, true);
    assert.equal(wBody.withdrawn.content, 'Withdraw me back to composer');
    assert.equal(wBody.activeRun, null);

    // Boot and EventSource reconnect must agree even before opening this topic.
    for (const snapshot of [await bootSnapshot(), h.geminiApi.getSnapshot()]) {
      assert.equal(snapshot.runs.project, undefined, 'withdrawn turn was replayed on startup');
      assert.equal(snapshot.threads.find(t => t.id === 'project').activeRun, null);
    }
    const stateAfter = await (await fetch(`${h.base}/api/gemini/state?thread_id=project`)).json();
    assert.equal(stateAfter.messages.some((m) => m.id === send2.message.id), false);
    assert.equal(stateAfter.activeRun, null);

    // Wait past 240ms cooldown -> NO cooldown_wake email should fire!
    await new Promise((r) => setTimeout(r, 290));
    assert.equal(h.emailsSent.length, 1);
    assert.equal((await bootSnapshot()).doorbell.cooldownRemainingSec, 0);
    assert.equal(h.geminiApi.getSnapshot().doorbell.cooldownRemainingSec, 0);
  } finally {
    await h.cleanup();
  }
});

test('Delayed empty cold-pull after mid-turn drain records Google email cooldown and returns hot_standby advice', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 260,
    geminiStandbyMinIdleGraceMs: 0,
    geminiStandbyBetweenSliceMs: 20,
    geminiRetryDelaysMs: [],
  });
  try {
    // 1. Gemini starts a proactive working run on main via companion_update_status -> warmOnline = true!
    await h.mcpCall('tools/call', {
      name: 'companion_update_status',
      arguments: {
        companion: 'gemini',
        thread_id: 'main',
        turn_id: 'turn_gemini_proactive_1',
        state: 'working',
        status_text: 'Building Windows RdpSync...',
      },
    });

    // Owner steering message sent while proactive run is active MUST route via hot_standby (zero interrupting email!)
    const steerSend = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: '进度如何了' }),
    })).json();
    assert.equal(steerSend.message.delivery.provider, 'hot_standby');
    assert.equal(h.emailsSent.length, 0);

    // Next status update receives pending_steering; then Gemini drains and replies to both
    const st2 = (await h.mcpCall('tools/call', {
      name: 'companion_update_status',
      arguments: {
        companion: 'gemini',
        thread_id: 'main',
        turn_id: 'turn_gemini_proactive_1',
        state: 'working',
        status_text: 'Syncing progress...',
      },
    })).body.result.structuredContent;
    assert.equal(st2.pending_steering.length, 1);

    // Force an explicit resend email while proactive run is still working so an email beacon is queued in Gmail,
    // then drain the message mid-turn (wasWarmBeforePull === true -> pendingEmailSentAt stays unconsumed!)
    await fetch(`${h.base}/api/gemini/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: steerSend.message.id }),
    });
    assert.equal(h.emailsSent.length, 1);

    const midPull = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(midPull.messages.length, 1);

    // Finish both turns and wait past the initial 260ms window so only the delayed cold schedule wake can start a fresh cooldown
    await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'main', turn_id: steerSend.message.turn_id, content: 'Steer done', final: true },
    });
    await h.mcpCall('tools/call', {
      name: 'companion_update_status',
      arguments: { companion: 'gemini', thread_id: 'main', turn_id: 'turn_gemini_proactive_1', state: 'done', status_text: 'Done' },
    });
    await new Promise((r) => setTimeout(r, 290));

    // 2. Now Google's queued email-triggered schedule finally fires cold (after_seq=0) on an EMPTY queue!
    const delayedColdPull = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(delayedColdPull.messages.length, 0);
    assert.equal(delayedColdPull.hot_standby.should_standby, true);
    assert.ok(delayedColdPull.hot_standby.cooldown_remaining_sec >= 1);

    // Suppose Gemini exits anyway (e.g. user said stop) -> new owner message 20ms later MUST enter cooldown_scheduled
    // and fire cooldown_wake after the 260ms cooldown expires!
    await new Promise((r) => setTimeout(r, 30));
    const afterStopSend = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: '剩下的交给dot干 你监管 动手吧' }),
    })).json();
    assert.equal(afterStopSend.message.delivery.status, 'cooldown_scheduled');
    assert.equal(h.emailsSent.length, 1);

    await new Promise((r) => setTimeout(r, 280));
    assert.equal(h.emailsSent.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('Manual wait_seconds=0 peek on stale delivered message anchors cooldown to deliveredAt instead of inventing fresh 15m cooldown', async () => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 220,
    geminiStandbyMinIdleGraceMs: 0,
    geminiStandbyBetweenSliceMs: 20,
    geminiRetryDelaysMs: [],
  });
  try {
    const send1 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Old email message' }),
    })).json();
    assert.equal(h.emailsSent.length, 1);

    // Wait until the real 220ms email cooldown from send1 has ALREADY expired!
    await new Promise((r) => setTimeout(r, 250));

    // Manual Gemini chat turn peeks with wait_seconds: 0 and replies without entering hot_standby
    const peek = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', wait_seconds: 0 },
    })).body.result.structuredContent;
    assert.equal(peek.messages.length, 1);

    const rep = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'main', turn_id: send1.message.turn_id, content: 'Manual reply', final: true },
    })).body.result.structuredContent;
    assert.equal(rep.hot_standby.cooldown_remaining_sec, 0);

    // Sending a new message right afterwards MUST send email immediately (NOT fake cooldown_scheduled!)
    const send2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: '剩下的交给 dot 干，你监管和复核' }),
    })).json();
    assert.equal(send2.message.delivery.status, 'delivered');
    assert.equal(h.emailsSent.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('Concurrent tasks round-trip reference bytes, replacements, generated media, interruption and timeout on all embedded companions', { timeout: 30000 }, async t => {
  const h = await startEmbeddedHarness();
  t.after(() => h.cleanup());
  const { hub, tmpRoot } = h;
  const notes = [], requests = [];
  const bridge = new ExternalAgentBridge({
    env: { ...process.env, CWEB_COMPANION_APPROVAL_HINT_MS: '65', CWEB_COMPANION_TURN_TIMEOUT_MS: '2200' },
    getStateDir: () => tmpRoot,
    publishNotification: note => notes.push(structuredClone(note)),
    publishServerRequest: r => requests.push(r),
    publishServerRequestsCleared() {},
  });
  bridge.setCompanionsHub(hub);
  await h.mcpCall('events/subscribe', { name: 'message.created', delivery: {
    mode: 'webhook', url: 'https://events.openai.example/hook', secret: VALID_WHSEC,
  } });
  const inputFile = path.join(tmpRoot, '.cweb-uploads/upload-0123456789/file-0123456789-reference.png');
  const bytes = Buffer.from(TINY_PNG_B64, 'base64');
  await fsp.mkdir(path.dirname(inputFile), { recursive: true });
  await fsp.writeFile(inputFile, bytes);
  const pending = [];
  for (const workspaceId of ['charts', 'report']) for (const model of ['dots/openai-dot', 'muse/meta-muse', 'gemini/google-gemini']) {
    const companion = model.split('/')[0];
    const adapter = hub[companion];
    const threadId = workspaceId + '-' + companion;
    // A target-less simulated card can only be attributed after the other Gemini run ends.
    if (workspaceId === 'report' && companion === 'gemini') await pending[2].settle();
    const tid = 'cweb_' + threadId;
    const frames = [];
    const unsub = adapter.subscribe(ev => { if (ev.stream && ev.threadId === tid) frames.push(ev.stream); });
    t.after(unsub);
    async function start(input = [{ type: 'text', text: 'offline test' }]) {
      const started = await bridge.startExternalTurn({
        threadId, stateDir: tmpRoot, params: { threadId, cwd: tmpRoot, input, model },
        codex: { request: async () => ({ thread: { turns: [] } }) },
      });
      for (let n = 0; n < 100 && !adapter.getThreadState(tid).activeRun?.turn_id; ++n) await waitForCompanion(10);
      const turn_id = adapter.getThreadState(tid).activeRun?.turn_id;
      assert.ok(turn_id, companion + ' did not receive task');
      const tool = async (name, args) => (await h.mcpCall('tools/call', { name, arguments: { companion, thread_id: tid, turn_id, ...args } })).body.result.structuredContent;
      const snapshot = () => adapter.getTurnStatus({ threadId: tid, turnId: turn_id });
      const settle = async () => {
        for (let n = 0; n < 400 && bridge.activeTurn(threadId, tmpRoot); ++n) await waitForCompanion(10);
        const ledger = await bridge.readLedger(threadId, tmpRoot, { readonly: true });
        return ledger.externalTurns.find(turn => turn.id === started.turn.id);
      };
      return { tool, snapshot, settle, turn_id, local: started.turn.id };
    }

    const flow = await start([
      { type: 'text', text: 'reference\n- ' + inputFile + '\n- ' + path.join(tmpRoot, 'untrusted.txt') },
      { type: 'image', url: 'data:image/png;base64,' + TINY_PNG_B64 },
    ]);
    const remote = hub[companion + 'Store'].state.messages.find(m => m.turn_id === flow.turn_id);
    assert.equal(remote.attachments.length, 1);
    const file = await adapter.readMedia(remote.attachments[0].stored_name);
    assert.deepEqual(file.buffer, bytes);
    const read = await h.mcpCall('tools/call', { name: 'companion_read_thread', arguments: { companion, thread_id: tid } });
    const ref = read.body.result.structuredContent.messages.find(m => m.turn_id === flow.turn_id).attachments[0];
    assert.equal(ref.inline_included, true);
    if (companion === 'gemini') assert.ok(ref.temp_download_url);
    else assert.equal(read.body.result.content.find(c => c.type === 'image').data, TINY_PNG_B64);
    assert.ok(!remote.content.includes(inputFile));
    const status = (text, hint = false) => flow.tool('companion_update_status', {
      status_text: text, approval_hint: hint, approval_url: 'https://gemini.google.com/app/sample',
    });
    await status('waiting', true);
    await waitForCompanion(95);
    const cards = () => requests.filter(req => req.params.threadId === threadId);
    assert.equal(cards().length, 1);
    bridge.respondToServerRequest(cards()[0].id, { answers: {} });
    await status('waiting', true);
    await waitForCompanion(90);
    assert.equal(cards().length, 1, 'same approval must not reopen after dismissal');
    await status('working');
    await status('second', true);
    await waitForCompanion(90);
    assert.equal(cards().length, 2);
    for (const content of ['first', 'first part', 'revision']) {
      await flow.tool('companion_post_reply', { final: false, content });
    }
    assert.equal(bridge.pendingServerRequests(tmpRoot).length, 0);
    // An empty form must not pick a default action or dismiss a blocking question.
    const decision = await flow.tool('companion_request_interaction', {
      title: '请选择', prompt: 'fixture only', kind: 'approval',
      buttons: [{ id: 'accept', label: '允许' }, { id: 'decline', label: '拒绝' }],
    });
    const iid = decision.interaction_id;
    assert.ok(iid);
    const question = bridge.pendingServerRequests(tmpRoot).find(r => r.params.threadId === threadId);
    assert.equal(question.params.questions[0].id, iid);
    assert.equal(bridge.respondToServerRequest(question.id, { answers: {} }), null);
    assert.equal(bridge.hasPendingServerRequest(question.id), true);
    const lookup = () => hub[companion + 'Store'].state.interactions.find(i => i.id === iid);
    const submit = body => adapter.request('/v1/' + companion + '/interact', {
      method: 'POST', body: { interaction_id: iid, ...body },
    });
    assert.equal((await submit({})).status, 400);
    assert.equal((await submit({ action_id: 'accept', label: '拒绝' })).status, 400);
    assert.equal((await submit({ action_id: 'accept', thread_id: 'main' })).status, 409);
    assert.equal(lookup().status, 'pending');
    assert.ok(bridge.respondToServerRequest(question.id, { answers: { [iid]: { answers: ['拒绝'] } } }));
    for (let n = 0; n < 30 && lookup().status === 'pending'; ++n) await waitForCompanion(10);
    assert.equal((await submit({ action_id: 'accept' })).status, 409);
    assert.equal(lookup().resolution.action_id, 'decline');
    assert.equal(lookup().turn_id, flow.turn_id);
    assert.equal(bridge.hasPendingServerRequest(question.id), false);
    if (workspaceId === 'report' && companion === 'gemini') {
      let pendingCard = true;
      const probe = createGeminiBridgeHandler({
        config: {}, json: (_, status, data) => data, requireAuth: () => true, companionsHub: hub,
        cardPollMs: 15, cardProbe: async () => ({ target: 'a'.repeat(24), id: 'test-card', pending: pendingCard }),
      });
      t.after(() => probe.stopEventRelay());
      probe.startEventRelay();
      await status('supplied an update');
      const verified = () => bridge.pendingServerRequests(tmpRoot).find(r => r.params.companionApproval?.verified);
      for (let n = 0; n < 50 && !verified(); ++n) await waitForCompanion(10);
      assert.equal(verified()?.params.threadId, threadId);
      assert.equal(probe.getSnapshot().runs?.[tid], undefined);
      assert.equal(flow.snapshot().status, 'needs_approval');
      const receipt = hub.geminiStore.state.messages.find(m => m.role === 'user' && m.turn_id === flow.turn_id);
      receipt.progress.last_progress_at = new Date(Date.now() - 40 * 60_000).toISOString();
      assert.equal(hub.geminiStore.expireStaleWorking(), 0);
      assert.equal(flow.snapshot().status, 'needs_approval');
      await status('same task');
      assert.equal(verified()?.params.threadId, threadId, 'a heartbeat cannot clear an observed card');
      pendingCard = false;
      for (let n = 0; n < 50 && verified(); ++n) await waitForCompanion(10);
      assert.equal(verified(), undefined);
      assert.equal(hub.geminiStore.expireStaleWorking(), 0);
      assert.equal(flow.snapshot().status, 'running');
      probe.stopEventRelay();
    }
    const finalReply = await flow.tool('companion_post_reply', {
      final: true, media: [
        { kind: 'image', url: pathToFileURL(path.join(resolveFlowOutputsDir(), 'art.png')).href },
        { kind: 'video', url: '/api/flow/outputs/movie.mp4' },
        { kind: 'image', url: path.join(resolveFlowOutputsDir(), 'bare.jpg') },
        { kind: 'image', url: '/etc/passwd' },
      ], links: [{ title: 'Full', url: 'https://example.org/full' }],
    });
    assert.deepEqual(finalReply.rejected_media, ['/etc/passwd']);
    assert.match(finalReply.media_warning || '', /rejected/i);
    const turn = await flow.settle();
    assert.equal(turn.status, 'completed');
    const reply = turn.items.find(item => item.type === 'agentMessage');
    assert.deepEqual(reply.media.map(m => m.kind), ['image', 'video', 'image']);
    assert.match(reply.text, /art\.png.*movie\.mp4.*bare\.jpg.*example\.org/s);
    const textFrames = frames.filter(f => ['append', 'replace', 'final'].includes(f.kind));
    assert.deepEqual(textFrames.slice(-4).map(f => f.kind), ['append', 'append', 'replace', 'final']);
    assert.equal(textFrames.at(-3).delta, ' part');
    assert.ok(notes.some(n => n.params.threadId === threadId && n.params.kind === 'replace' && n.params.item.text === 'revision'));
    const stale = await flow.tool('companion_post_reply', { final: false, content: 'late draft' });
    assert.equal(stale.ignored, true);
    assert.equal(flow.snapshot().status, 'completed');
    assert.equal(adapter.getThreadState(tid).activeRun, null);
    const run = await start([{ type: 'text', text: 'inline only' }, { type: 'image', url: 'data:image/png;base64,' + TINY_PNG_B64 }]);
    const inline = hub[companion + 'Store'].state.messages.find(m => m.turn_id === run.turn_id);
    assert.equal(inline.attachments.length, 1);
    assert.deepEqual((await adapter.readMedia(inline.attachments[0].stored_name)).buffer, bytes);
    await run.tool('companion_update_status', { status_text: 'running' });
    assert.equal(bridge.interruptTurn(threadId, run.local, tmpRoot).interrupted, true);
    assert.equal((await run.settle()).status, 'interrupted');
    assert.equal(run.snapshot().status, 'interrupted');
    const next = await start();
    const late = await run.tool('companion_post_reply', { content: 'late' });
    assert.equal(late.error, 'TURN_STOPPED');
    assert.equal(late.stop_requested, true);
    assert.equal(adapter.getThreadState(tid).activeRun.turn_id, next.turn_id);
    await next.tool('companion_post_reply', { final: false, content: 'preserved work' });
    pending.push(next);
  }
  for (const stopped of pending) {
    const expired = await stopped.settle();
    assert.equal(expired.status, 'failed');
    assert.ok(expired.items.some(i => i.type === 'agentMessage' && i.text === 'preserved work'));
    assert.equal(stopped.snapshot().status, 'timed_out');
    const after = await stopped.tool('companion_update_status', { status_text: 'stale' });
    assert.equal(after.error, 'TURN_STOPPED');
  }
  assert.equal(bridge.companionTurnWaiters.size, 0);
});

test('companion pickup events keep the shared browser awake through approval and release it on stop or completion', async t => {
  const h = await startEmbeddedHarness();
  const calls = [];
  const browser = createCloudBrowserHandler({
    config: { cloudBrowserUrl: 'https://browser.example', cloudBrowserAdminUrl: 'http://127.0.0.1:18926', cloudBrowserAdminToken: 'fixture' },
    json: (_, status, data) => data, requireAuth: () => true,
    fetchImpl: async url => {
      if (url.endsWith('/internal/wake')) calls.push(url);
      return Response.json({ running: true });
    },
  });
  browser.monitorCompanions(h.hub);
  t.after(async () => { browser.stopMonitoring(); await h.cleanup(); });
  const active = async () => (await browser({ method: 'GET' }, {}, new URL('http://localhost/api/cloud-browser/config'))).keptAwakeBy;
  const tool = async (companion, name, extra = {}) => (await h.mcpCall('tools/call', {
    name, arguments: { companion, thread_id: 'main', ...extra },
  })).body.result.structuredContent;
  const turns = {};
  for (const key of ['muse', 'gemini']) {
    const { message } = await h.hub[key].sendScheduled({ threadId: 'main', text: 'offline monitor' });
    turns[key] = message.turn_id;
  }
  assert.deepEqual(await active(), []);
  await tool('gemini', 'companion_check_pending');
  assert.deepEqual(await active(), ['gemini']);
  await tool('muse', 'companion_check_pending');
  await tool('gemini', 'companion_update_status', { turn_id: turns.gemini, state: 'waiting_human', approval_hint: true });
  await h.mcpCall('events/subscribe', { name: 'message.created', delivery: {
    mode: 'webhook', url: 'https://events.openai.example/hook', secret: VALID_WHSEC,
  } });
  const dots = await h.hub.dots.sendScheduled({ threadId: 'main', text: 'offline monitor' });
  assert.deepEqual(await active(), ['dots', 'muse', 'gemini']);
  assert.equal(calls.length, 1);
  assert.ok(h.hub.gemini.cancelTurn({ threadId: 'main', turnId: turns.gemini }));
  await tool('muse', 'companion_post_reply', { turn_id: turns.muse, content: 'done', final: true });
  assert.deepEqual(await active(), ['dots']);
  await tool('dots', 'companion_post_reply', { turn_id: dots.message.turn_id, content: 'done', final: true });
  assert.deepEqual(await active(), []);
  assert.equal(calls.length, 1);
});

for (const speculativeApprovalHints of [false, true]) {
  test(`standalone companion clears approval on draft and stops only the live turn (speculation=${speculativeApprovalHints})`, async t => {
    const h = await startEmbeddedHarness({ speculativeApprovalHints });
    t.after(() => h.cleanup());
    await h.mcpCall('events/subscribe', { name: 'message.created', delivery: {
      mode: 'webhook', url: 'https://events.openai.example/hook', secret: VALID_WHSEC,
    } });
    for (const companion of ['dots', 'gemini', 'muse']) {
      const adapter = h.hub[companion];
      const thread_id = 'main';
      const { message: { turn_id } } = await adapter.sendScheduled({ threadId: thread_id, text: 'offline standalone' });
      const tool = async (name, args) => (await h.mcpCall('tools/call', {
        name, arguments: { companion, thread_id, turn_id, ...args },
      })).body.result.structuredContent;
      const stop = id => fetch(h.base + '/api/' + companion + '/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ thread_id, turn_id: id }),
      });
      const events = h[companion + 'Events'];
      await tool('companion_update_status', { status_text: 'waiting', approval_hint: true });
      const current = events.filter(ev => ev.run?.turn_id === turn_id).at(-1)?.run;
      assert.equal(current?.approval_hint, speculativeApprovalHints, companion + ' approval hint');
      await tool('companion_post_reply', { content: 'draft', final: false });
      assert.equal(events.filter(ev => ev.run?.turn_id === turn_id).at(-1)?.run.approval_hint, false, companion + ' resumed');
      assert.equal((await stop('stale')).status, 409);
      assert.equal(adapter.getThreadState(thread_id).activeRun.turn_id, turn_id);
      assert.equal((await stop(turn_id)).status, 200);
      assert.equal((await stop(turn_id)).status, 409);
      const snap = adapter.getTurnStatus({ threadId: thread_id, turnId: turn_id });
      assert.equal(snap.status, 'interrupted');
      assert.equal(snap.reply, null);
      assert.equal(snap.draft, 'draft');
      assert.ok(events.some(ev => ev.type === 'turn_stopped' && ev.turn_id === turn_id));
      assert.equal((await tool('companion_post_reply', { content: 'obsolete' })).error, 'TURN_STOPPED');
      assert.equal(adapter.getThreadState(thread_id).activeRun, null);
    }
  });
}

test('interrupt during a Dots webhook failure prevents redelivery', async t => {
  const transport = Promise.withResolvers();
  const h = await startEmbeddedHarness({ onWebhook: () => transport.promise });
  t.after(() => h.cleanup());
  await h.mcpCall('events/subscribe', { name: 'message.created', delivery: {
    mode: 'webhook', url: 'https://events.openai.example/hook', secret: VALID_WHSEC,
  } });
  const dots = h.hub.dots;
  const sending = dots.sendScheduled({ threadId: 'main', text: 'offline retry test' });
  const turnId = dots.getThreadState('main').activeRun.turn_id;
  assert.ok(dots.cancelTurn({ threadId: 'main', turnId, reason: 'interrupted' }));
  transport.resolve({ status: 503, body: '{}' });
  assert.equal((await sending).delivery.status, 'cancelled');
  assert.equal(h.webhooksReceived.length, 1);
  assert.equal(dots.getTurnStatus({ threadId: 'main', turnId }).status, 'interrupted');
});

test('Gemini dual-lane split isolates Agent main ([CWEB-AGENT-DOORBELL]) from scheduled topics ([CWEB-GEMINI-DOORBELL]) across pull, standby, and cooldown', async () => {
  const h = await startEmbeddedHarness({
    geminiAgentMainDoorbellTag: '[CWEB-AGENT-DOORBELL]',
    geminiCooldownMs: 400,
    geminiStandbyMinIdleGraceMs: 180,
    geminiStandbyBetweenSliceMs: 60,
    geminiStandbyMaxWaitSec: 1,
    geminiHotHandoffFallbackMs: 80,
    geminiRetryDelaysMs: [],
  });
  try {
    // 1. Sending on 'main' rings [CWEB-AGENT-DOORBELL]; sending on 'ops' rings [CWEB-GEMINI-DOORBELL] independently.
    const sendMain = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Hello Gemini Agent' }),
    })).json();
    assert.equal(sendMain.ok, true);
    assert.equal(h.emailsSent.length, 1);
    assert.match(h.emailsSent[0].body.subject, /^\[CWEB-AGENT-DOORBELL\] seq=\d+ thread=main kind=message$/);
    assert.match(h.emailsSent[0].body.text, /thread_id="main"/);

    const sendOps = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'ops', title: '运维', text: 'Hello scheduled Gemini' }),
    })).json();
    assert.equal(sendOps.ok, true);
    assert.equal(h.emailsSent.length, 2);
    assert.match(h.emailsSent[1].body.subject, /^\[CWEB-GEMINI-DOORBELL\] seq=\d+ thread=ops kind=message$/);

    // 2. Legacy scheduled rule (no thread_id) MUST NOT steal 'main' — it only receives 'ops'.
    const pullScheduled = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini' },
    })).body.result.structuredContent;
    assert.equal(pullScheduled.messages.length, 1);
    assert.equal(pullScheduled.messages[0].thread_id, 'ops');

    // 3. Agent rule (thread_id: 'main') ONLY receives 'main'.
    const pullAgent = (await h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', thread_id: 'main' },
    })).body.result.structuredContent;
    assert.equal(pullAgent.messages.length, 1);
    assert.equal(pullAgent.messages[0].thread_id, 'main');

    // 4. Reply on 'main' reports lane-scoped pending_count (0) and hot_standby with thread_id: 'main'.
    const repMain = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'main', turn_id: pullAgent.messages[0].turn_id, content: 'Agent reply 1', final: true },
    })).body.result.structuredContent;
    assert.equal(repMain.ok, true);
    assert.equal(repMain.pending_count, 0);
    assert.equal(repMain.hot_standby.should_standby, true);
    assert.equal(repMain.hot_standby.thread_id, 'main');

    // 5. While 'ops' is STILL working (scheduled lane warm), Agent exits standby -> sending on 'main' MUST NOT hijack scheduled lane;
    //    and while Agent enters standby long-poll, sending on 'main' wakes Agent via hot_standby while sending on 'ops2' wakes scheduled lane!
    const agentWaitPromise = h.mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: { companion: 'gemini', thread_id: 'main', after_seq: repMain.doorbell_seq, wait_seconds: 1 },
    });
    await new Promise((r) => setTimeout(r, 30));

    const stWhileAgentWaiting = await (await fetch(`${h.base}/api/gemini/status`)).json();
    assert.equal(stWhileAgentWaiting.doorbell.agentMainDoorbellTag, '[CWEB-AGENT-DOORBELL]');
    assert.equal(stWhileAgentWaiting.doorbell.lanes.agent.warmOnline, true);
    assert.equal(stWhileAgentWaiting.doorbell.lanes.agent.activeWaiters, 1);
    assert.equal(stWhileAgentWaiting.doorbell.lanes.scheduled.activeWaiters, 0);

    // Send on 'ops2' while Agent is waiting -> MUST NOT wake Agent waiter; uses scheduled lane (warm because 'ops' is working)!
    const sendOps2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'ops2', title: 'Project', text: 'Second scheduled topic' }),
    })).json();
    assert.equal(sendOps2.ok, true);
    assert.equal(sendOps2.message.delivery.provider, 'hot_standby');

    // Send on 'main' -> immediately wakes Agent's waiting standby call with ONLY 'main'!
    const sendMain2 = await (await fetch(`${h.base}/api/gemini/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'main', text: 'Hot follow-up to Agent' }),
    })).json();
    assert.equal(sendMain2.ok, true);
    assert.equal(sendMain2.message.delivery.provider, 'hot_standby');
    assert.equal(h.emailsSent.length, 2);

    const agentWoken = (await agentWaitPromise).body.result.structuredContent;
    assert.equal(agentWoken.messages.length, 1);
    assert.equal(agentWoken.messages[0].thread_id, 'main');
    assert.equal(agentWoken.messages[0].content, 'Hot follow-up to Agent');

    // 6. Finish 'ops' reply -> pending_count counts ONLY scheduled lane ('ops2' = 1), ignoring 'main' working turn!
    const repOps = (await h.mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: { companion: 'gemini', thread_id: 'ops', turn_id: pullScheduled.messages[0].turn_id, content: 'Ops reply 1', final: true },
    })).body.result.structuredContent;
    assert.equal(repOps.pending_count, 1);
    assert.equal(repOps.hot_standby.immediate, true);
    assert.equal(repOps.hot_standby.thread_id, undefined);
  } finally {
    await h.cleanup();
  }
});

test('independent Gemini channels register once, isolate concurrent long polls, replies and schedules and survive reload', async t => {
  const h = await startEmbeddedHarness({ geminiCooldownMs: 90000, geminiRetryDelaysMs: [] });
  t.after(() => h.cleanup());
  const call = async (name, args) => (await h.mcpCall('tools/call', {
    name: 'companion_' + name, arguments: { companion: 'gemini', ...args },
  })).body.result.structuredContent;
  const pull = args => call('check_pending', args);
  const post = async (path, body) => (await fetch(h.base + '/api/gemini/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  const a = await post('channels', { action: 'create', title: 'Research' });
  assert.match(a.channelId, /^ch_/);
  assert.equal((await post('channels', { action: 'upgrade', thread_id: 'main' })).error, 'INVALID_THREAD');
  const web = { channel_id: 'ch_updates', channel_name: 'From web', wait_seconds: 0 };
  const b = await pull(web);
  assert.equal(b.doorbell_tag, '[CWEB-GM-ch_updates]');
  assert.equal((await pull(web)).thread_id, b.thread_id);
  assert.equal((await pull({ channel_id: 'ch_typo' })).error, 'UNKNOWN_CHANNEL');
  assert.equal((await pull({ channel_id: b.channel_id, thread_id: a.threadId })).error, 'CHANNEL_MISMATCH');
  assert.equal((await pull({ thread_id: a.threadId })).error, 'CHANNEL_ID_REQUIRED');
  assert.equal((await pull({ thread_id: '../bad' })).error, 'INVALID_THREAD_ID');
  const { gemini: adapter } = h.hub;
  const send = (threadId, text) => adapter.sendScheduled({ threadId, text, taskId: 'job-' + text });
  const [one, two] = await Promise.all([send(a.threadId, 'a1'), send(b.thread_id, 'b1')]);
  assert.equal(h.emailsSent.length, 2);
  for (const id of [a.channelId, web.channel_id]) {
    const mail = h.emailsSent.find(m => m.body.subject.startsWith('[CWEB-GM-' + id + ']')).body;
    assert.ok(mail.text.includes('channel_id="' + id + '"'));
  }
  const legacy = await send('old', 'old1');
  assert.deepEqual((await pull({})).messages.map(m => m.thread_id), ['old']);
  assert.equal((await post('channels', { action: 'upgrade', thread_id: 'old' })).error, 'CHANNEL_BUSY');
  const pa = await pull({ channel_id: a.channelId });
  assert.deepEqual(pa.messages.map(m => m.turn_id), [one.message.turn_id]);
  let meta = adapter.getScheduleMeta().threads;
  assert.equal(meta.find(m => m.rawId === a.threadId).channel.warmOnline, true);
  assert.equal(meta.find(m => m.rawId === b.thread_id).channel.cooldownRemainingSec, 0);
  const pb = await pull({ channel_id: web.channel_id });
  assert.deepEqual(pb.messages.map(m => m.turn_id), [two.message.turn_id]);
  assert.equal((await call('post_reply', { thread_id: b.thread_id, turn_id: one.message.turn_id, content: 'wrong' })).error, 'THREAD_TURN_MISMATCH');
  const finish = ({ message: m }) => call('post_reply', { thread_id: m.thread_id, turn_id: m.turn_id, final: true, content: 'final' });
  const ra = await finish(one);
  const rb = await finish(two);
  assert.equal(ra.pending_count, 0);
  assert.equal(rb.hot_standby.channel_id, web.channel_id);
  assert.equal(ra.hot_standby.channel_id, a.channelId);
  assert.equal(adapter.getTurnStatus({ threadId: b.thread_id, turnId: two.message.turn_id }).status, 'completed');
  await finish(legacy);
  const upgraded = await post('channels', { action: 'upgrade', thread_id: 'old' });
  assert.equal(upgraded.threadId, 'old');
  assert.equal(adapter.listThreads().find(x => x.id === 'old').messageCount, 2);
  const poll = reply => pull({ channel_id: reply.hot_standby.channel_id,
    after_seq: reply.hot_standby.next_after_seq, wait_seconds: 2 });
  const waitA = poll(ra);
  const waitB = poll(rb);
  for (let n = 0; n < 100 && adapter.getSidebarState().doorbell.activeWaiters < 2; n++) await waitForCompanion(5);
  assert.equal(adapter.getSidebarState().doorbell.activeWaiters, 2);
  await send(a.threadId, 'a2');
  assert.deepEqual((await waitA).messages.map(m => m.thread_id), [a.threadId]);
  assert.equal(adapter.getSidebarState().doorbell.lanes[web.channel_id].activeWaiters, 1);
  await send(b.thread_id, 'b2');
  assert.deepEqual((await waitB).messages.map(m => m.thread_id), [b.thread_id]);
  assert.equal(h.emailsSent.length, 3);
  await h.hub.geminiStore.flush();
  const restored = new GeminiStore({ stateDir: h.geminiStateDir });
  await restored.init();
  assert.equal(restored.channels.forThread('old').id, upgraded.channelId);
  assert.equal(restored.channels.forThread(a.threadId).id, a.channelId);
  assert.ok(restored.getLiveness(a.channelId).lastEmailWakeAt);
  assert.equal(restored.countPending({ lane: 'scheduled' }), 0);
  assert.equal(restored.countPending({ lane: a.channelId }), 1);
  await restored.flush();
});

test('Gemini post_reply(final: true) during an active hot-standby loop refreshes warm grace so long turns do not flash into cooldown', async (t) => {
  const h = await startEmbeddedHarness({
    geminiCooldownMs: 60_000,
    geminiStandbyMinIdleGraceMs: 60_000,
    geminiStandbyBetweenSliceMs: 120,
    geminiHotHandoffFallbackMs: 80,
    geminiRetryDelaysMs: [],
  });
  t.after(() => h.cleanup());

  // 1. Cold-start turn 1 on 'ops' (scheduled lane) -> triggers email & starts cooldown
  const send1 = await (await fetch(`${h.base}/api/gemini/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ thread_id: 'ops', title: '运维', text: 'First turn' }),
  })).json();
  assert.equal(send1.ok, true);
  assert.equal(h.emailsSent.length, 1);

  const pull1 = (await h.mcpCall('tools/call', {
    name: 'companion_check_pending',
    arguments: { companion: 'gemini' },
  })).body.result.structuredContent;
  assert.equal(pull1.messages.length, 1);

  const rep1 = (await h.mcpCall('tools/call', {
    name: 'companion_post_reply',
    arguments: { companion: 'gemini', thread_id: 'ops', turn_id: pull1.messages[0].turn_id, content: 'Done 1', final: true },
  })).body.result.structuredContent;
  assert.equal(rep1.hot_standby?.should_standby, true);

  // 2. Gemini enters active hot-standby loop
  const waitPromise = h.mcpCall('tools/call', {
    name: 'companion_check_pending',
    arguments: {
      companion: 'gemini',
      after_seq: rep1.hot_standby.next_after_seq,
      wait_seconds: 5,
    },
  });
  for (let i = 0; i < 40; i += 1) {
    const st = await (await fetch(`${h.base}/api/gemini/status`)).json();
    if (st.doorbell.lanes.scheduled.activeWaiters === 1) break;
    await new Promise((r) => setTimeout(r, 10));
  }

  // 3. Hot follow-up wakes standby waiter, then turn takes longer than geminiStandbyBetweenSliceMs (120ms)
  const send2 = await (await fetch(`${h.base}/api/gemini/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ thread_id: 'ops', text: 'Hot follow-up' }),
  })).json();
  assert.equal(send2.message.delivery.provider, 'hot_standby');
  assert.equal(h.emailsSent.length, 1);

  const pull2 = (await waitPromise).body.result.structuredContent;
  assert.equal(pull2.messages.length, 1);

  // Sleep longer than between-slice grace (120ms) while turn 2 is working (simulates >30s turn)
  await new Promise((r) => setTimeout(r, 200));
  const rep2 = (await h.mcpCall('tools/call', {
    name: 'companion_post_reply',
    arguments: { companion: 'gemini', thread_id: 'ops', turn_id: pull2.messages[0].turn_id, content: 'Done 2', final: true },
  })).body.result.structuredContent;
  assert.equal(rep2.hot_standby?.should_standby, true);

  // Immediately after post_reply, warmOnline MUST remain true (refreshed grace) instead of flashing cooldown!
  const stAfterRep2 = await (await fetch(`${h.base}/api/gemini/status`)).json();
  assert.equal(stAfterRep2.doorbell.lanes.scheduled.warmOnline, true);
  assert.ok(stAfterRep2.doorbell.lanes.scheduled.cooldownRemainingSec > 0);

  // Another quick follow-up sent before Gemini starts its next standby poll uses hot_standby, not cooldown_scheduled
  const send3 = await (await fetch(`${h.base}/api/gemini/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ thread_id: 'ops', text: 'Quick follow-up right after reply' }),
  })).json();
  assert.equal(send3.message.delivery.provider, 'hot_standby');
  assert.equal(send3.message.delivery.status, 'delivered');
  assert.equal(h.emailsSent.length, 1);

  const pull3 = (await h.mcpCall('tools/call', {
    name: 'companion_check_pending',
    arguments: { companion: 'gemini' },
  })).body.result.structuredContent;
  assert.equal(pull3.messages.length, 1);
  const rep3 = (await h.mcpCall('tools/call', {
    name: 'companion_post_reply',
    arguments: { companion: 'gemini', thread_id: 'ops', turn_id: pull3.messages[0].turn_id, content: 'Done 3', final: true },
  })).body.result.structuredContent;
  assert.equal(rep3.hot_standby?.should_standby, true);

  // 4. If Gemini truly exits without starting a new standby poll, warmOnline expires cleanly after graceMs
  await new Promise((r) => setTimeout(r, 180));
  const stExpired = await (await fetch(`${h.base}/api/gemini/status`)).json();
  assert.equal(stExpired.doorbell.lanes.scheduled.warmOnline, false);
});
