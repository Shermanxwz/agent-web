import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  DEFAULT_REALTIME_VERSION,
  DEFAULT_REALTIME_VOICE,
  FALLBACK_V3_VOICES,
  formatVoiceDuration,
  formatVoiceLabel,
  isCodexVoiceEligibleModel,
  normalizeRealtimeEvent,
  pickVoiceCatalog,
  reduceCaptionEntries,
} from '../public/realtime-voice.js';
import {
  buildLocalVoiceSession,
  computeVoiceSessionPlacements,
  formatVoiceSessionClock,
  formatVoiceSessionDuration,
  formatVoiceTranscriptCopyText,
  groupRealtimeSessions,
  parseRealtimeDelegation,
  parseTranscriptDelta,
} from '../public/realtime-transcript.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

test('isCodexVoiceEligibleModel accepts native Codex models and rejects external or orchestrator models', () => {
  assert.equal(isCodexVoiceEligibleModel('gpt-5.4'), true);
  assert.equal(isCodexVoiceEligibleModel('gpt-6-astra'), true);
  assert.equal(isCodexVoiceEligibleModel('gpt-5.3-codex'), true);
  assert.equal(isCodexVoiceEligibleModel('o3'), true);

  assert.equal(isCodexVoiceEligibleModel(''), false);
  assert.equal(isCodexVoiceEligibleModel('   '), false);
  assert.equal(isCodexVoiceEligibleModel(null), false);
  assert.equal(isCodexVoiceEligibleModel('agy/gemini-4-neon'), false);
  assert.equal(isCodexVoiceEligibleModel('agy/claude-opus-5-5'), false);
  assert.equal(isCodexVoiceEligibleModel('dsh/deepseek-chat'), false);
  assert.equal(isCodexVoiceEligibleModel('custom/gateway/deepseek-v4'), false);
  assert.equal(isCodexVoiceEligibleModel('cweb/orchestrator'), false);
  for (const route of ['dots/openai-dot', 'muse/meta-muse', 'gemini/google-gemini', 'future/model']) {
    assert.equal(isCodexVoiceEligibleModel(route), false);
    assert.equal(isCodexVoiceEligibleModel(route, 'codex'), false);
  }
  assert.equal(isCodexVoiceEligibleModel('alias', 'companion'), false);
  assert.equal(isCodexVoiceEligibleModel('gpt-fixture', 'codex'), true);
});

test('pickVoiceCatalog defaults to cove and filters API-key-only voices for ChatGPT AVAS v3', () => {
  const v3Result = pickVoiceCatalog({
    voices: {
      v1: ['cove', 'breeze'],
      v2: ['marin', 'cedar'],
      v3: ['juniper', 'marin', 'cove', 'sol'],
      defaultV1: 'cove',
      defaultV2: 'marin',
    },
  });
  assert.equal(v3Result.version, 'v3');
  assert.equal(v3Result.defaultVoice, 'cove');
  assert.deepEqual(v3Result.voices, ['juniper', 'cove', 'sol']);

  const apiKeyResult = pickVoiceCatalog({
    voices: {
      v1: ['cove', 'breeze'],
      v2: ['marin', 'cedar'],
      v3: ['juniper', 'marin', 'cove', 'sol'],
      defaultV1: 'cove',
      defaultV2: 'marin',
    },
  }, { authType: 'apiKey' });
  assert.equal(apiKeyResult.version, 'v3');
  assert.equal(apiKeyResult.defaultVoice, 'marin');
  assert.deepEqual(apiKeyResult.voices, ['juniper', 'marin', 'cove', 'sol']);

  const v1Only = pickVoiceCatalog({
    voices: {
      v1: ['cove', 'breeze'],
      v2: [],
      defaultV1: 'cove',
      defaultV2: 'marin',
    },
  });
  assert.equal(v1Only.version, 'v1');
  assert.equal(v1Only.defaultVoice, 'cove');
  assert.deepEqual(v1Only.voices, ['cove', 'breeze']);

  const empty = pickVoiceCatalog({});
  assert.equal(empty.version, DEFAULT_REALTIME_VERSION);
  assert.equal(empty.defaultVoice, DEFAULT_REALTIME_VOICE);
  assert.deepEqual(empty.voices, FALLBACK_V3_VOICES);
});

