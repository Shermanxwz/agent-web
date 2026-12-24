import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCompanionsHub } from '../src/companions/hub.mjs';
import { Schedules } from '../src/schedules.mjs';
import { ScheduleWorker } from '../src/schedule-worker.mjs';

const VALID_WHSEC = `whsec_${crypto.randomBytes(32).toString('base64')}`;

test('Dots scheduled dispatch E2E: ScheduleWorker -> sendScheduled -> MCP webhook -> companion_post_reply -> Schedules completed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-dots-sched-'));
  const dotsStateDir = path.join(tmpDir, 'dots');
  const dbPath = path.join(tmpDir, 'schedules.sqlite');
  const webhooks = [];

  const hub = createCompanionsHub({
    config: {
      dotsStateDir,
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
    webhookTransport: async (url, bodyBuf) => {
      const parsed = JSON.parse(Buffer.from(bodyBuf).toString('utf8'));
      if (parsed.type === 'verification') {
        return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
      }
      webhooks.push({ url, payload: parsed });
      return { status: 200, body: '{}' };
    },
    retryDelaysMs: [10],
  });
  await hub.init();

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (await hub.handlePublicRequest(req, res, url)) return;
    res.writeHead(404); res.end('not found');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  async function mcpCall(method, params = {}) {
    const resp = await fetch(`${baseUrl}/companions/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer valid-owner-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  }

  // 1. Register Dots MCP Events subscription via real MCP JSON-RPC
  const subRes = await mcpCall('events/subscribe', {
    name: 'message.created',
    delivery: { mode: 'webhook', url: 'https://hooks.openai.test/dots', secret: VALID_WHSEC },
  });
  assert.ok(subRes?.result?.subscriptionId || subRes?.result?.id);
  assert.equal(hub.dots.isOnline().online, true);

  let now = Date.parse('2026-12-09T00:00:00Z');
  const schedules = new Schedules(dbPath, { now: () => now });
  const unsub = hub.dots.subscribe((ev) => {
    if (ev?.type === 'reply' && ev.final && ev.threadId && ev.message?.turn_id) {
      schedules.observeTurn(`dots:${ev.threadId}`, ev.message.turn_id, 'completed', '');
    }
  });

  const worker = new ScheduleWorker({
    store: schedules,
    dispatch: async ({ id, job }) => {
      const tid = job.targetThreadId.slice(5);
      const wireThreadId = `dots:${tid}`;
      schedules.attach(id, wireThreadId);
      const out = await hub.dots.sendScheduled({
        threadId: tid,
        title: job.targetThreadTitle || job.name,
        text: job.prompt,
        taskId: `cweb-sched-${id}`,
      });
      assert.equal(out.delivery.status, 'delivered');
      schedules.accepted(id, out.message.turn_id);
    },
    recover: async (run) => {
      const tid = run.thread.slice(5);
      const snap = hub.dots.getTurnStatus({ threadId: tid, turnId: run.turn });
      if (snap?.status === 'completed') return { id: run.turn, status: 'completed' };
      return null;
    },
  });

  try {
    // 2. Create cron job bound to selected Dots topic `dots:sample-studioalpha`
    const job = schedules.save('', '', {
      name: 'studioalpha · Project 广告夜间复核',
      prompt: '执行 Studioalpha 夜间策略复核',
      model: 'dots/openai-dot',
      zone: 'Asia/Hong_Kong',
      kind: 'cron',
      cron: '25 0 * * *',
      targetThreadId: 'dots:sample-studioalpha',
      targetThreadTitle: 'Studioalpha · 广告定时',
    });

    // 3. Advance clock past due time -> ScheduleWorker dispatches -> webhook delivered
    now = job.next + 1000;
    await worker.iterate();

    assert.equal(webhooks.length, 1);
    const data = webhooks[0].payload?.data || webhooks[0].payload?.payload || webhooks[0].payload;
    assert.equal(data.thread_id, 'sample-studioalpha');
    assert.ok(data.turn_id);

    const running = schedules.history('', job.id, 1)[0];
    assert.equal(running.status, 'running');
    assert.equal(running.thread, 'dots:sample-studioalpha');
    assert.equal(running.turn, data.turn_id);
    assert.ok(hub.dots.listThreads().some((t) => t.id === 'sample-studioalpha' && t.title === 'Studioalpha · 广告定时'));

    // 4. Simulate Dot posting final reply via real MCP tools/call(companion_post_reply)
    const replyRpc = await mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: {
        companion: 'dots',
        thread_id: 'sample-studioalpha',
        turn_id: data.turn_id,
        content: '# Studioalpha 夜间复核完成\n实时查询与 7 日对账无异常。',
        final: true,
      },
    });
    assert.equal(replyRpc?.result?.isError, undefined);

    // 5. Verify Schedules automatically settled to completed with finished timestamp
    const finished = schedules.history('', job.id, 1)[0];
    assert.equal(finished.status, 'completed');
    assert.ok(finished.finished > 0);
    assert.equal(hub.dots.getTurnStatus({ threadId: 'sample-studioalpha', turnId: data.turn_id }).status, 'completed');
  } finally {
    unsub();
    worker.stop();
    schedules.close();
    await new Promise((r) => srv.close(r));
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Muse & Gemini scheduled dispatch E2E: ScheduleWorker -> sendScheduled -> companion_post_reply -> Schedules completed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-companions-sched-'));
  const museStateDir = path.join(tmpDir, 'muse');
  const geminiStateDir = path.join(tmpDir, 'gemini');
  const dbPath = path.join(tmpDir, 'schedules.sqlite');
  const emailsSent = [];

  const hub = createCompanionsHub({
    config: {
      museStateDir,
      geminiStateDir,
      museDoorbellId: 'test-doorbell-id',
      geminiResendApiKey: 're_mock_test',
      geminiDoorbellFrom: 'Codex Web Doorbell <onboarding@example.net>',
      geminiDoorbellTo: 'owner@example.com',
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
    emailDoorbellTransport: async (url, opts) => {
      emailsSent.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ id: `email_mock_${emailsSent.length}` }) };
    },
  });
  await hub.init();

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (await hub.handlePublicRequest(req, res, url)) return;
    res.writeHead(404); res.end('not found');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  async function mcpCall(method, params = {}) {
    const resp = await fetch(`${baseUrl}/companions/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer valid-owner-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  }

  let now = Date.parse('2026-12-09T00:00:00Z');
  const schedules = new Schedules(dbPath, { now: () => now });
  const unsubMuse = hub.muse.subscribe((ev) => {
    if (ev?.type === 'assistant_message' && ev.message?.final !== false && ev.threadId && ev.message?.turn_id) {
      schedules.observeTurn(`muse:${ev.threadId}`, ev.message.turn_id, 'completed', '');
    }
  });
  const unsubGemini = hub.gemini.subscribe((ev) => {
    if (ev?.type === 'reply' && ev.final && ev.threadId && ev.message?.turn_id) {
      schedules.observeTurn(`gemini:${ev.threadId}`, ev.message.turn_id, 'completed', '');
    }
  });

  const worker = new ScheduleWorker({
    store: schedules,
    dispatch: async ({ id, job }) => {
      const key = job.model.startsWith('muse/') ? 'muse' : 'gemini';
      const adapter = hub[key];
      const tid = job.targetThreadId.slice(key.length + 1);
      const wireThreadId = `${key}:${tid}`;
      schedules.attach(id, wireThreadId);
      const out = await adapter.sendScheduled({
        threadId: tid,
        title: job.targetThreadTitle || job.name,
        text: job.prompt,
        taskId: `cweb-sched-${id}`,
      });
      if (key === 'gemini') assert.equal(out.delivery.ok, true);
      schedules.accepted(id, out.message.turn_id);
    },
    recover: async (run) => {
      const key = run.model.startsWith('muse/') ? 'muse' : 'gemini';
      const tid = run.thread.slice(key.length + 1);
      const snap = hub[key].getTurnStatus({ threadId: tid, turnId: run.turn });
      if (snap?.status === 'completed') return { id: run.turn, status: 'completed' };
      return null;
    },
  });

  try {
    // Muse doorbell poll makes Muse online
    const pollAc = new AbortController();
    const pollPromise = fetch(`${baseUrl}/companions/doorbell/test-doorbell-id?since=0&wait=5`, { signal: pollAc.signal }).catch(() => null);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hub.muse.isOnline().online, true);
    assert.equal(hub.gemini.isOnline().online, true);

    const oldName = 'J.A.R.V.I.S (Muse)';
    hub.museStore.updateProfile({ name: oldName });
    const museMeta = hub.muse.getScheduleMeta();
    assert.equal(museMeta.companion, 'muse');
    assert.equal(museMeta.profile.name, 'Muse (Meta)');
    assert.equal(hub.museStore.getProfile().name, oldName);
    hub.museStore.updateProfile({ name: 'Task assistant' });
    assert.equal(hub.muse.getScheduleMeta().profile.name, 'Task assistant');
    assert.equal(museMeta.model, 'muse/meta-muse');
    assert.equal(museMeta.online, true);
    const geminiMeta = hub.gemini.getScheduleMeta();
    assert.equal(geminiMeta.companion, 'gemini');
    assert.equal(geminiMeta.model, 'gemini/google-gemini');
    assert.equal(geminiMeta.online, true);

    const museJob = schedules.save('', '', {
      name: 'Muse · 每日巡检',
      prompt: '执行 Muse 定时巡检',
      model: 'muse/meta-muse',
      zone: 'Asia/Hong_Kong',
      kind: 'cron',
      cron: '0 9 * * *',
      targetThreadId: 'muse:ops-daily',
      targetThreadTitle: 'Muse 巡检',
    });
    hub.geminiStore.ensureThread('weekly-brief', 'Gemini 调研');
    const channel = hub.geminiStore.channels.add({ threadId: 'weekly-brief' });
    const geminiJob = schedules.save('', '', {
      name: 'Gemini · 每周调研',
      prompt: '执行 Gemini 定时调研',
      model: 'gemini/google-gemini',
      zone: 'Asia/Hong_Kong',
      kind: 'cron',
      cron: '0 9 * * *',
      targetThreadId: 'gemini:weekly-brief',
      targetThreadTitle: 'Gemini 调研',
    });

    now = Math.max(museJob.next, geminiJob.next) + 1000;
    await worker.iterate();
    pollAc.abort();
    await pollPromise;

    assert.equal(emailsSent.length, 1);
    const museRun = schedules.history('', museJob.id, 1)[0];
    const geminiRun = schedules.history('', geminiJob.id, 1)[0];
    assert.equal(museRun.status, 'running');
    assert.equal(museRun.thread, 'muse:ops-daily');
    assert.equal(geminiRun.status, 'running');
    assert.equal(geminiRun.thread, 'gemini:weekly-brief');
    assert.ok(hub.muse.listThreads().some((t) => t.id === 'ops-daily' && t.title === 'Muse 巡检'));
    assert.ok(hub.gemini.listThreads().some((t) => t.id === 'weekly-brief' && t.title === 'Gemini 调研'));

    // Both companions post final replies via real MCP JSON-RPC
    const museReply = await mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: {
        companion: 'muse',
        thread_id: 'ops-daily',
        turn_id: museRun.turn,
        content: '# Muse 巡检完成\n全部正常。',
        final: true,
      },
    });
    assert.equal(museReply?.result?.isError, undefined);

    const shared = await mcpCall('tools/call', { name: 'companion_check_pending',
      arguments: { companion: 'gemini', wait_seconds: 0 } });
    assert.equal(shared.result.structuredContent.messages.length, 0);
    const pickup = await mcpCall('tools/call', { name: 'companion_check_pending',
      arguments: { companion: 'gemini', channel_id: channel.id } });
    assert.equal(pickup.result.structuredContent.messages[0].turn_id, geminiRun.turn);
    const geminiReply = await mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: {
        companion: 'gemini',
        thread_id: 'weekly-brief',
        turn_id: geminiRun.turn,
        content: '# Gemini 调研完成\n要点已汇总。',
        final: true,
      },
    });
    assert.equal(geminiReply?.result?.isError, undefined);

    assert.equal(schedules.history('', museJob.id, 1)[0].status, 'completed');
    assert.equal(schedules.history('', geminiJob.id, 1)[0].status, 'completed');
    assert.equal(hub.muse.getTurnStatus({ threadId: 'ops-daily', turnId: museRun.turn }).status, 'completed');
    assert.equal(hub.gemini.getTurnStatus({ threadId: 'weekly-brief', turnId: geminiRun.turn }).status, 'completed');
  } finally {
    unsubMuse();
    unsubGemini();
    worker.stop();
    schedules.close();
    await new Promise((r) => srv.close(r));
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cross-thread and cross-agent isolation guards block reply drift and Origin-mismatched pulls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-iso-guard-'));
  const hub = createCompanionsHub({
    config: {
      dotsStateDir: path.join(tmpDir, 'dots'),
      museStateDir: path.join(tmpDir, 'muse'),
      geminiStateDir: path.join(tmpDir, 'gemini'),
      museDoorbellId: 'iso-doorbell',
      geminiResendApiKey: 're_mock_iso',
      geminiDoorbellFrom: 'Codex Web <onboarding@example.net>',
      geminiDoorbellTo: 'owner@example.com',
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
    webhookTransport: async (_url, bodyBuf) => {
      const parsed = JSON.parse(Buffer.from(bodyBuf).toString('utf8'));
      if (parsed.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
      return { status: 200, body: '{}' };
    },
    emailDoorbellTransport: async () => ({ ok: true, status: 200, json: async () => ({ id: 'mail_1' }) }),
    retryDelaysMs: [10],
  });
  await hub.init();

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (await hub.handlePublicRequest(req, res, url)) return;
    res.writeHead(404); res.end('not found');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  async function mcpCall(method, params = {}, extraHeaders = {}) {
    const resp = await fetch(`${baseUrl}/companions/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer valid-owner-token',
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  }

  try {
    // Subscribe Dots and create distinct Studioalpha & Studiobeta turns
    await mcpCall('events/subscribe', {
      name: 'message.created',
      delivery: { mode: 'webhook', url: 'https://hooks.openai.test/dots', secret: VALID_WHSEC },
    });
    const bOut = await hub.dots.sendScheduled({ threadId: 'sample-studioalpha', title: 'Studioalpha', text: 'Studioalpha only' });
    const sOut = await hub.dots.sendScheduled({ threadId: 'sample-studiobeta', title: 'studiobeta', text: 'Studiobeta only' });

    // 1. Cross-thread reply attempt (Studioalpha turn_id sent with Studiobeta thread_id) -> MUST BE BLOCKED!
    const crossThread = await mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: {
        companion: 'dots',
        thread_id: 'sample-studiobeta',
        turn_id: bOut.message.turn_id,
        content: 'SHOULD BE BLOCKED',
        final: true,
      },
    });
    assert.equal(crossThread?.result?.isError, true);
    assert.match(JSON.stringify(crossThread), /THREAD_TURN_MISMATCH/);
    assert.equal(hub.dotsStore.getMessages('sample-studiobeta').filter((m) => m.role === 'assistant').length, 0);

    // 2. Cross-companion reply attempt (Muse companion with Dots turn_id) -> MUST BE BLOCKED!
    const crossAgent = await mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: {
        companion: 'muse',
        thread_id: 'sample-studioalpha',
        turn_id: bOut.message.turn_id,
        content: 'WRONG AGENT',
        final: true,
      },
    });
    assert.equal(crossAgent?.result?.isError, true);
    assert.match(JSON.stringify(crossAgent), /COMPANION_MISMATCH/);

    // 3. Omitted thread_id with valid Studioalpha turn_id -> MUST AUTO-PIN to sample-studioalpha (never leak to main)!
    const autoPinned = await mcpCall('tools/call', {
      name: 'companion_post_reply',
      arguments: {
        companion: 'dots',
        turn_id: bOut.message.turn_id,
        content: 'Studioalpha pinned reply',
        final: true,
      },
    });
    assert.equal(autoPinned?.result?.isError, undefined);
    assert.equal(autoPinned?.result?.structuredContent?.thread_id, 'sample-studioalpha');
    assert.equal(hub.dotsStore.getMessages('main').filter((m) => m.content === 'Studioalpha pinned reply').length, 0);
    assert.equal(hub.dotsStore.getMessages('sample-studioalpha').filter((m) => m.content === 'Studioalpha pinned reply').length, 1);

    // 4. Origin callerHint precedence: Gemini calling companion_check_pending WITHOUT explicit companion pulls Gemini, NOT Muse!
    await hub.muse.sendScheduled({ threadId: 'main', text: 'Muse secret prompt' });
    await hub.gemini.sendScheduled({ threadId: 'main', text: 'Gemini prompt' });

    const geminiPull = await mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: {},
    }, { Origin: 'https://gemini.google.com' });
    assert.equal(geminiPull?.result?.isError, false);
    assert.equal(geminiPull?.result?.structuredContent?.companion, 'gemini');
    assert.equal(geminiPull?.result?.structuredContent?.messages?.length, 1);
    assert.equal(geminiPull?.result?.structuredContent?.messages?.[0]?.content, 'Gemini prompt');

    // 5. Dots Origin calling companion_check_pending without explicit companion must NOT pull Muse!
    const dotsPull = await mcpCall('tools/call', {
      name: 'companion_check_pending',
      arguments: {},
    }, { Origin: 'https://chatgpt.com' });
    assert.equal(dotsPull?.result?.isError, true);
    assert.match(JSON.stringify(dotsPull), /UNSUPPORTED_FOR_COMPANION/);
    // Muse secret prompt must STILL be untouched & pending for Muse!
    assert.equal(hub.museStore.countPending(), 1);
    assert.ok(sOut.message.turn_id);
  } finally {
    await new Promise((r) => srv.close(r));
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Dots subscriptions default to 30d refreshBefore and never locally self-expire without unsubscribe or 410 Gone', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-dots-sub-ttl-'));
  const { DotsStore } = await import('../src/companions/dots-store.mjs');
  const store = new DotsStore({ stateDir: tmpDir });
  t.after(async () => {
    try {
      await store.flush({ verify: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const before = Date.now();
  const sub = store.upsertSubscription({
    principal: 'owner',
    name: 'message.created',
    args: {},
    callbackUrl: 'https://api.openai.com/v1/mcp/webhooks/sub_1',
    secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64'),
  });
  const grantedMs = Date.parse(sub.refresh_before) - before;
  assert.ok(grantedMs >= 29 * 24 * 60 * 60 * 1000 && grantedMs <= 31 * 24 * 60 * 60 * 1000, `expected ~30d TTL, got ${grantedMs}ms`);

  // Simulate OpenAI missing renewal well past refresh_before
  sub.refresh_before = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  assert.equal(store.listActiveSubscriptions('message.created').length, 1);

  const maint = await store.runMaintenance({ nowMs: Date.now() + 72 * 60 * 60 * 1000 });
  assert.equal(maint.expired_subscriptions, 0);
  assert.equal(store.listActiveSubscriptions('message.created').length, 1);

  // Explicit removal (events/unsubscribe or HTTP 410 Gone) still removes it immediately
  store.removeSubscriptionById(sub.id);
  assert.equal(store.listActiveSubscriptions('message.created').length, 0);
});
