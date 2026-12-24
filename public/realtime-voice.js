/**
 * Official Codex Realtime WebRTC Voice client (AVAS v3).
 * Uses `thread/realtime/*` experimental RPCs through the existing Codex Web
 * gateway (`window.__cwebAppBridge`) so ChatGPT Pro / Plus accounts work
 * natively over WebRTC with zero separate API key.
 */

import {
  buildLocalVoiceSession,
  computeVoiceSessionPlacements,
  formatVoiceSessionClock,
  formatVoiceSessionDuration,
  formatVoiceTranscriptCopyText,
  groupRealtimeSessions,
} from './realtime-transcript.js';

export const DEFAULT_REALTIME_VERSION = 'v3';
export const DEFAULT_REALTIME_VOICE = 'cove';
export const VOICE_PREFERENCE_KEY = 'cweb_realtime_voice_v1';
const LOCAL_VOICE_SESSIONS_KEY = 'cweb_local_voice_sessions_v1';
const MAX_LOCAL_VOICE_SESSIONS_PER_THREAD = 6;
const MAX_VOICE_LIST_PAGES = 5;
export const FALLBACK_V3_VOICES = [
  'cove', 'juniper', 'breeze', 'sol', 'ember',
  'maple', 'spruce', 'arbor', 'vale',
];
// OpenAI's ChatGPT AVAS v3 backend rejects API-key-only voices (e.g. `marin`)
// with a silent worker crash and sideband 404 `session_id_not_found`.
const CHATGPT_AVAS_UNSUPPORTED_VOICES = new Set(['marin', 'cedar']);

const ICE_GATHER_TIMEOUT_MS = 2500;
const SDP_ANSWER_TIMEOUT_MS = 25_000;
const DEFAULT_STUN_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

export function isCodexVoiceEligibleModel(model, platform) {
  const value = String(model || '').trim();
  // Native model ids are unqualified. Provider/model routes, including new
  // providers without picker metadata, must never fall through to Codex.
  return Boolean(value) && !value.includes('/') && (!platform || platform === 'codex');
}