test('formatVoiceDuration and formatVoiceLabel format cleanly', () => {
  assert.equal(formatVoiceDuration(0), '00:00');
  assert.equal(formatVoiceDuration(7), '00:07');
  assert.equal(formatVoiceDuration(125), '02:05');
  assert.equal(formatVoiceDuration(3661), '1:01:01');
  assert.equal(formatVoiceDuration(-5), '00:00');
  assert.equal(formatVoiceLabel('cove'), 'Cove');
  assert.equal(formatVoiceLabel('juniper'), 'Juniper');
  assert.equal(formatVoiceLabel(''), 'Cove');
});

test('normalizeRealtimeEvent and reduceCaptionEntries stream and deduplicate captions cleanly', () => {
  assert.equal(normalizeRealtimeEvent({ method: 'turn/started', params: {} }), null);

  const started = normalizeRealtimeEvent({
    method: 'thread/realtime/started',
    params: { threadId: 'thr_1', realtimeSessionId: 'rt_99', version: 'v3' },
  });
  assert.deepEqual(started, { kind: 'started', threadId: 'thr_1', realtimeSessionId: 'rt_99', version: 'v3' });

  const sdp = normalizeRealtimeEvent({
    method: 'thread/realtime/sdp',
    params: { threadId: 'thr_1', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' },
  });
  assert.equal(sdp.kind, 'sdp');
  assert.match(sdp.sdp, /^v=0/);

  let entries = [];
  entries = reduceCaptionEntries(entries, normalizeRealtimeEvent({
    method: 'thread/realtime/transcript/delta',
    params: { threadId: 'thr_1', role: 'user', delta: '你好，' },
  }));
  entries = reduceCaptionEntries(entries, normalizeRealtimeEvent({
    method: 'thread/realtime/transcript/delta',
    params: { threadId: 'thr_1', role: 'user', delta: '帮我查一下状态' },
  }));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].role, 'user');
  assert.equal(entries[0].text, '你好，帮我查一下状态');
  assert.equal(entries[0].final, false);

  entries = reduceCaptionEntries(entries, normalizeRealtimeEvent({
    method: 'thread/realtime/transcript/done',
    params: { threadId: 'thr_1', role: 'user', text: '你好，帮我查一下状态' },
  }));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].final, true);

  // Canonical itemCompleted with identical text must not duplicate the line.
  entries = reduceCaptionEntries(entries, normalizeRealtimeEvent({
    method: 'thread/realtime/item/completed',
    params: {
      threadId: 'thr_1',
      item: { id: 'item_u1', type: 'transcriptSegment', role: 'user', text: '你好，帮我查一下状态' },
    },
  }));
  assert.equal(entries.length, 1);

  // Assistant streaming via itemStarted + itemTranscriptDelta + itemCompleted.
  entries = reduceCaptionEntries(entries, normalizeRealtimeEvent({
    method: 'thread/realtime/item/started',
    params: {
      threadId: 'thr_1',
      item: { id: 'item_a1', type: 'transcriptSegment', role: 'assistant', text: '' },
    },
  }));
  entries = reduceCaptionEntries(entries, normalizeRealtimeEvent({
    method: 'thread/realtime/item/transcript/delta',
    params: { threadId: 'thr_1', itemId: 'item_a1', delta: '好的，马上检查。' },
  }));
  entries = reduceCaptionEntries(entries, normalizeRealtimeEvent({
    method: 'thread/realtime/item/completed',
    params: {
      threadId: 'thr_1',
      item: { id: 'item_a1', type: 'transcriptSegment', role: 'assistant', text: '好的，马上检查。' },
    },
  }));
  assert.equal(entries.length, 2);
  assert.equal(entries[1].role, 'assistant');
  assert.equal(entries[1].text, '好的，马上检查。');
  assert.equal(entries[1].final, true);

  const err = normalizeRealtimeEvent({
    method: 'thread/realtime/error',
    params: { threadId: 'thr_1', message: 'transport dropped' },
  });
  assert.deepEqual(err, { kind: 'error', threadId: 'thr_1', message: 'transport dropped' });

  const closed = normalizeRealtimeEvent({
    method: 'thread/realtime/closed',
    params: { threadId: 'thr_1', reason: 'user' },
  });
  assert.deepEqual(closed, { kind: 'closed', threadId: 'thr_1', reason: 'user' });
});

