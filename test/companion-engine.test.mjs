import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  isExternalModel,
  isCompanionModel,
  isCompanionEngine,
  parseExternalModel,
  engineIdForModel,
  createPlatformEngineRegistry,
} from '../src/engines/index.mjs';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

function createMockCompanionsHub() {
  const subs = { dots: new Set(), muse: new Set(), gemini: new Set() };
  const dispatched = [];
  const requests = [];
  const emit = (companion, ev) => {
    for (const fn of subs[companion]) fn(ev);
  };
  const makeAdapter = (companion) => ({
    enabled: true,
    isOnline: () => ({ enabled: true, online: true }),
    subscribe(fn) {
      fn({ type: 'connected' });
      subs[companion].add(fn);
      return () => subs[companion].delete(fn);
    },
    async sendScheduled({ threadId, title, text, taskId }) {
      const remoteTurnId = `turn_${companion}_${dispatched.length + 1}`;
      const record = { companion, threadId, title, text, taskId, remoteTurnId };
      dispatched.push(record);
      return {
        thread: { id: threadId, title },
        message: { id: `msg_${dispatched.length}`, thread_id: threadId, turn_id: remoteTurnId, content: text },
        delivery: { status: 'delivered', providerLabel: 'Mock Direct' },
      };
    },
    async request(pathname, opts) {
      requests.push({ companion, pathname, opts });
      return { ok: true };
    },
    getTurnStatus() {
      return null;
    },
  });
  return {
    dots: makeAdapter('dots'),
    muse: makeAdapter('muse'),
    gemini: makeAdapter('gemini'),
    dispatched,
    requests,
    emit,
  };
}

test('catalog recognizes dots/, muse/, gemini/ companion models', () => {
  for (const [model, engine] of [
    ['dots/openai-dot', 'dots'],
    ['muse/meta-muse', 'muse'],
    ['gemini/google-gemini', 'gemini'],
  ]) {
    assert.equal(isExternalModel(model), true);
    assert.equal(isCompanionModel(model), true);
    assert.equal(isCompanionEngine(engine), true);
    const parsed = parseExternalModel(model);
    assert.equal(parsed.engine, engine);
    assert.equal(parsed.platform, 'companion');
    assert.equal(engineIdForModel(model), engine);
  }
  assert.equal(isCompanionModel('agy/gemini-4-neon'), false);
  assert.equal(isCompanionEngine('agy'), false);
});

test('server reserves companion models for conversation topics', async () => {
  const src = await fs.readFile(path.resolve('src/server.mjs'), 'utf8');
  assert.match(src, /COMPANION_TOPIC_REQUIRED/);
  assert.match(src, /externalBridge\.setCompanionsHub\(companionsHub\)/);
});

