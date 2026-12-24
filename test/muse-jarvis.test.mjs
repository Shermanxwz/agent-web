import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMuseJarvisHandler } from '../src/muse-jarvis.mjs';
import { BlindDoorbell } from '../src/companions/doorbell.mjs';

function mockReqRes(method, urlStr, { authed = true, sameOrigin = true, body = null, headers = {} } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  req._body = body;
  const res = {
    statusCode: 0,
    headers: {},
    chunks: [],
    destroyed: false,
    writableEnded: false,
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      this.headers = { ...hdrs };
    },
    write(chunk) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    end(chunk) {
      if (chunk) this.write(chunk);
      this.writableEnded = true;
    },
  };
  const json = (r, code, payload) => {
    r.writeHead(code, { 'Content-Type': 'application/json' });
    r.end(JSON.stringify(payload));
  };
  const readJson = async (r) => r._body || {};
  const requireAuth = (r, rs) => {
    if (!authed) { json(rs, 401, { error: 'AUTH_REQUIRED' }); return false; }
    return true;
  };
  const requireOrigin = (r, rs) => {
    if (!sameOrigin) { json(rs, 403, { error: 'FORBIDDEN_ORIGIN' }); return false; }
    return true;
  };
  const secureHeaders = (extra = {}) => ({ 'X-Content-Type-Options': 'nosniff', ...extra });
  return { req, res, url: new URL(urlStr, 'https://example.test'), json, readJson, requireAuth, requireOrigin, secureHeaders };
}

function parseResJson(res) {
  return JSON.parse(Buffer.concat(res.chunks).toString('utf8'));
}

test('disabled handler cleanly reports enabled:false and 503 for routes', async () => {
  const ctx = mockReqRes('GET', '/api/muse/config');
  const handler = createMuseJarvisHandler({
    config: { museBaseUrl: '', museApiKey: '' },
    ...ctx,
  });
  await handler(ctx.req, ctx.res, ctx.url);
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(parseResJson(ctx.res).enabled, false);

  const ctx2 = mockReqRes('GET', '/api/muse/state');
  await handler(ctx2.req, ctx2.res, ctx2.url);
  assert.equal(ctx2.res.statusCode, 503);
});

test('maps codex-web-muse-mcp state, threads, and Hook online badge cleanly', async () => {
  const fetchCalls = [];
  const fetchImpl = async (urlStr) => {
    fetchCalls.push(urlStr);
    if (urlStr.endsWith('/v1/muse/usage')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            doorbell: { seq: 3, online: true, activeWaiters: 1 },
            usage: {
              has_subscription: false,
              plan_name: 'Free',
              weekly_used_percent: 23,
              weekly_remaining_percent: 77,
              weekly_resets_at: '2027-12-07T15:53:00Z',
              additional_tokens_used_percent: 0,
              additional_tokens_left: '31B',
              measured_at: '2026-12-04T21:40:00Z',
              source: 'subscription-status',
              reset_passed: false,
            },
          };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          doorbell: { seq: 3, online: true, activeWaiters: 1 },
          thread: { id: 'main', title: '主对话' },
          threads: [{ id: 'main', title: '主对话', updatedAt: '2026-12-04T20:30:00Z', messageCount: 2 }],
          messages: [
            { id: 'm1', role: 'user', content: 'hi', turn_id: 't1', turn_status: 'replied', created_at: '2026-12-04T20:30:00Z', attachments: [] },
            { id: 'm2', role: 'assistant', content: 'hello!', turn_id: 't1', created_at: '2026-12-04T20:30:10Z', links: [{ label: 'Doc', url: 'https://muse.ai/docs' }], followups: ['继续'], media: [{ kind: 'image', url: 'https://example.test/a.png', caption: 'img' }] },
          ],
          activeRun: null,
          interactions: [
            { id: 'int1', kind: 'approval', blocking: true, thread_id: 'main', title: '确认', description: 'desc', status: 'pending', actions: [{ id: 'ok', label: '允许', tone: 'primary' }] },
          ],
        };
      },
    };
  };

  const ctx = mockReqRes('GET', '/api/muse/state');
  const handler = createMuseJarvisHandler({
    config: { museBaseUrl: 'http://127.0.0.1:18777', museApiKey: 'secret-key', museLabel: 'J.A.R.V.I.S' },
    fetchImpl,
    ...ctx,
  });
  await handler(ctx.req, ctx.res, ctx.url);
  assert.equal(ctx.res.statusCode, 200);
  const body = parseResJson(ctx.res);
  assert.equal(body.account_ok, true);
  assert.match(body.account_label, /Hook 在线/);
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[1].media[0].url, 'https://example.test/a.png');
  assert.equal(body.messages[1].links[0].label, 'Doc');
  assert.equal(body.messages[1].followups[0].label, '继续');
  assert.equal(body.pending_interactions.length, 1);
  assert.equal(body.pending_interactions[0].buttons[0].label, '允许');
  const platUsage = await handler.getPlatformUsage();
  assert.equal(platUsage.authenticated, true);
  assert.equal(platUsage.plan, 'Free');
  assert.equal(platUsage.windows[0].remainingPercent, 77);
  assert.equal(platUsage.extraLeft, '31B');
  assert.equal(platUsage.resetPassed, false);
});

