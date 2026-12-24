import assert from 'node:assert/strict';
import test from 'node:test';

import { createDotsBridgeHandler } from '../src/dots-bridge.mjs';
import { createGeminiBridgeHandler } from '../src/gemini-bridge.mjs';
import { isNativeApprovalHintText } from '../src/companions/constants.mjs';

function makeRes() {
  const out = { status: 0, headers: {}, body: '' };
  return {
    out,
    writeHead(status, headers = {}) { out.status = status; out.headers = headers; },
    end(body = '') { out.body = Buffer.isBuffer(body) ? body.toString('utf8') : String(body); },
  };
}

const json = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
  return true;
};

test('dotsBridgeApi disables cleanly when unconfigured', async () => {
  const api = createDotsBridgeHandler({
    config: {},
    json,
    readJson: async () => ({}),
    requireAuth: () => true,
    requireOrigin: () => true,
    secureHeaders: () => ({}),
  });
  assert.equal(api.enabled, false);
  const r1 = makeRes();
  await api({ method: 'GET' }, r1, new URL('http://localhost/api/dots/config'));
  assert.equal(r1.out.status, 200);
  assert.equal(JSON.parse(r1.out.body).enabled, false);

  const r2 = makeRes();
  await api({ method: 'GET' }, r2, new URL('http://localhost/api/dots/status'));
  assert.equal(r2.out.status, 503);
  assert.equal(await api.runMaintenance(), null);
});

test('dotsBridgeApi enforces auth/origin and proxies state, send, interact, and maintenance', async () => {
  const calls = [];
  const api = createDotsBridgeHandler({
    config: { dotsBaseUrl: 'http://127.0.0.1:18775', dotsApiKey: 'secret-dots-key', dotsLabel: 'Dots', cloudBrowserUrl: 'https://browser.example.com' },
    json,
    readJson: async (req) => req._body || {},
    requireAuth: (req, res) => {
      if (!req._authed) { json(res, 401, { error: 'AUTH_REQUIRED' }); return false; }
      return true;
    },
    requireOrigin: (req, res) => {
      if (req._badOrigin) { json(res, 403, { error: 'BAD_ORIGIN' }); return false; }
      return true;
    },
    secureHeaders: () => ({ 'X-Frame-Options': 'DENY' }),
    fetchImpl: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', apiKey: opts.headers?.['X-Dots-Api-Key'] });
      return { ok: true, status: 200, json: async () => ({ ok: true, proxied: url }) };
    },
  });
  assert.equal(api.enabled, true);

  const rUnauth = makeRes();
  await api({ method: 'GET', _authed: false }, rUnauth, new URL('http://localhost/api/dots/status'));
  assert.equal(rUnauth.out.status, 401);

  const rBadOrigin = makeRes();
  await api({ method: 'POST', _authed: true, _badOrigin: true }, rBadOrigin, new URL('http://localhost/api/dots/send'));
  assert.equal(rBadOrigin.out.status, 403);

  const rSend = makeRes();
  await api({ method: 'POST', _authed: true, _body: { thread_id: 'main', text: 'hi' } }, rSend, new URL('http://localhost/api/dots/send'));
  assert.equal(rSend.out.status, 200);
  assert.equal(calls.at(-1).apiKey, 'secret-dots-key');
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:18775/v1/dots/send');

  const maint = await api.runMaintenance({ dryRun: true });
  assert.equal(maint.ok, true);
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:18775/v1/dots/maintenance?dry_run=1');
});