test('EngineRegistry registers dots/muse/gemini and listModels reports configured companions', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-comp-reg-'));
  try {
    const bridge = new ExternalAgentBridge({ stateDir: tmp, env: { ...process.env, CWEB_AGY_BIN: '', CWEB_DSH_BIN: '' } });
    const hub = createMockCompanionsHub();
    bridge.setCompanionsHub(hub);
    const registry = createPlatformEngineRegistry({ externalBridge: bridge });
    for (const id of ['dots', 'muse', 'gemini']) {
      const adapter = registry.get(id);
      assert.ok(adapter, `adapter ${id} registered`);
      assert.equal(adapter.getHealth().enabled, true);
      assert.equal(adapter.getHealth().online, true);
    }
    const models = bridge.listModels();
    const compModels = models.filter((m) => m.companion);
    assert.equal(compModels.length, 3);
    assert.deepEqual(compModels.map((m) => m.id).sort(), ['dots/openai-dot', 'gemini/google-gemini', 'muse/meta-muse']);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('companion turn executes end-to-end with isolated remote thread, streaming, handoff, fork reset & interrupt', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-comp-e2e-'));
  try {
    const events = [];
    const bridge = new ExternalAgentBridge({
      stateDir: tmp,
      env: { ...process.env, CWEB_AGY_BIN: '', CWEB_DSH_BIN: '', CWEB_COMPANION_TURN_TIMEOUT_MS: '5000' },
      publishNotification: note => events.push(structuredClone(note)),
    });
    const hub = createMockCompanionsHub();
    bridge.setCompanionsHub(hub);

    const threadId = 'example-1234';
    // Seed an earlier AGY turn in ledger to verify cross-engine handoff into Gemini
    await bridge.updateLedger(threadId, tmp, (ledger) => {
      ledger.agySessionId = 'agy-sess-1';
      ledger.lastAgySyncedTurnCount = 1;
      ledger.externalTurns.push({
        id: 'turn-agy-1',
        turnId: 'turn-agy-1',
        model: 'agy/gemini-4-neon',
        engine: 'agy',
        status: 'completed',
        startedAt: 1700000000,
        completedAt: 1700000005,
        items: [
          { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '先记一下端口是 8787' }] },
          { type: 'agentMessage', id: 'a1', text: '已确认服务监听在 8787 端口。' },
        ],
      });
    });

    // 1. Start Gemini companion turn
    const started = await bridge.startExternalTurn({
      threadId,
      stateDir: tmp,
      params: {
        threadId,
        model: 'gemini/google-gemini',
        cwd: tmp,
        input: [{ type: 'text', text: '现在请 Gemini 接手确认端口' }],
      },
      codex: { request: async () => ({ thread: { turns: [] } }) },
    });
    assert.ok(started?.turn?.id);

    // Wait briefly for dispatch
    for (let i = 0; i < 30 && hub.dispatched.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(hub.dispatched.length, 1);
    const d0 = hub.dispatched[0];
    assert.equal(d0.companion, 'gemini');
    assert.equal(d0.threadId, `cweb_${threadId}`);
    assert.notEqual(d0.threadId, 'main');
    assert.match(d0.text, /8787/);

    // Emit live status -> draft chunk -> final reply
    hub.emit('gemini', {
      type: 'status',
      threadId: d0.threadId,
      run: { thread_id: d0.threadId, turn_id: d0.remoteTurnId, state: 'working', status_text: '正在核对端口', steps: [{ text: '读取上下文' }] },
    });
    hub.emit('gemini', {
      type: 'reply_chunk',
      threadId: d0.threadId,
      final: false,
      message: { thread_id: d0.threadId, turn_id: d0.remoteTurnId, content: '收到，' },
    });
    const lastRun = () => events.findLast(evt => evt.params?.item?.type === 'companionRun').params.item.run;
    hub.emit('gemini', { type: 'web_ended', threadId: d0.threadId, turnId: 'stale' });
    assert.ok(!lastRun().web_ended);
    hub.emit('gemini', { type: 'web_ended', threadId: d0.threadId, turnId: d0.remoteTurnId });
    assert.ok(lastRun().web_ended);
    assert.ok(bridge.activeTurn(threadId, tmp));
    for (const label of ['查看结果', '查看详情']) {
      hub.emit('gemini', {
        type: 'reply_chunk', threadId: d0.threadId, final: false,
        message: { thread_id: d0.threadId, turn_id: d0.remoteTurnId, content: '收到，',
          media: [{ kind: 'image', url: '/api/flow/outputs/preview.png' }], followups: [{ label }] },
      });
      const replace = events.findLast(evt => evt.method === 'cweb/companionStream' && evt.params.kind === 'replace');
      assert.equal(replace.params.item.followups[0].label, label);
      assert.ok(!lastRun().web_ended);
    }
    hub.emit('gemini', {
      type: 'reply',
      threadId: d0.threadId,
      final: true,
      message: { thread_id: d0.threadId, turn_id: d0.remoteTurnId, content: '收到，端口 8787 已确认无误。' },
    });

    // Wait for settlement
    for (let i = 0; i < 40 && bridge.activeTurn(threadId, tmp); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const ledgerAfter = await bridge.readLedger(threadId, tmp, { readonly: true });
    assert.equal(ledgerAfter.geminiSessionId, `cweb_${threadId}`);
    assert.equal(ledgerAfter.lastGeminiSyncedTurnCount, 2);
    const geminiTurn = ledgerAfter.externalTurns.find((t) => t.id === started.turn.id);
    assert.equal(geminiTurn.engine, 'gemini');
    assert.equal(geminiTurn.status, 'completed');
    assert.ok(geminiTurn.items.some((i) => i.type === 'agentMessage' && i.text.includes('8787 已确认无误')));

    const finalItem = geminiTurn.items.find(i => i.type === 'agentMessage');
    assert.deepEqual(finalItem.followups, []);
    assert.deepEqual(finalItem.media, []);
    assert.equal(finalItem.text.slice(0, finalItem.contentLength), finalItem.text);

    // Verify handoff back to DSH includes Gemini's reply
    const dshPrompt = bridge.buildIncrementalPromptForEngine({
      engine: 'dsh',
      officialTurns: [],
      ledger: ledgerAfter,
      userPrompt: '继续下一步',
    });
    assert.match(dshPrompt.prompt, /8787 已确认无误/);

    // Verify mixed AGY + Companion thread rejects fork (protects remote companion thread isolation)
    await assert.rejects(
      () => bridge.forkAgyThread({ sourceThreadId: threadId, targetThreadId: 'forked-task-1', stateDir: tmp }),
      { code: 'EXTERNAL_HISTORY_OPERATION_UNSUPPORTED' },
    );

    // Verify compact resets all companion session IDs and synced counts
    await bridge.compactThread({ threadId, stateDir: tmp, officialTurns: [] });
    const compacted = await bridge.readLedger(threadId, tmp, { readonly: true });
    assert.equal(compacted.dotsSessionId, null);
    assert.equal(compacted.museSessionId, null);
    assert.equal(compacted.geminiSessionId, null);
    assert.equal(compacted.dotsSeededWithCompactSummary, false);
    assert.equal(compacted.museSeededWithCompactSummary, false);
    assert.equal(compacted.geminiSeededWithCompactSummary, false);
    assert.ok(compacted.compactedSummary);
    assert.ok(!compacted.compactedSummary.includes('cannot assist'));

    // Verify interruptTurn cleanly cancels in-flight companion turn
    const started2 = await bridge.startExternalTurn({
      threadId,
      stateDir: tmp,
      params: {
        threadId,
        model: 'muse/meta-muse',
        cwd: tmp,
        input: [{ type: 'text', text: '长任务测试中断' }],
      },
      codex: { request: async () => ({ thread: { turns: [] } }) },
    });
    for (let i = 0; i < 30 && hub.dispatched.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const intr = bridge.interruptTurn(threadId, started2.turn.id, tmp);
    assert.equal(intr?.interrupted, true);
    for (let i = 0; i < 40 && bridge.activeTurn(threadId, tmp); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(bridge.companionTurnWaiters.size, 0);
    const ledgerIntr = await bridge.readLedger(threadId, tmp, { readonly: true });
    const intrTurn = ledgerIntr.externalTurns.find((t) => t.id === started2.turn.id);
    assert.equal(intrTurn.status, 'interrupted');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('companion engine bridges interaction_created, interaction_resolved, and approval_hint 10s freeze-check into native approval bar', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-comp-approval-'));
  try {
    const hub = createMockCompanionsHub();
    const serverRequests = [];
    const clearedBatches = [];
    const bridge = new ExternalAgentBridge({
      env: { ...process.env, CWEB_COMPANION_APPROVAL_HINT_MS: '60' },
      getStateDir: () => tmp,
      publishNotification: () => {},
      publishServerRequest: (req) => serverRequests.push(req),
      publishServerRequestsCleared: (ids) => clearedBatches.push(ids),
    });
    bridge.setCompanionsHub(hub);

    const threadId = 'example-approval';
    const started = await bridge.startExternalTurn({
      threadId,
      stateDir: tmp,
      params: {
        threadId,
        model: 'gemini/google-gemini',
        cwd: tmp,
        input: [{ type: 'text', text: '执行需要审批的操作' }],
      },
      codex: { request: async () => ({ thread: { turns: [] } }) },
    });

    for (let i = 0; i < 30 && hub.dispatched.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const { threadId: remoteThreadId, remoteTurnId } = hub.dispatched[0];

    // 1. Type A: interaction_created -> click in task -> POST /v1/gemini/interact + clear
    hub.emit('gemini', {
      type: 'interaction_created',
      run: { thread_id: remoteThreadId, turn_id: 'newer-visible-turn' },
      interaction: {
        id: 'int_101',
        thread_id: remoteThreadId,
        turn_id: remoteTurnId,
        title: '确认重启生产服务？',
        body: '将重启 codex-app-server-web.service',
        actions: [
          { id: 'approve', label: '批准执行' },
          { id: 'similar', label: '批准执行' },
          { id: 'reject', label: '取消操作' },
        ],
      },
    });
    assert.equal(serverRequests.length, 1);
    const req1 = serverRequests[0];
    assert.equal(req1.id, 'ext-comp-int-int_101');
    assert.equal(req1.method, 'item/tool/requestUserInput');
    assert.equal(req1.params.questions[0].header, 'Gemini 审批确认');

    const responded = bridge.respondToServerRequest(req1.id, {
      answers: { int_101: { answers: ['批准执行'], actionId: 'approve' } },
    });
    assert.equal(responded?.id, "ext-comp-int-int_101");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hub.requests.length, 1);
    assert.equal(hub.requests[0].pathname, '/v1/gemini/interact');
    assert.deepEqual(hub.requests[0].opts.body, {
      thread_id: remoteThreadId, turn_id: remoteTurnId,
      interaction_id: 'int_101',
      action_id: 'approve',
      label: '批准执行',
      note: '',
    });
    assert.ok(clearedBatches.some((b) => b.includes('ext-comp-int-int_101')));

    // 2. Type A reverse sync: interaction_resolved from companion sidebar auto-clears task card
    hub.emit('gemini', {
      type: 'interaction_created',
      interaction: {
        id: 'int_102',
        thread_id: remoteThreadId,
        turn_id: remoteTurnId,
        title: '侧边栏已处理的卡片',
        actions: [{ id: 'ok', label: '好的' }],
      },
    });
    assert.equal(serverRequests.length, 2);
    assert.equal(bridge.pendingServerRequests(tmp).some((r) => r.id === 'ext-comp-int-int_102'), true);

    hub.emit('gemini', {
      type: 'interaction_resolved',
      interaction: { id: 'int_102', thread_id: remoteThreadId, turn_id: remoteTurnId },
    });
    assert.equal(bridge.pendingServerRequests(tmp).some((r) => r.id === 'ext-comp-int-int_102'), false);
    assert.ok(clearedBatches.some((b) => b.includes('ext-comp-int-int_102')));

    // 3a. Type B: approval_hint silent cancel when cleared before freeze-check delay
    hub.emit('gemini', {
      type: 'status',
      run: { thread_id: remoteThreadId, turn_id: remoteTurnId, status_text: '调用敏感工具中...', approval_hint: true },
    });
    await new Promise((r) => setTimeout(r, 20));
    hub.emit('gemini', {
      type: 'status',
      run: { thread_id: remoteThreadId, turn_id: remoteTurnId, status_text: '已自动通过，继续执行', approval_hint: false },
    });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(serverRequests.length, 2, 'silent cancel should not publish approval_hint card');

    // A matching automatic receipt also cancels the speculative reminder.
    hub.emit('gemini', {
      type: 'status',
      run: { thread_id: remoteThreadId, turn_id: remoteTurnId, status_text: '调用中', approval_hint: true },
    });
    hub.emit('gemini', {
      type: 'review_status', threadId: remoteThreadId, turnId: remoteTurnId, native_approval: { state: 'closed' },
    });
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(serverRequests.length, 2, 'verified closure should suppress the task push');

    // 3b. Type B: approval_hint fires after delay and auto-clears on final reply
    hub.emit('gemini', {
      type: 'status',
      run: { thread_id: remoteThreadId, turn_id: remoteTurnId, status_text: '等待宿主页授权框确认', approval_hint: true },
    });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(serverRequests.length, 3);
    const hintReq = serverRequests[2];
    assert.match(hintReq.id, /^ext-comp-hint-/);
    assert.match(hintReq.params.questions[0].detail, /在此会话核对请求/);
    assert.equal(hintReq.params.companionApproval.provider, 'gemini');
    assert.equal(hintReq.params.companionApproval.threadId, remoteThreadId);
    assert.equal(hintReq.params.companionApproval.turnId, remoteTurnId);
    assert.equal(hintReq.params.companionApproval.verified, false);

    hub.emit('gemini', {
      type: 'reply',
      message: { thread_id: remoteThreadId, turn_id: remoteTurnId, content: '已通过授权并完成全部操作。' },
    });
    for (let i = 0; i < 40 && bridge.activeTurn(threadId, tmp); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(bridge.pendingServerRequests(tmp).length, 0);
    assert.ok(clearedBatches.some((b) => b.includes(hintReq.id)));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('companion stores hide internal cweb_* bridge threads from default listThreads() and support deleteThread cleanup', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');
  const { DotsStore } = await import('../src/companions/dots-store.mjs');
  const { MuseStore } = await import('../src/companions/muse-store.mjs');
  const { GeminiStore } = await import('../src/companions/gemini-store.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-comp-hide-'));
  try {
    for (const [label, Store] of [['dots', DotsStore], ['muse', MuseStore], ['gemini', GeminiStore]]) {
      const store = new Store({ stateDir: path.join(tmp, label) });
      await store.init();
      try {
        store.ensureThread('cweb_internal_hidden', 'bridge title');
        assert.equal(store.listThreads().some((t) => t.id === 'cweb_internal_hidden'), false, label + ' default listThreads hides cweb_*');
        assert.equal(store.listThreads({ includeInternal: true }).some((t) => t.id === 'cweb_internal_hidden'), true, label + ' includeInternal shows cweb_*');
        assert.equal(store.deleteThread('cweb_internal_hidden'), true, label + ' deleteThread removes cweb_*');
        assert.equal(store.listThreads({ includeInternal: true }).some((t) => t.id === 'cweb_internal_hidden'), false, label + ' removed after deleteThread');
      } finally {
        await store.flush({ verify: true });
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