test('server.mjs classifies realtime RPCs properly for read/write risk', () => {
  const serverSource = fs.readFileSync(path.join(ROOT, 'src/server.mjs'), 'utf8');
  const start = serverSource.indexOf('function methodRisk(method)');
  const end = serverSource.indexOf('function accessAllows(method)');
  assert.ok(start > 0 && end > start, 'Expected methodRisk in src/server.mjs');
  const snippet = serverSource.slice(start, end);
  const ctx = {};
  vm.runInNewContext(`${snippet}; this.methodRisk = methodRisk;`, ctx);

  assert.equal(ctx.methodRisk('thread/realtime/listVoices'), 'read');
  assert.equal(ctx.methodRisk('thread/realtime/list'), 'read');
  assert.equal(ctx.methodRisk('thread/realtime/start'), 'write');
  assert.equal(ctx.methodRisk('thread/realtime/stop'), 'write');
  assert.equal(ctx.methodRisk('thread/realtime/appendAudio'), 'write');
  assert.equal(ctx.methodRisk('thread/realtime/appendSpeech'), 'write');
  assert.equal(ctx.methodRisk('thread/realtime/appendText'), 'write');
});

test('parseRealtimeDelegation and parseTranscriptDelta parse official XML envelopes and ignore plain prose', () => {
  assert.equal(parseRealtimeDelegation('普通用户消息，提到 <realtime_delegation> 标签'), null);
  assert.equal(parseRealtimeDelegation(''), null);

  const sample = `<realtime_delegation>
  <input>应该不是。说了。你有没有我BB的记忆啊</input>
  <transcript_delta>assistant: 我望返上面内容先。
我哋一路用廣東話傾緊 MemoryBridge。
user: 刚才聊的啥来着
user: 应该不是。说了。你有没有我BB的记忆啊</transcript_delta>
</realtime_delegation>`;

  const parsed = parseRealtimeDelegation(sample);
  assert.ok(parsed);
  assert.equal(parsed.input, '应该不是。说了。你有没有我BB的记忆啊');
  assert.equal(parsed.entries.length, 3);
  assert.deepEqual(parsed.entries[0], {
    role: 'assistant',
    label: 'assistant',
    text: '我望返上面内容先。\n我哋一路用廣東話傾緊 MemoryBridge。',
  });
  assert.deepEqual(parsed.entries[1], {
    role: 'user',
    label: 'user',
    text: '刚才聊的啥来着',
  });
  assert.deepEqual(parsed.entries[2], {
    role: 'user',
    label: 'user',
    text: '应该不是。说了。你有没有我BB的记忆啊',
  });

  // Input-only delegation without transcript_delta still parses cleanly.
  const inputOnly = parseRealtimeDelegation('<realtime_delegation><input>帮我看看目录</input></realtime_delegation>');
  assert.deepEqual(inputOnly, {
    input: '帮我看看目录',
    transcriptRaw: '',
    entries: [],
  });

  // Multiline standalone delta parsing.
  const deltaEntries = parseTranscriptDelta('user: 你好\nassistant: 嗨，我在呢');
  assert.equal(deltaEntries.length, 2);
});