export function formatVoiceLabel(voice) {
  const raw = String(voice || '').trim();
  if (!raw) return 'Cove';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function formatVoiceDuration(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function pickVoiceCatalog(response, { authType = 'chatgpt' } = {}) {
  const list = response?.voices || response || {};
  const isApiKey = String(authType || '').toLowerCase() === 'apikey';
  const filterChatgptVoices = (items) => (
    isApiKey ? items : items.filter((voice) => !CHATGPT_AVAS_UNSUPPORTED_VOICES.has(voice.toLowerCase()))
  );
  const v3Raw = Array.isArray(list.v3) ? list.v3.map(String).filter(Boolean) : [];
  const v3 = filterChatgptVoices([...new Set(v3Raw)]);
  const v1 = [...new Set(Array.isArray(list.v1) ? list.v1.map(String).filter(Boolean) : [])];
  const v2 = filterChatgptVoices([...new Set(Array.isArray(list.v2) ? list.v2.map(String).filter(Boolean) : [])]);

  if (v3.length) {
    const preferredOrder = isApiKey
      ? [list.defaultV2, 'marin', list.defaultV1, DEFAULT_REALTIME_VOICE, v3[0]]
      : [list.defaultV1, DEFAULT_REALTIME_VOICE, v3[0]];
    const preferred = preferredOrder
      .map((item) => String(item || '').trim())
      .find((item) => item && v3.includes(item));
    return {
      version: 'v3',
      voices: v3,
      defaultVoice: preferred || v3[0],
    };
  }
  if (v1.length) {
    const preferred = [list.defaultV1, DEFAULT_REALTIME_VOICE, v1[0]]
      .map((item) => String(item || '').trim())
      .find((item) => item && v1.includes(item));
    return {
      version: 'v1',
      voices: v1,
      defaultVoice: preferred || v1[0],
    };
  }
  if (v2.length) {
    const preferred = [list.defaultV1, DEFAULT_REALTIME_VOICE, list.defaultV2, v2[0]]
      .map((item) => String(item || '').trim())
      .find((item) => item && v2.includes(item));
    return {
      version: 'v3',
      voices: v2,
      defaultVoice: preferred || v2[0],
    };
  }
  return {
    version: DEFAULT_REALTIME_VERSION,
    voices: [...FALLBACK_V3_VOICES],
    defaultVoice: DEFAULT_REALTIME_VOICE,
  };
}

function normalizeRole(role) {
  const value = String(role || '').trim().toLowerCase();
  if (value === 'user' || value === 'human') return 'user';
  return 'assistant';
}

export function normalizeRealtimeEvent(payload) {
  const method = String(payload?.method || '');
  const params = payload?.params && typeof payload.params === 'object' ? payload.params : {};
  const threadId = String(params.threadId || '');
  if (!method.startsWith('thread/realtime/')) return null;

  if (method === 'thread/realtime/started') {
    return {
      kind: 'started',
      threadId,
      realtimeSessionId: params.realtimeSessionId ? String(params.realtimeSessionId) : '',
      version: String(params.version || DEFAULT_REALTIME_VERSION),
    };
  }
  if (method === 'thread/realtime/sdp') {
    return { kind: 'sdp', threadId, sdp: String(params.sdp || '') };
  }
  if (method === 'thread/realtime/transcript/delta') {
    return {
      kind: 'transcriptDelta',
      threadId,
      role: normalizeRole(params.role),
      delta: String(params.delta || ''),
      source: 'flat',
    };
  }
  if (method === 'thread/realtime/transcript/done') {
    return {
      kind: 'transcriptDone',
      threadId,
      role: normalizeRole(params.role),
      text: String(params.text || ''),
      source: 'flat',
    };
  }
  if (method === 'thread/realtime/item/started') {
    const item = params.item || {};
    if (item.type === 'transcriptSegment') {
      return {
        kind: 'itemStarted',
        threadId,
        itemId: String(item.id || ''),
        role: normalizeRole(item.role),
        text: String(item.text || ''),
      };
    }
    if (item.type === 'frame' && item.channels?.voice_transcript) {
      return {
        kind: 'itemStarted',
        threadId,
        itemId: String(item.id || ''),
        role: normalizeRole(item.channels.voice_transcript.role),
        text: String(item.channels.voice_transcript.text || ''),
      };
    }
    return { kind: 'itemMeta', threadId, itemType: String(item.type || ''), item };
  }
  if (method === 'thread/realtime/item/transcript/delta') {
    return {
      kind: 'itemTranscriptDelta',
      threadId,
      itemId: String(params.itemId || ''),
      delta: String(params.delta || ''),
    };
  }
  if (method === 'thread/realtime/item/completed') {
    const item = params.item || {};
    if (item.type === 'transcriptSegment') {
      return {
        kind: 'itemCompleted',
        threadId,
        itemId: String(item.id || ''),
        role: normalizeRole(item.role),
        text: String(item.text || ''),
      };
    }
    if (item.type === 'frame' && item.channels?.voice_transcript) {
      return {
        kind: 'itemCompleted',
        threadId,
        itemId: String(item.id || ''),
        role: normalizeRole(item.channels.voice_transcript.role),
        text: String(item.channels.voice_transcript.text || ''),
      };
    }
    if (item.type === 'turnInputAccepted' || item.type === 'bemItemPromoted') {
      return { kind: 'codexDelegated', threadId, itemType: String(item.type || ''), item };
    }
    return { kind: 'itemMeta', threadId, itemType: String(item.type || ''), item };
  }
  if (method === 'thread/realtime/error') {
    return { kind: 'error', threadId, message: String(params.message || '') };
  }
  if (method === 'thread/realtime/closed') {
    return { kind: 'closed', threadId, reason: params.reason ? String(params.reason) : '' };
  }
  return { kind: 'other', threadId, method, params };
}

export function reduceCaptionEntries(entries, event, maxEntries = 6) {
  const list = Array.isArray(entries) ? entries.map((item) => ({ ...item })) : [];
  if (!event) return list;

  const trim = (arr) => (arr.length > maxEntries ? arr.slice(arr.length - maxEntries) : arr);
  const sameNormalizedText = (a, b) => String(a || '').trim() === String(b || '').trim();

  if (event.kind === 'transcriptDelta') {
    const delta = String(event.delta || '');
    if (!delta) return list;
    const last = list.at(-1);
    if (last && !last.final && last.role === event.role && !last.itemId) {
      last.text += delta;
      return list;
    }
    list.push({ id: `flat-${Date.now()}-${list.length}`, itemId: '', role: event.role, text: delta, final: false });
    return trim(list);
  }

  if (event.kind === 'transcriptDone') {
    const text = String(event.text || '').trim();
    if (!text) return list;
    const last = list.at(-1);
    if (last && last.role === event.role && !last.final && !last.itemId) {
      last.text = text;
      last.final = true;
      return list;
    }
    if (last && last.role === event.role && last.final && sameNormalizedText(last.text, text)) {
      return list;
    }
    list.push({ id: `flat-${Date.now()}-${list.length}`, itemId: '', role: event.role, text, final: true });
    return trim(list);
  }

  if (event.kind === 'itemStarted') {
    const itemId = String(event.itemId || '');
    const existing = itemId ? list.find((entry) => entry.itemId === itemId) : null;
    if (existing) {
      if (event.text) existing.text = event.text;
      return list;
    }
    const text = String(event.text || '');
    const last = list.at(-1);
    if (text && last && last.role === event.role && last.final && sameNormalizedText(last.text, text)) {
      last.itemId = itemId;
      return list;
    }
    list.push({ id: itemId || `item-${Date.now()}-${list.length}`, itemId, role: event.role, text, final: false });
    return trim(list);
  }

  if (event.kind === 'itemTranscriptDelta') {
    const itemId = String(event.itemId || '');
    const delta = String(event.delta || '');
    if (!delta) return list;
    const existing = itemId ? list.find((entry) => entry.itemId === itemId) : list.at(-1);
    if (existing) {
      existing.text += delta;
      return list;
    }
    list.push({ id: itemId || `item-${Date.now()}-${list.length}`, itemId, role: 'assistant', text: delta, final: false });
    return trim(list);
  }

  if (event.kind === 'itemCompleted') {
    const itemId = String(event.itemId || '');
    const text = String(event.text || '').trim();
    const existing = itemId ? list.find((entry) => entry.itemId === itemId) : null;
    if (existing) {
      if (text) existing.text = text;
      existing.final = true;
      return list;
    }
    if (!text) return list;
    const last = list.at(-1);
    if (last && last.role === event.role && sameNormalizedText(last.text, text)) {
      last.final = true;
      if (itemId) last.itemId = itemId;
      return list;
    }
    list.push({ id: itemId || `item-${Date.now()}-${list.length}`, itemId, role: event.role, text, final: true });
    return trim(list);
  }

  return list;
}

const I18N = {
  zh: {
    startCall: '开始 Codex 语音通话',
    endCall: '结束语音通话',
    connecting: '正在建立语音连接…',
    negotiating: '正在协商 WebRTC 音频…',
    connected: '语音通话中 · 随时开口',
    listening: '正在聆听…',
    thinking: 'Codex 正在思考…',
    speaking: 'Codex 正在说话',
    reconnecting: '音频连接波动，正在恢复…',
    mutedStatus: '麦克风已静音',
    errorTitle: '语音通话未能接通',
    mute: '静音',
    unmute: '取消静音',
    hangUp: '挂断',
    retry: '重试',
    dismiss: '关闭',
    voiceLabel: '音色',
    voiceSwitched: '已切换音色为 {voice}',
    you: '你',
    codex: 'Codex',
    captionHint: '直接开口说话，支持随时打断 · Codex 也可在后台帮你执行代码与工具',
    errorNoHttps: '浏览器限制：需要 HTTPS 或 localhost 才能访问麦克风。请使用安全地址打开 Codex Web。',
    errorNoWebRtc: '当前浏览器不支持 WebRTC 实时语音通话。',
    errorMicDenied: '未获得麦克风权限，请在浏览器地址栏允许麦克风访问后重试。',
    errorMicMissing: '未检测到可用麦克风设备，请检查系统音频输入设置。',
    errorReadOnly: '网页写入已关闭，无法启动实时语音通话。',
    errorThreadCreate: '未能准备语音会话，请先新建或选择一个会话后重试。',
    errorSdpTimeout: '等待 OpenAI 实时语音应答超时，请检查网络代理或稍后重试。',
    errorWebRtcFailed: 'WebRTC 音频通道连接失败，请检查当前网络环境后重试。',
    callEnded: '语音通话已结束',
    callClosedReason: '语音通话已断开：{reason}',
    delegatedHint: '已转交 Codex 执行',
    otherThreadNote: '通话绑定在另一会话中',
    transcriptTitle: '语音通话记录',
    transcriptLines: '{count} 条对话',
    transcriptDelegated: '{count} 次后台转交',
    transcriptLocalBadge: '本次通话',
    transcriptFailed: '异常中断',
    transcriptCopy: '复制记录',
    transcriptCopied: '已复制',
    transcriptCopyFailed: '复制失败，请允许剪贴板访问，或选中文字手动复制。',
  },
  en: {
    startCall: 'Start Codex voice call',
    endCall: 'End voice call',
    connecting: 'Connecting voice call…',
    negotiating: 'Negotiating WebRTC audio…',
    connected: 'Voice live · speak anytime',
    listening: 'Listening…',
    thinking: 'Codex is thinking…',
    speaking: 'Codex is speaking',
    reconnecting: 'Audio connection unstable, recovering…',
    mutedStatus: 'Microphone muted',
    errorTitle: 'Voice call could not connect',
    mute: 'Mute',
    unmute: 'Unmute',
    hangUp: 'End',
    retry: 'Retry',
    dismiss: 'Dismiss',
    voiceLabel: 'Voice',
    voiceSwitched: 'Switched voice to {voice}',
    you: 'You',
    codex: 'Codex',
    captionHint: 'Speak naturally — interrupt anytime. Codex can also run tools on this thread.',
    errorNoHttps: 'Microphone access requires HTTPS or localhost. Open Codex Web over a secure origin.',
    errorNoWebRtc: 'This browser does not support WebRTC realtime voice calls.',
    errorMicDenied: 'Microphone permission was denied. Allow microphone access in your browser and retry.',
    errorMicMissing: 'No microphone device was found. Check your system audio input settings.',
    errorReadOnly: 'Web write mode is disabled; realtime voice cannot start in read-only mode.',
    errorThreadCreate: 'Could not prepare a thread for voice chat. Open or create a thread and retry.',
    errorSdpTimeout: 'Timed out waiting for the OpenAI realtime SDP answer. Check network connectivity and retry.',
    errorWebRtcFailed: 'WebRTC audio connection failed. Check your network and try again.',
    callEnded: 'Voice call ended',
    callClosedReason: 'Voice call disconnected: {reason}',
    delegatedHint: 'Handed off to Codex',
    otherThreadNote: 'Call active on another thread',
    transcriptTitle: 'Voice call transcript',
    transcriptLines: '{count} lines',
    transcriptLineSingle: '1 line',
    transcriptDelegated: '{count} handoffs',
    transcriptDelegatedSingle: '1 handoff',
    transcriptLocalBadge: 'This session',
    transcriptFailed: 'Disconnected',
    transcriptCopy: 'Copy transcript',
    transcriptCopied: 'Copied',
    transcriptCopyFailed: 'Copy failed. Allow clipboard access or copy the text manually.',
  },
};

function currentLang() {
  return String(document.documentElement.lang || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

function t(key, vars = null) {
  const dict = I18N[currentLang()] || I18N.zh;
  let text = dict[key] || I18N.en[key] || key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) text = text.replace(`{${k}}`, String(v));
  }
  return text;
}

function makeVoiceSessionId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `voice-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readStoredVoice(validVoices, fallback) {
  try {
    const saved = String(localStorage.getItem(VOICE_PREFERENCE_KEY) || '').trim();
    if (saved && validVoices.includes(saved)) return saved;
  } catch { /* optional */ }
  return fallback;
}

function writeStoredVoice(voice) {
  try {
    localStorage.setItem(VOICE_PREFERENCE_KEY, String(voice || ''));
  } catch { /* optional */ }
}

function waitForIceGathering(pc, timeoutMs = ICE_GATHER_TIMEOUT_MS) {
  if (!pc || pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      pc.removeEventListener?.('icegatheringstatechange', onState);
      pc.removeEventListener?.('icecandidate', onCandidate);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const onCandidate = (event) => {
      if (!event?.candidate) done();
    };
    const timer = window.setTimeout(done, timeoutMs);
    pc.addEventListener?.('icegatheringstatechange', onState);
    pc.addEventListener?.('icecandidate', onCandidate);
  });
}

function describeMediaError(error) {
  const name = String(error?.name || '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return t('errorMicDenied');
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return t('errorMicMissing');
  }
  return String(error?.message || error || t('errorTitle'));
}

function mountRealtimeVoice() {
  const button = document.getElementById('voiceCallButton');
  const dock = document.getElementById('voiceDock');
  const audioEl = document.getElementById('realtimeRemoteAudio');
  if (!button || !dock) return;

  const getBridge = () => window.__cwebAppBridge || null;

  let voiceCatalog = {
    version: DEFAULT_REALTIME_VERSION,
    voices: [...FALLBACK_V3_VOICES],
    defaultVoice: DEFAULT_REALTIME_VOICE,
  };
  let voicesLoaded = false;
  let voicesLoading = null;
  let selectedVoice = readStoredVoice(voiceCatalog.voices, voiceCatalog.defaultVoice);
  let callSeq = 0;

  let session = {
    seq: 0,
    status: 'idle', // idle | connecting | negotiating | connected | reconnecting | error
    phase: 'idle',  // idle | listening | thinking | speaking
    threadId: '',
    realtimeSessionId: '',
    muted: false,
    startedAt: 0,
    callStartedAtMs: 0,
    elapsedSec: 0,
    errorMessage: '',
    delegatedNotice: '',
    captions: [],
    fullTranscript: [],
    sawServerTranscript: false,
    pc: null,
    dc: null,
    localStream: null,
    remoteStream: null,
    audioCtx: null,
    localAnalyser: null,
    remoteAnalyser: null,
    meterRaf: 0,
    timerId: 0,
    sdpTimerId: 0,
    resolveSdp: null,
    rejectSdp: null,
    pendingClosedThreadId: '',
    resolvePendingClosed: null,
    remoteStarted: false,
    voiceSwitching: false,
  };

  let dockEls = null;

  // Timeline voice transcript archive state (`thread/realtime/list` + legacy local fallback).
  const voiceSessionsCache = new Map(); // threadId -> { coverage, sessions, fetchedAt }
  const localVoiceSessionsByThread = new Map(); // threadId -> VoiceSession[]
  const expandedVoiceSessions = new Set();
  let voiceListSerial = 0;
  let voicePendingRetryTimer = 0;

  function localSessionsStorageKey() {
    const scope = getBridge()?.getScope?.();
    if (scope?.collection) return `cweb:managed:${scope.collection}:${LOCAL_VOICE_SESSIONS_KEY}`;
    return LOCAL_VOICE_SESSIONS_KEY;
  }

  function readStoredLocalSessions(threadId) {
    const tid = String(threadId || '');
    if (!tid) return [];
    const inMem = localVoiceSessionsByThread.get(tid);
    if (inMem) return inMem;
    try {
      const raw = window.sessionStorage?.getItem(localSessionsStorageKey());
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (Array.isArray(v)) localVoiceSessionsByThread.set(k, v);
        }
      }
    } catch { /* sessionStorage optional */ }
    return localVoiceSessionsByThread.get(tid) || [];
  }

  function saveLocalVoiceSession(threadId, voiceSession) {
    const tid = String(threadId || '');
    if (!tid || !voiceSession || !voiceSession.entries?.length) return;
    const existing = readStoredLocalSessions(tid).filter((item) => item.sessionId !== voiceSession.sessionId);
    existing.push(voiceSession);
    const trimmed = existing.slice(-MAX_LOCAL_VOICE_SESSIONS_PER_THREAD);
    localVoiceSessionsByThread.set(tid, trimmed);
    try {
      const payload = {};
      for (const [k, v] of localVoiceSessionsByThread.entries()) {
        if (v.length) payload[k] = v.slice(-MAX_LOCAL_VOICE_SESSIONS_PER_THREAD);
      }
      window.sessionStorage?.setItem(localSessionsStorageKey(), JSON.stringify(payload));
    } catch { /* ignore quota errors */ }
  }

  function activeThreadIdFromState() {
    const state = getBridge()?.getState?.();
    if (!state || state.homeView) return '';
    return String(state.currentThread?.id || '');
  }

  function removeVoiceSessionCards(timeline) {
    if (!timeline) return;
    timeline.querySelectorAll(':scope > .voice-session-card').forEach((node) => node.remove());
  }

  function formatLineCountLabel(count) {
    if (currentLang() === 'en' && count === 1) return t('transcriptLineSingle');
    return t('transcriptLines', { count });
  }

  function formatDelegatedCountLabel(count) {
    if (currentLang() === 'en' && count === 1) return t('transcriptDelegatedSingle');
    return t('transcriptDelegated', { count });
  }

  function voiceSessionSignature(voiceSession) {
    const last = voiceSession.entries.at(-1);
    return [
      voiceSession.sessionId,
      voiceSession.source,
      voiceSession.outcome,
      voiceSession.durationSec,
      voiceSession.delegatedTurnIds?.length || 0,
      voiceSession.entries.length,
      last?.text || '',
      currentLang(),
    ].join('|');
  }

  function buildVoiceSessionCard(voiceSession, threadId) {
    const card = document.createElement('details');
    card.className = 'voice-session-card';
    card.dataset.voiceSessionId = voiceSession.sessionId;
    card.dataset.voiceThreadId = threadId;
    card.dataset.voiceSource = voiceSession.source || 'official';
    card.dataset.voiceSignature = voiceSessionSignature(voiceSession);
    if (expandedVoiceSessions.has(voiceSession.sessionId)) {
      card.open = true;
    }
    card.addEventListener('toggle', () => {
      if (card.open) expandedVoiceSessions.add(voiceSession.sessionId);
      else expandedVoiceSessions.delete(voiceSession.sessionId);
    });

    const summary = document.createElement('summary');
    summary.className = 'voice-session-summary';

    const icon = document.createElement('span');
    icon.className = 'voice-session-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 10v4"/><path d="M9 6v12"/><path d="M13 3v18"/><path d="M17 7v10"/><path d="M21 10v4"/></svg>';

    const copyWrap = document.createElement('span');
    copyWrap.className = 'voice-session-head-copy';

    const titleRow = document.createElement('span');
    titleRow.className = 'voice-session-title-row';

    const title = document.createElement('strong');
    title.className = 'voice-session-title';
    title.textContent = t('transcriptTitle');
    titleRow.append(title);

    if (voiceSession.source === 'local') {
      const badge = document.createElement('span');
      badge.className = 'voice-session-source-badge';
      badge.textContent = t('transcriptLocalBadge');
      titleRow.append(badge);
    }

    const metaParts = [];
    const clock = formatVoiceSessionClock(voiceSession.startedAtMs);
    if (clock) metaParts.push(clock);
    const dur = formatVoiceSessionDuration(voiceSession.durationSec);
    if (dur) metaParts.push(dur);
    metaParts.push(formatLineCountLabel(voiceSession.entries.length));
    if (voiceSession.delegatedTurnIds?.length) {
      metaParts.push(formatDelegatedCountLabel(voiceSession.delegatedTurnIds.length));
    }
    if (voiceSession.outcome === 'failed') {
      metaParts.push(t('transcriptFailed'));
    }

    const meta = document.createElement('span');
    meta.className = 'voice-session-meta';
    meta.textContent = metaParts.join(' · ');
    titleRow.append(meta);
    copyWrap.append(titleRow);

    if (voiceSession.preview) {
      const preview = document.createElement('span');
      preview.className = 'voice-session-preview';
      preview.textContent = voiceSession.preview;
      copyWrap.append(preview);
    }

    const chevron = document.createElement('span');
    chevron.className = 'voice-session-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '›';

    summary.append(icon, copyWrap, chevron);

    const body = document.createElement('div');
    body.className = 'voice-session-body';

    const list = document.createElement('div');
    list.className = 'voice-transcript-list';
    for (const entry of voiceSession.entries) {
      const row = document.createElement('div');
      row.className = `voice-transcript-row is-${entry.role}`;
      const roleEl = document.createElement('span');
      roleEl.className = 'voice-transcript-role';
      roleEl.textContent = entry.role === 'user' ? t('you') : t('codex');
      const textEl = document.createElement('span');
      textEl.className = 'voice-transcript-text';
      textEl.textContent = entry.text;
      row.append(roleEl, textEl);
      list.append(row);
    }
    body.append(list);

    const footer = document.createElement('div');
    footer.className = 'voice-session-footer';

    const footerMeta = document.createElement('span');
    footerMeta.className = 'voice-session-footer-meta';
    footerMeta.textContent = [clock, dur, formatLineCountLabel(voiceSession.entries.length)].filter(Boolean).join(' · ');

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'voice-session-copy-btn';
    copyBtn.textContent = t('transcriptCopy');
    copyBtn.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const formatted = formatVoiceTranscriptCopyText(voiceSession.entries, { lang: currentLang() });
      if (!formatted) return;
      const bridge = getBridge();
      try {
        if (bridge?.copyText) await bridge.copyText(formatted);
        else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(formatted);
        else throw new Error('clipboard unavailable');
        const token = {};
        copyBtn._copyToken = token;
        copyBtn.textContent = t('transcriptCopied');
        window.setTimeout(() => {
          if (copyBtn._copyToken === token) {
            copyBtn.textContent = t('transcriptCopy');
            delete copyBtn._copyToken;
          }
        }, 1800);
      } catch {
        bridge?.toast?.(t('transcriptCopyFailed'), 'error');
      }
    });

    footer.append(footerMeta, copyBtn);
    body.append(footer);
    card.append(summary, body);
    return card;
  }

  function resolveSessionsForThread(threadId) {
    const tid = String(threadId || '');
    if (!tid) return [];
    const cached = voiceSessionsCache.get(tid);
    const localSessions = readStoredLocalSessions(tid);
    let combined = [];
    if (cached?.coverage === 'ready') {
      combined = cached.sessions || [];
    } else if (cached?.coverage === 'pending') {
      const official = cached.sessions || [];
      const officialIds = new Set(official.map((item) => item.sessionId));
      combined = [...official, ...localSessions.filter((item) => !officialIds.has(item.sessionId))];
    } else {
      combined = localSessions;
    }

    // Keep the currently active live call inside the voice dock until hang-up.
    const activeSessionId = (isCallActive() && session.threadId === tid) ? session.realtimeSessionId : '';
    if (!activeSessionId) return combined;
    return combined.filter((item) => item.sessionId !== activeSessionId);
  }

  function syncVoiceTranscriptCards(threadId = activeThreadIdFromState(), { scrollIfNearBottom = false } = {}) {
    const timeline = document.getElementById('timeline');
    if (!timeline) return;
    const tid = String(threadId || '');
    const currentTid = activeThreadIdFromState();
    if (!tid || tid !== currentTid || timeline.classList.contains('hidden')) {
      removeVoiceSessionCards(timeline);
      return;
    }

    const sessions = resolveSessionsForThread(tid);
    if (!sessions.length) {
      removeVoiceSessionCards(timeline);
      return;
    }

    const wasNearBottom = (timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight) < 96;
    const turnBlocks = [...timeline.querySelectorAll(':scope > .turn-block[data-turn-id]')];
    const renderedTurns = turnBlocks.map((block) => ({
      turnId: String(block.dataset.turnId || ''),
      startedAtMs: Number(block.dataset.turnStartedAt) || null,
    }));
    const pager = getBridge()?.getHistoryPagerState?.() || { fullHistoryMode: false, hasMore: false };
    const hasOlderTurns = Boolean(pager.hasMore) && !pager.fullHistoryMode;
    const placements = computeVoiceSessionPlacements(sessions, renderedTurns, { hasOlderTurns });

    const existingById = new Map();
    for (const node of [...timeline.querySelectorAll(':scope > .voice-session-card')]) {
      const sid = String(node.dataset.voiceSessionId || '');
      const owner = String(node.dataset.voiceThreadId || '');
      if (!sid || owner !== tid) {
        node.remove();
        continue;
      }
      existingById.set(sid, node);
    }

    const wantedIds = new Set(placements.map((p) => p.session.sessionId));
    for (const [sid, node] of existingById.entries()) {
      if (!wantedIds.has(sid)) {
        node.remove();
        existingById.delete(sid);
      }
    }

    const blockByTurnId = new Map(turnBlocks.map((block) => [String(block.dataset.turnId || ''), block]));
    const buckets = new Map(); // beforeTurnId (string | '') -> card[]
    for (const { session: voiceSession, beforeTurnId } of placements) {
      const sig = voiceSessionSignature(voiceSession);
      let card = existingById.get(voiceSession.sessionId);
      if (!card || card.dataset.voiceSignature !== sig) {
        const nextCard = buildVoiceSessionCard(voiceSession, tid);
        if (card) card.replaceWith(nextCard);
        card = nextCard;
        existingById.set(voiceSession.sessionId, card);
      }
      const key = (beforeTurnId && blockByTurnId.has(beforeTurnId)) ? beforeTurnId : '';
      const list = buckets.get(key) || [];
      list.push(card);
      buckets.set(key, list);
    }

    for (const [key, cards] of buckets.entries()) {
      let expectedNext = key ? blockByTurnId.get(key) : null;
      for (let i = cards.length - 1; i >= 0; i -= 1) {
        const card = cards[i];
        if (card.parentElement !== timeline || card.nextElementSibling !== expectedNext) {
          timeline.insertBefore(card, expectedNext);
        }
        expectedNext = card;
      }
    }

    if (scrollIfNearBottom && wasNearBottom) {
      timeline.scrollTop = timeline.scrollHeight;
    }
  }

  async function fetchOfficialVoiceSessions(threadId) {
    const bridge = getBridge();
    const state = bridge?.getState?.();
    if (!threadId || !bridge?.hasRequest?.('thread/realtime/list') || !state?.meta?.capabilities?.experimentalApi) {
      return { coverage: 'unsupported', sessions: [] };
    }
    const rows = [];
    let cursor = null;
    let coverage = 'ready';
    const seenCursors = new Set();

    try {
      for (let page = 0; page < MAX_VOICE_LIST_PAGES; page += 1) {
        const params = { threadId, limit: 200, order: 'observedAt' };
        if (cursor) params.cursor = cursor;
        const result = await bridge.rpc('thread/realtime/list', params);
        coverage = String(result?.coverage || 'ready');
        if (Array.isArray(result?.data)) rows.push(...result.data);
        const nextCursor = result?.nextCursor ? String(result.nextCursor) : '';
        if (!nextCursor || seenCursors.has(nextCursor) || coverage === 'unsupported') break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      return {
        coverage,
        sessions: groupRealtimeSessions(rows, { source: 'official' }),
      };
    } catch {
      return { coverage: 'error', sessions: [] };
    }
  }

  async function loadAndRenderVoiceTranscripts(threadId, { force = false, scrollIfNearBottom = false, retryIfPending = false, retryCount = 0 } = {}) {
    const tid = String(threadId || '');
    if (voicePendingRetryTimer) {
      window.clearTimeout(voicePendingRetryTimer);
      voicePendingRetryTimer = 0;
    }
    if (!tid) {
      removeVoiceSessionCards(document.getElementById('timeline'));
      return;
    }

    // Paint cached / local records immediately for zero flicker.
    syncVoiceTranscriptCards(tid, { scrollIfNearBottom: false });

    const cached = voiceSessionsCache.get(tid);
    if (!force && cached && cached.coverage === 'ready' && (Date.now() - cached.fetchedAt) < 1500) {
      return;
    }

    const serial = ++voiceListSerial;
    const fetched = await fetchOfficialVoiceSessions(tid);
    if (serial !== voiceListSerial || activeThreadIdFromState() !== tid) return;

    voiceSessionsCache.set(tid, { ...fetched, fetchedAt: Date.now() });
    syncVoiceTranscriptCards(tid, { scrollIfNearBottom });

    if (retryIfPending && fetched.coverage === 'pending' && retryCount < 2) {
      voicePendingRetryTimer = window.setTimeout(() => {
        voicePendingRetryTimer = 0;
        if (activeThreadIdFromState() === tid) {
          void loadAndRenderVoiceTranscripts(tid, {
            force: true,
            scrollIfNearBottom,
            retryIfPending: true,
            retryCount: retryCount + 1,
          });
        }
      }, 750);
    }
  }

  function selectedModelSupportsVoice() {
    const select = document.getElementById('modelSelect');
    if (select) return isCodexVoiceEligibleModel(select.value, select.selectedOptions[0]?.dataset.platform);
    return isCodexVoiceEligibleModel(getBridge()?.getState?.()?.currentThread?.model);
  }

  function isRealtimeApiAvailable() {
    const bridge = getBridge();
    const state = bridge?.getState?.();
    return Boolean(
      bridge
      && state?.meta?.capabilities?.experimentalApi
      && bridge.hasRequest?.('thread/realtime/start')
    );
  }

  function isCallActive() {
    return ['connecting', 'negotiating', 'connected', 'reconnecting'].includes(session.status);
  }

  async function ensureVoicesLoaded() {
    const bridge = getBridge();
    if (voicesLoaded || voicesLoading || !isRealtimeApiAvailable()) return;
    if (!bridge?.hasRequest?.('thread/realtime/listVoices')) return;
    voicesLoading = (async () => {
      try {
        const result = await bridge.rpc('thread/realtime/listVoices', {});
        const state = bridge.getState?.();
        const authType = state?.accountUsage?.results?.['account/read']?.result?.account?.type || 'chatgpt';
        voiceCatalog = pickVoiceCatalog(result, { authType });
        selectedVoice = readStoredVoice(voiceCatalog.voices, voiceCatalog.defaultVoice);
        voicesLoaded = true;
        if (dockEls) populateVoiceSelect(dockEls.voiceSelect);
      } catch {
        // Keep built-in fallback list cleanly.
      } finally {
        voicesLoading = null;
      }
    })();
    return voicesLoading;
  }

  function populateVoiceSelect(selectEl) {
    if (!selectEl) return;
    const current = selectedVoice;
    selectEl.replaceChildren(
      ...voiceCatalog.voices.map((voice) => new Option(formatVoiceLabel(voice), voice))
    );
    selectEl.value = voiceCatalog.voices.includes(current) ? current : voiceCatalog.defaultVoice;
  }

  function ensureDockDom() {
    if (dockEls) return dockEls;
    dock.replaceChildren();

    const head = document.createElement('div');
    head.className = 'voice-dock-head';

    const statusGroup = document.createElement('div');
    statusGroup.className = 'voice-dock-status';

    const dot = document.createElement('span');
    dot.className = 'voice-dock-dot';
    dot.setAttribute('aria-hidden', 'true');

    const meter = document.createElement('div');
    meter.className = 'voice-meter';
    meter.setAttribute('aria-hidden', 'true');
    const bars = [];
    for (let i = 0; i < 5; i += 1) {
      const bar = document.createElement('span');
      bar.className = 'voice-meter-bar';
      meter.append(bar);
      bars.push(bar);
    }

    const statusCopy = document.createElement('div');
    statusCopy.className = 'voice-dock-copy';

    const statusLabel = document.createElement('strong');
    statusLabel.className = 'voice-dock-label';

    const statusSub = document.createElement('span');
    statusSub.className = 'voice-dock-sub';

    statusCopy.append(statusLabel, statusSub);

    const timer = document.createElement('span');
    timer.className = 'voice-dock-timer';
    timer.textContent = '00:00';

    statusGroup.append(dot, meter, statusCopy, timer);

    const actions = document.createElement('div');
    actions.className = 'voice-dock-actions';

    const voiceSelect = document.createElement('select');
    voiceSelect.id = 'voiceSelect';
    voiceSelect.className = 'voice-select';
    populateVoiceSelect(voiceSelect);
    voiceSelect.addEventListener('change', () => {
      const next = String(voiceSelect.value || '').trim();
      if (!next || next === selectedVoice) return;
      selectedVoice = next;
      writeStoredVoice(next);
      getBridge()?.toast?.(t('voiceSwitched', { voice: formatVoiceLabel(next) }));
      if (isCallActive() && !session.voiceSwitching) {
        session.voiceSwitching = true;
        void restartWithNewVoice();
      }
    });

    const muteBtn = document.createElement('button');
    muteBtn.id = 'voiceMuteButton';
    muteBtn.type = 'button';
    muteBtn.className = 'voice-action-btn voice-mute-btn';
    muteBtn.addEventListener('click', toggleMute);

    const hangupBtn = document.createElement('button');
    hangupBtn.id = 'voiceHangupButton';
    hangupBtn.type = 'button';
    hangupBtn.className = 'voice-action-btn voice-hangup-btn';
    hangupBtn.addEventListener('click', () => {
      if (session.status === 'error') {
        clearErrorAndHide();
      } else {
        void stopVoiceCall({ notifyServer: true, refreshThread: true, announce: true });
      }
    });

    const retryBtn = document.createElement('button');
    retryBtn.id = 'voiceRetryButton';
    retryBtn.type = 'button';
    retryBtn.className = 'voice-action-btn voice-retry-btn hidden';
    retryBtn.addEventListener('click', () => {
      void startVoiceCall();
    });

    actions.append(voiceSelect, muteBtn, retryBtn, hangupBtn);
    head.append(statusGroup, actions);

    const captions = document.createElement('div');
    captions.id = 'voiceCaptions';
    captions.className = 'voice-captions';

    dock.append(head, captions);
    dockEls = {
      head,
      dot,
      meter,
      bars,
      statusLabel,
      statusSub,
      timer,
      voiceSelect,
      muteBtn,
      retryBtn,
      hangupBtn,
      captions,
    };
    return dockEls;
  }

  function statusHeadingText() {
    if (session.status === 'connecting') return t('connecting');
    if (session.status === 'negotiating') return t('negotiating');
    if (session.status === 'reconnecting') return t('reconnecting');
    if (session.status === 'error') return t('errorTitle');
    if (session.muted) return t('mutedStatus');
    if (session.phase === 'speaking') return t('speaking');
    if (session.phase === 'listening') return t('listening');
    if (session.phase === 'thinking') return t('thinking');
    return t('connected');
  }

  function renderDock() {
    const visible = session.status !== 'idle';
    dock.classList.toggle('hidden', !visible);
    dock.setAttribute('aria-hidden', String(!visible));
    dock.dataset.status = session.status;
    dock.dataset.phase = session.muted ? 'muted' : session.phase;
    if (!visible) return;

    const els = ensureDockDom();
    els.statusLabel.textContent = statusHeadingText();

    const bridge = getBridge();
    const activeThreadId = String(bridge?.getState?.()?.currentThread?.id || '');
    const onOtherThread = Boolean(session.threadId && activeThreadId && session.threadId !== activeThreadId);
    const subParts = [];
    if (session.status === 'error') {
      subParts.push(session.errorMessage || t('errorTitle'));
    } else {
      if (session.delegatedNotice) subParts.push(session.delegatedNotice);
      if (onOtherThread) subParts.push(t('otherThreadNote'));
    }
    els.statusSub.textContent = subParts.join(' · ');
    els.statusSub.classList.toggle('hidden', !subParts.length);

    const showTimer = session.status === 'connected' || session.status === 'reconnecting';
    els.timer.textContent = formatVoiceDuration(session.elapsedSec);
    els.timer.classList.toggle('hidden', !showTimer);
    els.meter.classList.toggle('hidden', session.status === 'error');

    els.voiceSelect.setAttribute('aria-label', t('voiceLabel'));
    els.voiceSelect.title = t('voiceLabel');
    els.voiceSelect.disabled = !selectedModelSupportsVoice() || session.status === 'connecting' || session.status === 'negotiating';
    if (els.voiceSelect.value !== selectedVoice && voiceCatalog.voices.includes(selectedVoice)) {
      els.voiceSelect.value = selectedVoice;
    }

    const isError = session.status === 'error';
    els.muteBtn.classList.toggle('hidden', isError);
    els.muteBtn.disabled = !isCallActive() || !session.localStream;
    els.muteBtn.setAttribute('aria-pressed', String(session.muted));
    els.muteBtn.classList.toggle('is-muted', session.muted);
    els.muteBtn.textContent = session.muted ? t('unmute') : t('mute');

    els.retryBtn.classList.toggle('hidden', !isError);
    els.retryBtn.textContent = t('retry');

    els.hangupBtn.textContent = isError ? t('dismiss') : t('hangUp');
    els.hangupBtn.setAttribute('aria-label', isError ? t('dismiss') : t('endCall'));

    renderCaptions(els.captions);
  }

  function renderCaptions(container) {
    if (!container) return;
    if (session.status === 'error') {
      container.replaceChildren();
      container.classList.add('hidden');
      return;
    }
    container.classList.remove('hidden');
    if (!session.captions.length) {
      const hint = document.createElement('div');
      hint.className = 'voice-caption-hint';
      hint.textContent = t('captionHint');
      container.replaceChildren(hint);
      return;
    }
    const visibleItems = session.captions.slice(-3);
    const nodes = visibleItems.map((entry) => {
      const row = document.createElement('div');
      row.className = `voice-caption-row is-${entry.role}${entry.final ? '' : ' is-live'}`;
      const badge = document.createElement('span');
      badge.className = 'voice-caption-role';
      badge.textContent = entry.role === 'user' ? t('you') : t('codex');
      const text = document.createElement('span');
      text.className = 'voice-caption-text';
      text.textContent = entry.text;
      row.append(badge, text);
      return row;
    });
    container.replaceChildren(...nodes);
    container.scrollTop = container.scrollHeight;
  }

  function syncButtonState() {
    const bridge = getBridge();
    const eligible = isRealtimeApiAvailable() && selectedModelSupportsVoice();
    // Cancel pending setup on a model change. An established call retains its
    // own mute and hang-up controls in the dock, independent of the composer.
    if (!eligible && (session.status === 'connecting' || session.status === 'negotiating')) {
      void stopVoiceCall({ refreshThread: false });
      return;
    }
    if (!eligible && session.status === 'error') return clearErrorAndHide();
    button.classList.toggle('hidden', !eligible);
    button.setAttribute('aria-hidden', String(!eligible));

    const active = isCallActive();
    button.classList.toggle('is-active', active);
    button.classList.toggle('is-connecting', session.status === 'connecting' || session.status === 'negotiating');
    button.setAttribute('aria-pressed', String(active));

    const label = active ? t('endCall') : t('startCall');
    button.setAttribute('aria-label', label);
    button.title = label;

    const writeBlocked = !active && bridge?.canWebWrite && !bridge.canWebWrite();
    button.disabled = !eligible || Boolean(writeBlocked);

    if (eligible && !voicesLoaded && !voicesLoading) {
      void ensureVoicesLoaded();
    }
    renderDock();
  }

  function stopMeter() {
    if (session.meterRaf) {
      window.cancelAnimationFrame(session.meterRaf);
      session.meterRaf = 0;
    }
    if (dockEls?.bars) {
      for (const bar of dockEls.bars) bar.style.removeProperty('--voice-bar-scale');
    }
  }

  function computeAnalyserLevel(analyser, buffer) {
    if (!analyser || !buffer) return 0;
    try {
      analyser.getByteTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const normalized = (buffer[i] - 128) / 128;
        sum += normalized * normalized;
      }
      return Math.min(1, Math.sqrt(sum / buffer.length) * 3.8);
    } catch {
      return 0;
    }
  }

  function startMeterLoop() {
    stopMeter();
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
    const localBuf = session.localAnalyser ? new Uint8Array(session.localAnalyser.fftSize) : null;
    const remoteBuf = session.remoteAnalyser ? new Uint8Array(session.remoteAnalyser.fftSize) : null;
    const weights = [0.55, 0.85, 1.0, 0.8, 0.5];
    let lastTick = 0;

    const frame = (now) => {
      if (!isCallActive()) {
        session.meterRaf = 0;
        return;
      }
      if (now - lastTick >= 55) {
        lastTick = now;
        const remoteLevel = computeAnalyserLevel(session.remoteAnalyser, remoteBuf);
        const localLevel = session.muted ? 0 : computeAnalyserLevel(session.localAnalyser, localBuf);
        const phaseFloor = session.phase === 'speaking' ? 0.42 : session.phase === 'listening' ? 0.34 : 0.08;
        const level = Math.max(remoteLevel, localLevel, phaseFloor);
        if (dockEls?.bars) {
          dockEls.bars.forEach((bar, idx) => {
            const ripple = 0.72 + 0.28 * Math.sin(now * 0.011 + idx * 1.15);
            const scale = Math.max(0.22, Math.min(1, level * weights[idx] * ripple));
            bar.style.setProperty('--voice-bar-scale', scale.toFixed(3));
          });
        }
      }
      session.meterRaf = window.requestAnimationFrame(frame);
    };
    session.meterRaf = window.requestAnimationFrame(frame);
  }

  function attachAnalyser(stream, kind) {
    if (!stream || !session.audioCtx) return;
    try {
      if (session.audioCtx.state === 'suspended') {
        void session.audioCtx.resume().catch(() => {});
      }
      const source = session.audioCtx.createMediaStreamSource(stream);
      const analyser = session.audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);
      if (kind === 'local') session.localAnalyser = analyser;
      else session.remoteAnalyser = analyser;
    } catch {
      // Visual audio meter is optional when Web Audio API is unavailable.
    }
  }

  function startCallTimer() {
    if (session.timerId) return;
    session.startedAt = Date.now();
    session.elapsedSec = 0;
    session.timerId = window.setInterval(() => {
      if (!isCallActive()) return;
      session.elapsedSec = Math.floor((Date.now() - session.startedAt) / 1000);
      if (dockEls?.timer) dockEls.timer.textContent = formatVoiceDuration(session.elapsedSec);
    }, 1000);
  }

  function stopCallTimer() {
    if (session.timerId) {
      window.clearInterval(session.timerId);
      session.timerId = 0;
    }
  }

  function teardownMediaResources() {
    stopMeter();
    stopCallTimer();
    if (session.sdpTimerId) {
      window.clearTimeout(session.sdpTimerId);
      session.sdpTimerId = 0;
    }
    session.resolveSdp = null;
    session.rejectSdp = null;

    if (session.dc) {
      try { session.dc.close(); } catch { /* ignore */ }
      session.dc = null;
    }
    if (session.pc) {
      try {
        session.pc.ontrack = null;
        session.pc.onconnectionstatechange = null;
        session.pc.oniceconnectionstatechange = null;
        session.pc.close();
      } catch { /* ignore */ }
      session.pc = null;
    }
    if (session.localStream) {
      try {
        for (const track of session.localStream.getTracks()) track.stop();
      } catch { /* ignore */ }
      session.localStream = null;
    }
    session.remoteStream = null;
    if (audioEl) {
      try {
        audioEl.pause();
        audioEl.srcObject = null;
      } catch { /* ignore */ }
    }
    session.localAnalyser = null;
    session.remoteAnalyser = null;
    if (session.audioCtx) {
      try { void session.audioCtx.close().catch(() => {}); } catch { /* ignore */ }
      session.audioCtx = null;
    }
  }

  function clearErrorAndHide() {
    teardownMediaResources();
    session.status = 'idle';
    session.phase = 'idle';
    session.errorMessage = '';
    session.delegatedNotice = '';
    session.threadId = '';
    session.realtimeSessionId = '';
    session.callStartedAtMs = 0;
    session.captions = [];
    session.fullTranscript = [];
    session.muted = false;
    session.remoteStarted = false;
    syncButtonState();
  }

  function enterError(message) {
    const seq = session.seq;
    const threadToStop = session.remoteStarted ? session.threadId : '';
    teardownMediaResources();
    session.status = 'error';
    session.phase = 'idle';
    session.errorMessage = String(message || t('errorTitle'));
    session.remoteStarted = false;
    syncButtonState();
    getBridge()?.toast?.(session.errorMessage, 'error');
    if (threadToStop) {
      void sendRealtimeStop(threadToStop).catch(() => {});
    }
    if (session.seq === seq) session.voiceSwitching = false;
  }

  async function sendRealtimeStop(threadId) {
    const bridge = getBridge();
    if (!threadId || !bridge?.hasRequest?.('thread/realtime/stop')) return;
    await bridge.rpc('thread/realtime/stop', { threadId });
  }

  async function stopVoiceCall({ notifyServer = true, refreshThread = true, announce = false, keepVoiceSwitching = false, waitForClosed = false } = {}) {
    const threadId = session.threadId;
    const wasStarted = session.remoteStarted;
    const localSnapshot = !keepVoiceSwitching && threadId
      ? buildLocalVoiceSession({
        sessionId: session.realtimeSessionId || `local-${session.callStartedAtMs || Date.now()}`,
        startedAtMs: session.callStartedAtMs || session.startedAt || Date.now(),
        endedAtMs: Date.now(),
        captions: session.fullTranscript,
      })
      : null;
    if (localSnapshot) {
      saveLocalVoiceSession(threadId, localSnapshot);
    }

    callSeq += 1;
    session.seq = callSeq;
    teardownMediaResources();
    session.status = 'idle';
    session.phase = 'idle';
    session.muted = false;
    session.errorMessage = '';
    session.delegatedNotice = '';
    session.threadId = '';
    session.realtimeSessionId = '';
    session.callStartedAtMs = 0;
    session.captions = [];
    session.fullTranscript = [];
    session.sawServerTranscript = false;
    session.remoteStarted = false;
    if (!keepVoiceSwitching) session.voiceSwitching = false;
    syncButtonState();

    if (notifyServer && threadId && wasStarted) {
      let closedPromise = null;
      if (waitForClosed) {
        closedPromise = new Promise((resolve) => {
          const timer = window.setTimeout(() => {
            if (session.resolvePendingClosed === finish) {
              session.pendingClosedThreadId = '';
              session.resolvePendingClosed = null;
            }
            resolve();
          }, 600);
          const finish = () => {
            window.clearTimeout(timer);
            session.pendingClosedThreadId = '';
            session.resolvePendingClosed = null;
            resolve();
          };
          session.pendingClosedThreadId = threadId;
          session.resolvePendingClosed = finish;
        });
      }
      try {
        await sendRealtimeStop(threadId);
      } catch {
        // Server session may have already ended.
        if (session.resolvePendingClosed) session.resolvePendingClosed();
      }
      if (closedPromise) await closedPromise;
    }
    if (announce) {
      getBridge()?.toast?.(t('callEnded'));
    }
    if (!keepVoiceSwitching && threadId && activeThreadIdFromState() === threadId) {
      void loadAndRenderVoiceTranscripts(threadId, {
        force: true,
        scrollIfNearBottom: true,
        retryIfPending: true,
      });
    }
    if (refreshThread && threadId) {
      window.setTimeout(() => {
        void getBridge()?.refreshCurrentThread?.(threadId).catch(() => {});
        if (activeThreadIdFromState() === threadId) {
          void loadAndRenderVoiceTranscripts(threadId, {
            force: true,
            scrollIfNearBottom: true,
            retryIfPending: true,
          });
        }
      }, 350);
    }
  }

  async function restartWithNewVoice() {
    try {
      await stopVoiceCall({
        notifyServer: true,
        refreshThread: false,
        announce: false,
        keepVoiceSwitching: true,
        waitForClosed: true,
      });
      await startVoiceCall();
    } finally {
      session.voiceSwitching = false;
    }
  }

  function toggleMute() {
    if (!session.localStream || !isCallActive()) return;
    session.muted = !session.muted;
    for (const track of session.localStream.getAudioTracks()) {
      track.enabled = !session.muted;
    }
    renderDock();
  }

  function handleDataChannelMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw || ''));
    } catch {
      return;
    }
    const type = String(msg?.type || '');
    if (!type || !isCallActive()) return;

    if (type === 'input_audio_buffer.speech_started') {
      session.phase = 'listening';
      renderDock();
      return;
    }
    if (type === 'input_audio_buffer.speech_stopped') {
      session.phase = 'thinking';
      renderDock();
      return;
    }
    if (type === 'output_audio_buffer.started' || type === 'response.audio.delta' || type === 'response.output_audio.delta') {
      session.phase = 'speaking';
      renderDock();
      return;
    }
    if (type === 'output_audio_buffer.stopped' || type === 'response.done') {
      session.phase = 'idle';
      renderDock();
      return;
    }

    // Fallback captions via WebRTC data channel when backend transcript events haven't fired.
    if (!session.sawServerTranscript) {
      if (type === 'response.audio_transcript.delta' || type === 'response.output_audio_transcript.delta') {
        const dcEvent = {
          kind: 'transcriptDelta',
          role: 'assistant',
          delta: String(msg.delta || ''),
        };
        session.captions = reduceCaptionEntries(session.captions, dcEvent);
        session.fullTranscript = reduceCaptionEntries(session.fullTranscript, dcEvent, 200);
        renderDock();
      } else if (type === 'response.audio_transcript.done' || type === 'response.output_audio_transcript.done') {
        const dcEvent = {
          kind: 'transcriptDone',
          role: 'assistant',
          text: String(msg.transcript || msg.text || ''),
        };
        session.captions = reduceCaptionEntries(session.captions, dcEvent);
        session.fullTranscript = reduceCaptionEntries(session.fullTranscript, dcEvent, 200);
        renderDock();
      } else if (type === 'conversation.item.input_audio_transcription.completed') {
        const dcEvent = {
          kind: 'transcriptDone',
          role: 'user',
          text: String(msg.transcript || msg.text || ''),
        };
        session.captions = reduceCaptionEntries(session.captions, dcEvent);
        session.fullTranscript = reduceCaptionEntries(session.fullTranscript, dcEvent, 200);
        renderDock();
      }
    }
  }

  function handleRealtimeNotification(payload) {
    const event = normalizeRealtimeEvent(payload);
    if (!event) return;
    if (event.kind === 'closed' && session.resolvePendingClosed && (!event.threadId || event.threadId === session.pendingClosedThreadId)) {
      session.resolvePendingClosed();
      return;
    }
    if (!session.threadId || (event.threadId && event.threadId !== session.threadId)) return;

    if (event.kind === 'started') {
      session.realtimeSessionId = event.realtimeSessionId || session.realtimeSessionId;
      session.remoteStarted = true;
      renderDock();
      return;
    }
    if (event.kind === 'sdp') {
      if (session.resolveSdp && event.sdp) {
        const resolve = session.resolveSdp;
        session.resolveSdp = null;
        session.rejectSdp = null;
        if (session.sdpTimerId) {
          window.clearTimeout(session.sdpTimerId);
          session.sdpTimerId = 0;
        }
        resolve(event.sdp);
      }
      return;
    }
    if (event.kind === 'transcriptDelta' || event.kind === 'transcriptDone' || event.kind === 'itemStarted' || event.kind === 'itemTranscriptDelta' || event.kind === 'itemCompleted') {
      session.sawServerTranscript = true;
      if (event.role === 'user') {
        session.phase = event.kind === 'transcriptDelta' ? 'listening' : 'thinking';
      } else if (event.role === 'assistant') {
        session.phase = (event.kind === 'transcriptDelta' || event.kind === 'itemTranscriptDelta') ? 'speaking' : 'idle';
      }
      session.captions = reduceCaptionEntries(session.captions, event);
      session.fullTranscript = reduceCaptionEntries(session.fullTranscript, event, 200);
      renderDock();
      return;
    }
    if (event.kind === 'codexDelegated') {
      session.delegatedNotice = t('delegatedHint');
      session.phase = 'thinking';
      renderDock();
      window.setTimeout(() => {
        if (session.delegatedNotice === t('delegatedHint')) {
          session.delegatedNotice = '';
          renderDock();
        }
      }, 4500);
      return;
    }
    if (event.kind === 'error') {
      const msg = event.message || t('errorTitle');
      if (session.rejectSdp) {
        const reject = session.rejectSdp;
        session.resolveSdp = null;
        session.rejectSdp = null;
        reject(new Error(msg));
        return;
      }
      enterError(msg);
      return;
    }
    if (event.kind === 'closed') {
      if (session.rejectSdp) {
        const reject = session.rejectSdp;
        session.resolveSdp = null;
        session.rejectSdp = null;
        reject(new Error(event.reason || t('callEnded')));
        return;
      }
      if (isCallActive()) {
        const reason = event.reason;
        const closedThread = session.threadId;
        void stopVoiceCall({ notifyServer: false, refreshThread: true, announce: false });
        if (reason && !/^(client|user|normal|stopped)$/i.test(reason)) {
          getBridge()?.toast?.(t('callClosedReason', { reason }), 'warning');
        } else if (closedThread) {
          getBridge()?.toast?.(t('callEnded'));
        }
      }
    }
  }

  async function startVoiceCall() {
    const bridge = getBridge();
    if (!bridge || !isRealtimeApiAvailable() || !selectedModelSupportsVoice() || isCallActive()) return;
    if (bridge.canWebWrite && !bridge.canWebWrite()) {
      enterError(t('errorReadOnly'));
      return;
    }
    if (typeof window.RTCPeerConnection !== 'function') {
      enterError(t('errorNoWebRtc'));
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      enterError(t('errorNoHttps'));
      return;
    }

    // Prime AudioContext synchronously inside user click gesture for mobile browsers.
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    let primedCtx = null;
    if (AudioCtx) {
      try {
        primedCtx = new AudioCtx();
        if (primedCtx.state === 'suspended') void primedCtx.resume().catch(() => {});
      } catch {
        primedCtx = null;
      }
    }

    callSeq += 1;
    const seq = callSeq;
    teardownMediaResources();
    session.seq = seq;
    session.status = 'connecting';
    session.phase = 'idle';
    session.muted = false;
    session.errorMessage = '';
    session.delegatedNotice = '';
    session.callStartedAtMs = Date.now();
    session.captions = [];
    session.fullTranscript = [];
    session.sawServerTranscript = false;
    session.remoteStarted = false;
    session.audioCtx = primedCtx;
    syncButtonState();

    try {
      await ensureVoicesLoaded();
      if (session.seq !== seq) return;

      const thread = await bridge.ensureVoiceThread();
      const threadId = String(thread?.id || '');
      if (!threadId) throw new Error(t('errorThreadCreate'));
      if (session.seq !== seq) return;
      session.threadId = threadId;

      await bridge.ensureThreadLoaded(threadId);
      if (session.seq !== seq) return;

      let localStream;
      try {
        localStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
          video: false,
        });
      } catch (mediaError) {
        throw new Error(describeMediaError(mediaError));
      }
      if (session.seq !== seq) {
        for (const track of localStream.getTracks()) track.stop();
        return;
      }
      session.localStream = localStream;
      attachAnalyser(localStream, 'local');

      session.status = 'negotiating';
      renderDock();

      const pc = new window.RTCPeerConnection({ iceServers: DEFAULT_STUN_SERVERS });
      session.pc = pc;

      for (const track of localStream.getAudioTracks()) {
        pc.addTrack(track, localStream);
      }

      pc.ontrack = (event) => {
        if (session.seq !== seq) return;
        const remoteStream = event.streams?.[0] || new MediaStream([event.track]);
        session.remoteStream = remoteStream;
        if (audioEl) {
          audioEl.srcObject = remoteStream;
          audioEl.muted = false;
          void audioEl.play?.().catch(() => {});
        }
        attachAnalyser(remoteStream, 'remote');
      };

      const syncPeerState = () => {
        if (session.seq !== seq || !session.pc) return;
        const conn = pc.connectionState;
        const ice = pc.iceConnectionState;
        if (conn === 'connected' || ice === 'connected' || ice === 'completed') {
          if (session.status !== 'connected') {
            session.status = 'connected';
            startCallTimer();
            startMeterLoop();
            syncButtonState();
          }
        } else if (conn === 'disconnected' || ice === 'disconnected') {
          if (session.status === 'connected') {
            session.status = 'reconnecting';
            renderDock();
          }
        } else if (conn === 'failed' || ice === 'failed') {
          enterError(t('errorWebRtcFailed'));
        }
      };
      pc.onconnectionstatechange = syncPeerState;
      pc.oniceconnectionstatechange = syncPeerState;

      const dc = pc.createDataChannel('oai-events');
      session.dc = dc;
      dc.onmessage = (event) => {
        if (session.seq !== seq) return;
        handleDataChannelMessage(event.data);
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGathering(pc, ICE_GATHER_TIMEOUT_MS);
      if (session.seq !== seq) return;

      const offerSdp = String(pc.localDescription?.sdp || offer?.sdp || '');
      if (!offerSdp) throw new Error(t('errorWebRtcFailed'));

      // Register SDP waiter BEFORE RPC so immediate SSE `thread/realtime/sdp` is never lost.
      const sdpPromise = new Promise((resolve, reject) => {
        session.resolveSdp = resolve;
        session.rejectSdp = reject;
        session.sdpTimerId = window.setTimeout(() => {
          session.sdpTimerId = 0;
          if (session.rejectSdp) {
            const fail = session.rejectSdp;
            session.resolveSdp = null;
            session.rejectSdp = null;
            fail(new Error(t('errorSdpTimeout')));
          }
        }, SDP_ANSWER_TIMEOUT_MS);
      });

      await bridge.rpc('thread/realtime/start', {
        threadId,
        outputModality: 'audio',
        version: voiceCatalog.version || DEFAULT_REALTIME_VERSION,
        voice: selectedVoice,
        backendReasoningStatus: true,
        voiceSessionId: makeVoiceSessionId(),
        transport: { type: 'webrtc', sdp: offerSdp },
      });
      if (session.seq !== seq) {
        void sendRealtimeStop(threadId).catch(() => {});
        return;
      }
      session.remoteStarted = true;

      const answerSdp = await sdpPromise;
      if (session.seq !== seq || !session.pc) return;

      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
      if (session.seq !== seq) return;
      syncPeerState();
    } catch (error) {
      if (session.seq !== seq) return;
      enterError(error?.message || t('errorTitle'));
    }
  }

  button.addEventListener('click', () => {
    if (isCallActive()) {
      void stopVoiceCall({ notifyServer: true, refreshThread: true, announce: true });
    } else {
      void startVoiceCall();
    }
  });

  window.addEventListener('cweb:realtime-event', (event) => {
    handleRealtimeNotification(event?.detail);
  });
  window.addEventListener('cweb:app-ready', () => {
    syncButtonState();
    const tid = activeThreadIdFromState();
    if (tid) void loadAndRenderVoiceTranscripts(tid);
  });
  window.addEventListener('cweb:models-rendered', syncButtonState);
  window.addEventListener('cweb:thread-changed', (event) => {
    syncButtonState();
    const tid = String(event?.detail?.threadId ?? activeThreadIdFromState() ?? '');
    if (tid) {
      void loadAndRenderVoiceTranscripts(tid);
    } else {
      removeVoiceSessionCards(document.getElementById('timeline'));
    }
  });
  window.addEventListener('cweb:timeline-updated', (event) => {
    const tid = String(event?.detail?.threadId || activeThreadIdFromState() || '');
    if (tid) syncVoiceTranscriptCards(tid);
  });
  document.getElementById('modelSelect')?.addEventListener('change', syncButtonState);

  const langObserver = new MutationObserver(() => {
    syncButtonState();
    const tid = activeThreadIdFromState();
    if (tid) syncVoiceTranscriptCards(tid);
  });
  langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });

  window.addEventListener('pagehide', () => {
    if (!isCallActive() || !session.threadId) return;
    const threadId = session.threadId;
    const bridge = getBridge();
    teardownMediaResources();
    if (bridge?.apiUrl) {
      try {
        void fetch(bridge.apiUrl('/api/rpc'), {
          method: 'POST',
          keepalive: true,
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: 'thread/realtime/stop', params: { threadId } }),
        });
      } catch { /* best-effort */ }
    }
  });

  window.__cwebRealtimeVoice = {
    getState: () => ({
      status: session.status,
      phase: session.phase,
      threadId: session.threadId,
      realtimeSessionId: session.realtimeSessionId,
      voice: selectedVoice,
      muted: session.muted,
      elapsedSec: session.elapsedSec,
      captions: session.captions.map((item) => ({ ...item })),
    }),
    start: () => startVoiceCall(),
    stop: () => stopVoiceCall({ notifyServer: true, refreshThread: false, announce: false }),
    refreshTranscripts: (threadId) => loadAndRenderVoiceTranscripts(threadId || activeThreadIdFromState(), { force: true }),
  };

  syncButtonState();
  const initialTid = activeThreadIdFromState();
  if (initialTid) void loadAndRenderVoiceTranscripts(initialTid);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountRealtimeVoice, { once: true });
  } else {
    mountRealtimeVoice();
  }
}