test('dotsBridgeApi pushes proactive alerts with source label without clearing unrelated active runs', async () => {
  const pushEvents = [];
  const relayed = [];
  const sseChunks = [
    `event: connected\ndata: ${JSON.stringify({ profile: { name: 'Dots' }, subscriptions: { activeCount: 2 }, threads: [{ id: 'main', title: '主对话', unreadCount: 0, unreadProactiveCount: 0 }], runs: { main: { thread_id: 'main', turn_id: 'turn_active_1', state: 'working' } }, pendingInteractions: [] })}\n\n`,
    `event: reply\ndata: ${JSON.stringify({ type: 'reply', final: true, proactive: true, threads: [{ id: 'main', title: '主对话', unreadCount: 1, unreadProactiveCount: 1 }], message: { id: 'msg_p1', thread_id: 'main', turn_id: 'proactive_abc', proactive: true, source: 'PingPong', content: 'PingPong 提现 $1,630.17 请核对' } })}\n\n`,
    `event: interaction\ndata: ${JSON.stringify({ type: 'interaction', proactive: true, run: { thread_id: 'main', turn_id: 'turn_active_1', state: 'working' }, interaction: { id: 'int_p1', thread_id: 'main', turn_id: 'proactive_int_1', proactive: true, kind: 'confirm', title: '确认 PingPong 提现', status: 'pending' } })}\n\n`,
  ];

  const api = createDotsBridgeHandler({
    config: { dotsBaseUrl: 'http://127.0.0.1:18775', dotsApiKey: 'secret-dots-key', dotsLabel: 'Dots' },
    json,
    readJson: async () => ({}),
    requireAuth: () => true,
    requireOrigin: () => true,
    secureHeaders: () => ({}),
    pushService: {
      watch: (...args) => pushEvents.push({ fn: 'watch', args }),
      observe: (...args) => pushEvents.push({ fn: 'observe', args }),
    },
    onEvent: (ev) => relayed.push(ev),
    fetchImpl: async () => {
      const enc = new TextEncoder();
      let idx = 0;
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => (idx < sseChunks.length ? { value: enc.encode(sseChunks[idx++]), done: false } : { value: undefined, done: true }),
          }),
        },
      };
    },
  });

  api.startEventRelay();
  await new Promise((r) => setTimeout(r, 40));
  api.stopEventRelay();

  const snap = api.getSnapshot();
  assert.equal(snap.runs.main?.turn_id, 'turn_active_1', 'proactive alert and interaction must not wipe an unrelated active user run');
  assert.equal(snap.threads[0]?.unreadProactiveCount, 1, 'snapshot tracks persisted unreadProactiveCount');
  const watchCall = pushEvents.find((e) => e.fn === 'watch');
  assert.ok(watchCall, 'proactive reply must trigger mobile Web Push');
  assert.match(watchCall.args[2], /主动提醒\(PingPong\)/);
  const completedTurns = pushEvents
    .filter((e) => e.fn === 'observe' && e.args[0]?.method === 'turn/completed')
    .map((e) => e.args[0].params.turn.id);
  assert.ok(completedTurns.includes('proactive:msg_p1'), 'proactive reply must use proactive: turn prefix so Web Push body shows new message instead of turn completed');
  assert.ok(completedTurns.includes('proactive:int:int_p1'), 'interaction push must use proactive: turn prefix');
  assert.ok(relayed.some((e) => e.type === 'reply' && e.proactive === true));
});