test('streams chat reply end-to-end when upstream SSE emits status and final assistant_message', async () => {
  const events = [];
  const pushes = [];
  const pushService = {
    watch: () => {},
    observe: (ev, _, title) => pushes.push({ ev, title }),
  };

  const fetchImpl = async (urlStr) => {
    if (urlStr.endsWith('/v1/muse/send')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            message: { id: 'u1', turn_id: 'turn_live_1', thread_id: 'main' },
            run: { turn_id: 'turn_live_1', thread_id: 'main', phase: '已触发门铃，等待 Muse Hook 唤醒…', started_at: '2026-12-04T20:30:00Z' },
          };
        },
      };
    }
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };

  const ctx = mockReqRes('POST', '/api/muse/chat/stream', {
    body: { message: '测试消息', thread_id: 'main' },
  });
  const handler = createMuseJarvisHandler({
    config: { museBaseUrl: 'http://127.0.0.1:18777', museApiKey: 'secret-key', museLabel: 'J.A.R.V.I.S' },
    fetchImpl,
    pushService,
    onEvent: (ev) => events.push(ev),
    ...ctx,
  });

  await handler(ctx.req, ctx.res, ctx.url);
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(ctx.res.writableEnded, false);

  // Simulate Muse calling muse_update_status then muse_post_reply(final=true)
  handler._handleUpstreamEvent({
    type: 'run_updated',
    run: { turn_id: 'turn_live_1', thread_id: 'main', phase: '正在整理回复', started_at: '2026-12-04T20:30:00Z' },
  });
  handler._handleUpstreamEvent({
    type: 'assistant_message',
    message: {
      id: 'a1',
      turn_id: 'turn_live_1',
      thread_id: 'main',
      role: 'assistant',
      content: '合规闭环成功！',
      final: true,
      proactive: false,
      created_at: '2026-12-04T20:30:08Z',
    },
  });

  assert.equal(ctx.res.writableEnded, true);
  const sseText = Buffer.concat(ctx.res.chunks).toString('utf8');
  assert.match(sseText, /"type":"status".*正在整理回复/);
  assert.match(sseText, /"type":"replace".*合规闭环成功！/);
  assert.match(sseText, /"type":"done"/);
  assert.ok(events.some((e) => e.type === 'done'));
  assert.ok(pushes.some((p) => p.title.includes('合规闭环成功！')));
  handler.stopProactiveMonitor();
});

test('proactive alert fires proactive callback and mobile push without disturbing active turns', async () => {
  const proEvents = [];
  const pushes = [];
  const pushService = {
    watch: () => {},
    observe: (ev, _, title) => pushes.push({ ev, title }),
  };
  const ctx = mockReqRes('GET', '/api/muse/config');
  const handler = createMuseJarvisHandler({
    config: { museBaseUrl: 'http://127.0.0.1:18777', museApiKey: 'secret-key', museLabel: 'J.A.R.V.I.S' },
    pushService,
    ...ctx,
  });
  handler.startProactiveMonitor({ onProactive: (ev) => proEvents.push(ev) });
  handler.stopProactiveMonitor();

  handler._handleUpstreamEvent({
    type: 'assistant_message',
    message: {
      id: 'pro1',
      turn_id: 'proactive_1',
      thread_id: 'main',
      role: 'assistant',
      content: '巡检正常',
      final: true,
      proactive: true,
      source_label: '巡检',
      created_at: '2026-12-04T20:35:00Z',
    },
  });

  assert.equal(proEvents.length, 1);
  assert.equal(proEvents[0].message.content, '巡检正常');
  assert.equal(proEvents[0].message.source_label, '巡检');
  assert.equal(proEvents[0].message.proactive, true);
  assert.ok(pushes.some((p) => p.title.includes('主动提醒(巡检)')));
});