test('groupRealtimeSessions groups official thread/realtime/list frames, deduplicates, and computes durations', () => {
  const rows = [
    { position: 1, item: { id: 's1-start', realtimeSessionId: 'sess_1', observedAtMs: 1795522979260, type: 'realtimeSessionStarted' } },
    { position: 2, item: { id: 'f1', realtimeSessionId: 'sess_1', observedAtMs: 1795522984447, type: 'frame', channels: { voice_transcript: { role: 'user', text: ' 喂,係咪喺度啊' } } } },
    // Duplicate text within 3s (e.g. transcriptSegment mirroring frame) must be deduplicated.
    { position: 3, item: { id: 'f1-dup', realtimeSessionId: 'sess_1', observedAtMs: 1795522984900, type: 'transcriptSegment', role: 'user', text: '喂,係咪喺度啊' } },
    { position: 4, item: { id: 'f2', realtimeSessionId: 'sess_1', observedAtMs: 1795522985019, type: 'frame', channels: { voice_transcript: { role: 'assistant', text: '係喺度呀,你想傾咩?' } } } },
    { position: 5, item: { id: 'h1', realtimeSessionId: 'sess_1', observedAtMs: 1795522990000, type: 'turnInputAccepted', turn_id: 'turn_99', handoff_id: 'ho_1', input: 'test', input_item_id: 'i1', mode: 'start', source_event_ids: [] } },
    { position: 6, item: { id: 's1-end', realtimeSessionId: 'sess_1', observedAtMs: 1795523020667, type: 'realtimeSessionClosed', outcome: 'ended' } },
    // Empty session with no transcript should be omitted.
    { position: 7, item: { id: 's-empty-1', realtimeSessionId: 'sess_empty', observedAtMs: 1795523030000, type: 'realtimeSessionStarted' } },
    { position: 8, item: { id: 's-empty-2', realtimeSessionId: 'sess_empty', observedAtMs: 1795523032000, type: 'realtimeSessionClosed', outcome: 'ended' } },
    // Second session after turn 1.
    { position: 29, item: { id: 's2-start', realtimeSessionId: 'sess_2', observedAtMs: 1795523084958, type: 'realtimeSessionStarted' } },
    { position: 30, item: { id: 'f3', realtimeSessionId: 'sess_2', observedAtMs: 1795523087741, type: 'frame', channels: { voice_transcript: { role: 'user', text: ' Why' } } } },
    { position: 31, item: { id: 'f4', realtimeSessionId: 'sess_2', observedAtMs: 1795523088365, type: 'frame', channels: { voice_transcript: { role: 'assistant', text: " What's up?" } } } },
    { position: 32, item: { id: 's2-end', realtimeSessionId: 'sess_2', observedAtMs: 1795523091530, type: 'realtimeSessionClosed', outcome: 'ended' } },
  ];

  const sessions = groupRealtimeSessions(rows);
  assert.equal(sessions.length, 2);

  assert.equal(sessions[0].sessionId, 'sess_1');
  assert.equal(sessions[0].durationSec, 41);
  assert.equal(sessions[0].entries.length, 2);
  assert.equal(sessions[0].entries[0].text, '喂,係咪喺度啊');
  assert.deepEqual(sessions[0].delegatedTurnIds, ['turn_99']);
  assert.equal(sessions[0].preview, '喂,係咪喺度啊');

  assert.equal(sessions[1].sessionId, 'sess_2');
  assert.equal(sessions[1].durationSec, 7);
  assert.equal(sessions[1].entries.length, 2);
  assert.equal(sessions[1].preview, 'Why');

  // Chronological placement relative to turn 1 (started at 1795523077s).
  const placements = computeVoiceSessionPlacements(
    sessions,
    [{ turnId: 'turn_1', startedAtMs: 1795523077 * 1000 }],
    { hasOlderTurns: false },
  );
  assert.deepEqual(
    placements.map((p) => ({ sid: p.session.sessionId, before: p.beforeTurnId })),
    [
      { sid: 'sess_1', before: 'turn_1' },
      { sid: 'sess_2', before: null },
    ],
  );

  // Quick view with older unloaded turns hides sessions far older than the first visible turn.
  const filteredPlacements = computeVoiceSessionPlacements(
    sessions,
    [{ turnId: 'turn_recent', startedAtMs: 1795523077 * 1000 }],
    { hasOlderTurns: true },
  );
  assert.deepEqual(
    filteredPlacements.map((p) => p.session.sessionId),
    ['sess_2'],
  );

  // Local fallback session & formatting helpers.
  const local = buildLocalVoiceSession({
    sessionId: 'local_1',
    startedAtMs: 1795524000000,
    endedAtMs: 1795524075000,
    captions: [
      { id: 'c1', role: 'user', text: '测试语音' },
      { id: 'c2', role: 'assistant', text: '收到' },
    ],
  });
  assert.equal(local.source, 'local');
  assert.equal(local.durationSec, 75);
  assert.equal(formatVoiceSessionDuration(75), '1m 15s');
  assert.equal(formatVoiceSessionDuration(41), '41s');
  assert.match(formatVoiceSessionClock(1795524000000, { nowMs: 1795524000000 }), /^\d{2}:\d{2}$/);
  assert.equal(
    formatVoiceTranscriptCopyText(local.entries, { lang: 'zh' }),
    '你: 测试语音\nCodex: 收到',
  );
  assert.equal(
    formatVoiceTranscriptCopyText(local.entries, { lang: 'en' }),
    'You: 测试语音\nCodex: 收到',
  );
});
