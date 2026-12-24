import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attachDshCordisMemoryHook,
  cleanRelayedUserText,
  spoolCompletedExternalTurn,
  writeLocalSpoolMemory,
} from '../src/memorybridge-spool.mjs';

test('cleanRelayedUserText strips handoff blocks, reminders, and XML wrappers', () => {
  const raw = [
    '<USER_REQUEST>',
    '[前序轮次（由 OpenAI GPT 在同一工作区执行）摘要：\n用户：旧问题\n助手：旧回答]',
    '',
    '<!-- CWEB_HANDOFF_START -->hidden<!-- CWEB_HANDOFF_END -->',
    '<system-reminder>ignore me</system-reminder>',
    '真正的新问题',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>',
  ].join('\n');
  assert.equal(cleanRelayedUserText(raw), '真正的新问题');
});

test('spoolCompletedExternalTurn writes 0o600 atomic spool files across agy and dsh and dedupes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-spool-test-'));
  try {
    const env = { MEMORYBRIDGE_SPOOL_DIR: dir };
    const turn = {
      id: 'turn-1',
      turnId: 'turn-1',
      status: 'completed',
      engine: 'agy',
      model: 'agy/gemini-4-argon',
      items: [
        { type: 'userMessage', text: '<USER_REQUEST>\n检查部署\n</USER_REQUEST>' },
        { type: 'reasoning', text: 'internal thought' },
        { type: 'agentMessage', text: '部署已全部正常上线。' },
      ],
    };
    const first = spoolCompletedExternalTurn({
      threadId: 'thread-abc',
      turn,
      engine: 'agy',
      engineSessionId: 'agy-sess-1',
      cwd: '/opt/app',
      env,
    });
    assert.deepEqual(first, { user: true, assistant: true });

    const files = fs.readdirSync(path.join(dir, 'pending')).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 2);
    for (const f of files) {
      const full = path.join(dir, 'pending', f);
      const mode = fs.statSync(full).mode & 0o777;
      assert.equal(mode, 0o600);
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      assert.equal(parsed.source_agent, 'antigravity');
      assert.equal(parsed.session_id, 'agy-sess-1');
      assert.ok(['user', 'assistant'].includes(parsed.role));
    }

    // Duplicate call is idempotent
    const second = spoolCompletedExternalTurn({
      threadId: 'thread-abc',
      turn,
      engine: 'agy',
      engineSessionId: 'agy-sess-1',
      cwd: '/opt/app',
      env,
    });
    assert.deepEqual(second, { user: false, assistant: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attachDshCordisMemoryHook captures native dsh session/event and shares idempotency key with settlement spooler', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-dsh-hook-'));
  try {
    const env = { MEMORYBRIDGE_SPOOL_DIR: dir };
    const listeners = new Map();
    const fakeCtx = {
      on(eventName, fn) {
        listeners.set(eventName, fn);
      },
    };
    attachDshCordisMemoryHook(fakeCtx, { cwd: '/root', model: 'cwx_gateway/qwen3.8-27b', env });
    const handler = listeners.get('session/event');
    assert.equal(typeof handler, 'function');

    const session = { id: 'dsh-session-99' };
    // Synthetic time-context must be ignored
    handler(session, {
      type: 'user/message',
      seq: 1,
      data: { id: 'u-sys', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled...' }] },
    });
    // Real user message must be spooled
    handler(session, {
      type: 'user/message',
      seq: 2,
      data: { id: 'u-real', source: { kind: 'user' }, content: [{ type: 'text', text: '测试原生 dsh 插件捕获' }] },
    });
    // Assistant reasoning + text across steps, flushed at turn/end
    handler(session, {
      type: 'assistant/message',
      seq: 3,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking' }] } },
    });
    handler(session, {
      type: 'assistant/message',
      seq: 4,
      data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '原生 Cordis 事件已落盘。' }] } },
    });
    handler(session, {
      type: 'turn/end',
      seq: 5,
      data: { turn: 1, reason: { kind: 'completed' } },
    });

    const pendingBefore = fs.readdirSync(path.join(dir, 'pending')).filter((f) => f.endsWith('.json'));
    assert.equal(pendingBefore.length, 2);

    // Settlement fallback with the exact same turn content must dedupe to 0 new files
    const fallback = spoolCompletedExternalTurn({
      threadId: 'thread-xyz',
      engine: 'dsh',
      engineSessionId: 'dsh-session-99',
      cwd: '/root',
      env,
      turn: {
        id: 'turn-1',
        status: 'completed',
        engine: 'dsh',
        model: 'cwx_gateway/qwen3.8-27b',
        items: [
          { type: 'userMessage', text: '测试原生 dsh 插件捕获' },
          { type: 'agentMessage', text: '原生 Cordis 事件已落盘。' },
        ],
      },
    });
    assert.deepEqual(fallback, { user: false, assistant: false });
    assert.equal(fs.readdirSync(path.join(dir, 'pending')).filter((f) => f.endsWith('.json')).length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeLocalSpoolMemory is a safe no-op when spool root does not exist on host', () => {
  const missing = path.join(os.tmpdir(), `nonexistent-mb-${Date.now()}`);
  const wrote = writeLocalSpoolMemory({
    env: { HOME: missing },
    content: 'hello',
    sourceAgent: 'dsh',
    sessionId: 's1',
    role: 'user',
  });
  assert.equal(wrote, false);
  assert.equal(fs.existsSync(missing), false);
});

import { resolveExternalStreamStallMs } from '../src/external-agent-bridge.mjs';

test('resolveExternalStreamStallMs aligns outer watchdog strictly above gateway retry window', () => {
  assert.equal(resolveExternalStreamStallMs({ envStallMs: '95000', effort: 'xhigh', hasResumableSession: true }), 95_000);
  assert.equal(resolveExternalStreamStallMs({ effort: 'xhigh', hasResumableSession: true }), 360_000);
  assert.equal(resolveExternalStreamStallMs({ effort: 'max', hasResumableSession: false }), 360_000);
  assert.equal(resolveExternalStreamStallMs({ effort: 'high', hasResumableSession: true }), 300_000);
  assert.equal(resolveExternalStreamStallMs({ effort: 'low', hasResumableSession: false }), 300_000);
  assert.equal(resolveExternalStreamStallMs({ effort: 'low', hasResumableSession: true }), 240_000);
  assert.equal(resolveExternalStreamStallMs({ effort: 'medium', hasResumableSession: true }), 240_000);
});