test('dotsBridgeApi applies freeze-confirm window on approval-hint, cancels when cleared early, and pushes when frozen', async () => {
  const pushes = [];
  const relayed = [];
  const api = createDotsBridgeHandler({
    config: { dotsBaseUrl: 'http://127.0.0.1:18775', dotsApiKey: 'secret-dots-key', dotsLabel: 'Dots' },
    json,
    readJson: async () => ({}),
    requireAuth: () => true,
    requireOrigin: () => true,
    secureHeaders: () => ({}),
    pushService: {
      watch: () => {},
      observe: (ev, _, title) => pushes.push({ ev, title }),
    },
    onEvent: (ev) => relayed.push(ev),
    approvalConfirmDelayMs: 45,
    speculativeApprovalHints: true,
  });

  // Normal working update must NOT set approval_hint or push
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_dots_1',
      state: 'working',
      status_text: '正在核对 Project 广告报表',
      started_at: '2026-12-09T06:30:00.000Z',
      updated_at: '2026-12-09T06:30:00.000Z',
    },
  });
  assert.equal(relayed.at(-1)?.run?.approval_hint, false);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, false);
  assert.equal(pushes.length, 0);

  // Auto-allowed: cleared within grace window -> ZERO push
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_dots_1',
      state: 'working',
      status_text: '即将提交外部写操作',
      approval_hint: true,
      started_at: '2026-12-09T06:30:00.000Z',
      updated_at: '2026-12-09T06:30:02.000Z',
    },
  });
  assert.equal(relayed.at(-1)?.run?.approval_hint, true);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, false);
  assert.equal(pushes.length, 0);
  await new Promise((r) => setTimeout(r, 15));
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_dots_1',
      state: 'working',
      status_text: '已自动通过，继续汇总',
      started_at: '2026-12-09T06:30:00.000Z',
      updated_at: '2026-12-09T06:30:04.000Z',
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pushes.length, 0, 'cleared approval_hint must not push');

  // Frozen past grace window -> sets approval_confirmed and fires Web Push
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_dots_1',
      state: 'working',
      status_text: '即将提交外部写操作',
      approval_hint: true,
      steps: [{ text: '发送邮件给供应商', at: '2026-12-09T06:30:05.000Z' }],
      started_at: '2026-12-09T06:30:00.000Z',
      updated_at: '2026-12-09T06:30:05.000Z',
    },
  });
  assert.equal(pushes.length, 0);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(relayed.at(-1)?.run?.approval_hint, true);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, true);
  assert.ok(pushes.some((p) => p.title.includes('可能需要授权，请查看 OWeb 会话') && !p.title.includes('chatgpt.com') && p.title.includes('发送邮件给供应商')));

  // Next normal update auto-clears both flags without pushing
  const before = pushes.length;
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_dots_1',
      state: 'working',
      status_text: '已执行完成，正在汇总结果',
      started_at: '2026-12-09T06:30:00.000Z',
      updated_at: '2026-12-09T06:30:20.000Z',
    },
  });
  assert.equal(relayed.at(-1)?.run?.approval_hint, false);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, false);
  assert.equal(pushes.length, before);

  // waiting_human + approval_hint: true must also be preserved and push after freeze window
  const beforeWaitingPush = pushes.length;
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_dots_wait',
      state: 'waiting_human',
      approval_hint: true,
      status_text: '即将执行写操作，等待原端确认',
      steps: [{ text: '合并大仓并归档旧仓', at: '2026-12-09T06:32:00.000Z' }],
      started_at: '2026-12-09T06:32:00.000Z',
      updated_at: '2026-12-09T06:32:00.000Z',
    },
  });
  assert.equal(relayed.at(-1)?.run?.approval_hint, true);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, false);
  assert.equal(pushes.length, beforeWaitingPush);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, true);
  assert.ok(pushes.slice(beforeWaitingPush).some((p) => p.title.includes('可能需要授权，请查看 OWeb 会话') && p.title.includes('合并大仓并归档旧仓')));
  api.stopEventRelay();
});