test('BlindDoorbell tracks MCP activity liveness and hydrates persisted timestamps across restart', () => {
  const persisted = [];
  const db = new BlindDoorbell({
    getSeq: () => 52,
    onPersist: (lv) => persisted.push(lv),
  });
  assert.equal(db.getStatus().online, false);

  db.recordMcpActivity();
  const st = db.getStatus();
  assert.equal(st.online, true);
  assert.equal(st.mcpActive, true);
  assert.equal(st.hookPollOnline, false);
  assert.ok(st.lastMcpActivityAt);
  assert.equal(persisted.length, 1);
  db.close();

  // Simulate process restart hydrating recent liveness
  const db2 = new BlindDoorbell({ getSeq: () => 52 });
  db2.hydrateLiveness({ lastMcpActivityAt: new Date().toISOString() });
  assert.equal(db2.getStatus().online, true);
  assert.equal(db2.getStatus().mcpActive, true);
  db2.close();
});

test('normal long-running Muse turns trigger zero blind timer pushes', () => {
  const events = [];
  const pushes = [];
  const pushService = {
    watch: () => {},
    observe: (ev, _, title) => pushes.push({ ev, title }),
  };
  const ctx = mockReqRes('GET', '/api/muse/config');
  const handler = createMuseJarvisHandler({
    config: { museBaseUrl: 'http://127.0.0.1:18777', museApiKey: 'secret-key', museLabel: 'J.A.R.V.I.S' },
    pushService,
    onEvent: (ev) => events.push(ev),
    ...ctx,
  });

  const tenMinsAgoIso = new Date(Date.now() - 600_000).toISOString();

  handler._handleUpstreamEvent({
    type: 'run_updated',
    run: { turn_id: 'turn_wait', thread_id: 'main', status: 'waiting_hook', phase: '等待接单', started_at: tenMinsAgoIso, updated_at: tenMinsAgoIso },
  });
  handler._handleUpstreamEvent({
    type: 'run_updated',
    run: { turn_id: 'turn_long', thread_id: 'main', status: 'running', phase: '正在整理 10 分钟大报表', started_at: tenMinsAgoIso, updated_at: tenMinsAgoIso },
  });

  assert.equal(typeof handler._checkStalledRuns, 'undefined');
  assert.equal(events.filter((e) => e.type === 'run_stalled').length, 0);
  const longStatus = events.find((e) => e.type === 'status' && e.run?.turn_id === 'turn_long');
  assert.equal(longStatus?.run?.approval_hint, false);
  assert.equal(pushes.length, 0);
});