test('geminiBridgeApi applies freeze-confirm window on approval-hint, cancels on reply, and pushes when frozen', async () => {
  const pushes = [];
  const relayed = [];
  const api = createGeminiBridgeHandler({
    config: { geminiLabel: 'Gemini' },
    json,
    readJson: async () => ({}),
    requireAuth: () => true,
    requireOrigin: () => true,
    secureHeaders: () => ({}),
    pushService: {
      watch: () => {},
      observe: (ev, _, title) => pushes.push({ ev, title }),
    },
    onEvent: (ev) => relayed.push(ev),
    approvalConfirmDelayMs: 45,
    speculativeApprovalHints: true,
    companionsHub: {
      gemini: {
        enabled: true,
        subscribe: () => () => {},
        request: async () => ({ status: 200, ok: true, data: { ok: true } }),
      },
    },
  });

  // Normal long task update does NOT set approval_hint or push
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_gemini_1',
      state: 'working',
      status_text: '正在检索 GitHub PR 审核状态',
      started_at: '2026-12-09T06:31:00.000Z',
      updated_at: '2026-12-09T06:31:00.000Z',
    },
  });
  assert.equal(isNativeApprovalHintText('正在检索 GitHub PR 审核状态'), false);
  assert.equal(relayed.at(-1)?.run?.approval_hint, false);
  assert.equal(pushes.length, 0);

  // Text-based approval hint waits for freeze window before pushing
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_gemini_1',
      state: 'working',
      status_text: '即将调用写工具，如 Gemini 网页端弹出工具授权确认请点允许',
      steps: [{ text: '修改广告出价', at: '2026-12-09T06:31:08.000Z' }],
      started_at: '2026-12-09T06:31:00.000Z',
      updated_at: '2026-12-09T06:31:08.000Z',
    },
  });
  assert.equal(relayed.at(-1)?.run?.approval_hint, true);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, false);
  assert.equal(pushes.length, 0);

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, true);
  assert.ok(pushes.some((p) => p.title.includes('可能需要授权，请查看 OWeb 会话') && !p.title.includes('gemini.google.com') && p.title.includes('修改广告出价')));

  // Auto-clears on next normal update
  const before = pushes.length;
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_gemini_1',
      state: 'working',
      status_text: '已收到确认结果，正在生成回复',
      started_at: '2026-12-09T06:31:00.000Z',
      updated_at: '2026-12-09T06:31:30.000Z',
    },
  });
  assert.equal(relayed.at(-1)?.run?.approval_hint, false);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, false);
  assert.equal(pushes.length, before);

  // waiting_human + approval_hint: true must also be preserved and push after freeze window
  const beforeWaitingPush = pushes.length;
  api._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_gemini_wait',
      state: 'waiting_human',
      approval_hint: true,
      status_text: '即将执行写操作，等待原端确认',
      steps: [{ text: '合并大仓并归档旧仓', at: '2026-12-09T06:32:00.000Z' }],
      started_at: '2026-12-09T06:32:00.000Z',
      updated_at: '2026-12-09T06:32:00.000Z',
    },
  });
  assert.equal(relayed.at(-1)?.run?.approval_hint, true);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, false);
  assert.equal(pushes.length, beforeWaitingPush);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, true);
  assert.ok(pushes.slice(beforeWaitingPush).some((p) => p.title.includes('可能需要授权，请查看 OWeb 会话') && p.title.includes('合并大仓并归档旧仓')));
  api.stopEventRelay();
});

test('default Option B suppresses speculative approval_hint banners and pushes across Dots and Gemini', async () => {
  const relayed = [];
  const pushes = [];
  const bridge = createDotsBridgeHandler({
    config: { dotsBaseUrl: 'http://127.0.0.1:18775', dotsApiKey: 'secret-dots-key', dotsLabel: 'Dots' },
    json,
    readJson: async () => ({}),
    requireAuth: () => true,
    requireOrigin: () => true,
    secureHeaders: () => ({}),
    pushService: { watch: () => {}, observe: (ev, _, title) => pushes.push({ ev, title }) },
    onEvent: (ev) => relayed.push(ev),
    approvalConfirmDelayMs: 25,
  });
  bridge._handleUpstreamEvent({
    type: 'status',
    run: {
      thread_id: 'main',
      turn_id: 'turn_dots_default_b',
      state: 'working',
      status_text: '运行只读 SSH 诊断',
      approval_hint: true,
      steps: [{ text: '执行只读 SSH', at: new Date().toISOString() }],
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(relayed.at(-1)?.run?.approval_hint, false);
  assert.equal(relayed.at(-1)?.run?.approval_confirmed, false);
  assert.equal(pushes.length, 0);
  bridge.stop?.();
});