test('Muse approval-hint waits for freeze-confirm window, cancels silently if cleared early, and pushes if still frozen', async () => {
  const events = [];
  const pushes = [];
  const pushService = {
    watch: () => {},
    observe: (ev, _, title) => pushes.push({ ev, title }),
  };
  const ctx = mockReqRes('GET', '/api/muse/config');
  const handler = createMuseJarvisHandler({
    config: { museBaseUrl: 'http://127.0.0.1:18777', museApiKey: 'secret-key', museLabel: 'J.A.R.V.I.S' },
    pushService,
    onEvent: (ev) => events.push(ev),
    approvalConfirmDelayMs: 45,
    speculativeApprovalHints: true,
    ...ctx,
  });

  // 1) Auto-allowed case: normal progress arrives before freeze-confirm window expires -> ZERO push!
  const t1 = new Date().toISOString();
  handler._handleUpstreamEvent({
    type: 'run_updated',
    run: {
      turn_id: 'turn_auto_allowed',
      thread_id: 'main',
      status: 'running',
      phase: '即将执行外部操作，如 Muse 原端弹出审核请点允许',
      steps: [{ text: '发送回执', at: t1 }],
      started_at: t1,
      updated_at: t1,
    },
  });
  const firstEv = events.at(-1);
  assert.equal(firstEv?.run?.approval_hint, true);
  assert.equal(firstEv?.run?.approval_confirmed, false);
  assert.equal(pushes.length, 0);

  await new Promise((r) => setTimeout(r, 15));
  const t2 = new Date().toISOString();
  handler._handleUpstreamEvent({
    type: 'run_updated',
    run: {
      turn_id: 'turn_auto_allowed',
      thread_id: 'main',
      status: 'running',
      phase: '已自动放行完成，正在汇总结果',
      started_at: t1,
      updated_at: t2,
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pushes.length, 0, 'auto-allowed action cleared within grace window must fire zero push');
  assert.equal(events.at(-1)?.run?.approval_confirmed, false);

  // 2) Frozen case: no newer update arrives within grace window -> emits approval_confirmed + fires Web Push
  const t3 = new Date().toISOString();
  handler._handleUpstreamEvent({
    type: 'run_updated',
    run: {
      turn_id: 'turn_approval_now',
      thread_id: 'main',
      status: 'running',
      phase: '即将执行外部操作，如 Muse 原端弹出审核请点允许',
      steps: [{ text: '退订营销邮件', at: t3 }],
      started_at: t3,
      updated_at: t3,
    },
  });
  assert.equal(pushes.length, 0, 'must not push at 0ms before freeze check');
  assert.equal(events.at(-1)?.run?.approval_confirmed, false);

  await new Promise((r) => setTimeout(r, 70));
  const confirmedEv = events.filter((e) => e.type === 'status' && e.run?.turn_id === 'turn_approval_now').at(-1);
  assert.equal(confirmedEv?.run?.approval_hint, true);
  assert.equal(confirmedEv?.run?.approval_confirmed, true);
  const confirmedPushes = pushes.filter((p) => p.title.includes('可能需要授权，请查看 OWeb 会话') && p.title.includes('退订营销邮件'));
  assert.ok(confirmedPushes.length >= 1);

  // Subsequent normal progress clears approval_hint & approval_confirmed and fires no extra push
  const beforeCount = pushes.length;
  const t4 = new Date().toISOString();
  handler._handleUpstreamEvent({
    type: 'run_updated',
    run: {
      turn_id: 'turn_approval_now',
      thread_id: 'main',
      status: 'running',
      phase: '已拿到接口回执，正在汇总结论',
      started_at: t3,
      updated_at: t4,
    },
  });
  const clearedEv = events.filter((e) => e.type === 'status' && e.run?.turn_id === 'turn_approval_now').at(-1);
  assert.equal(clearedEv?.run?.approval_hint, false);
  assert.equal(clearedEv?.run?.approval_confirmed, false);
  assert.equal(pushes.length, beforeCount);

  // waiting_input + approval_hint: true must also survive freeze window and fire push
  const t5 = new Date().toISOString();
  const beforeWaitPush = pushes.length;
  handler._handleUpstreamEvent({
    type: 'run_updated',
    run: {
      turn_id: 'turn_wait_input_approval',
      thread_id: 'main',
      status: 'waiting_input',
      approval_hint: true,
      phase: '等待原端授权执行写命令',
      steps: [{ text: '修改服务配置', at: t5 }],
      started_at: t5,
      updated_at: t5,
    },
  });
  assert.equal(events.at(-1)?.run?.approval_hint, true);
  assert.equal(events.at(-1)?.run?.approval_confirmed, false);
  await new Promise((r) => setTimeout(r, 70));
  const confirmedWaitEv = events.filter((e) => e.type === 'status' && e.run?.turn_id === 'turn_wait_input_approval').at(-1);
  assert.equal(confirmedWaitEv?.run?.approval_hint, true);
  assert.equal(confirmedWaitEv?.run?.approval_confirmed, true);
  assert.ok(pushes.slice(beforeWaitPush).some((p) => p.title.includes('可能需要授权，请查看 OWeb 会话') && p.title.includes('修改服务配置')));
  handler.stopProactiveMonitor();
});
