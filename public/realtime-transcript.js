/**
 * Pure parsers, session grouping, chronological placement, and formatting
 * helpers for Codex Realtime voice transcripts (`thread/realtime/list`) and
 * voice-to-backend delegation payloads (`<realtime_delegation>`).
 */

const DELEGATION_ENVELOPE_RE = /^\s*<realtime_delegation>([\s\S]*?)<\/realtime_delegation>\s*$/;
const INPUT_TAG_RE = /<input>([\s\S]*?)<\/input>/i;
const TRANSCRIPT_TAG_RE = /<transcript_delta>([\s\S]*?)<\/transcript_delta>/i;
const SPEAKER_LINE_RE = /^\s*(user|human|assistant|codex|model|system)\s*[:：]\s*(.*)$/i;

export function normalizeSpeakerRole(role) {
  const value = String(role || '').trim().toLowerCase();
  if (value === 'user' || value === 'human') return 'user';
  if (value === 'assistant' || value === 'codex' || value === 'model') return 'assistant';
  return 'other';
}

export function parseTranscriptDelta(raw) {
  const source = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!source) return [];

  const entries = [];
  for (const rawLine of source.split('\n')) {
    const speakerMatch = SPEAKER_LINE_RE.exec(rawLine);
    if (speakerMatch) {
      const rawRole = speakerMatch[1];
      const role = normalizeSpeakerRole(rawRole);
      const text = speakerMatch[2].trim();
      entries.push({ role, label: rawRole, text });
      continue;
    }
    const line = rawLine.trim();
    if (!line) continue;
    const prev = entries.at(-1);
    if (prev) {
      prev.text = prev.text ? `${prev.text}\n${line}` : line;
    } else {
      entries.push({ role: 'other', label: '', text: line });
    }
  }

  return entries
    .map((entry) => ({
      role: entry.role,
      label: entry.label,
      text: String(entry.text || '').trim(),
    }))
    .filter((entry) => entry.text.length > 0);
}

export function parseRealtimeDelegation(rawText) {
  const text = String(rawText || '');
  const envelope = DELEGATION_ENVELOPE_RE.exec(text);
  if (!envelope) return null;

  const inner = envelope[1] || '';
  const inputMatch = INPUT_TAG_RE.exec(inner);
  const transcriptMatch = TRANSCRIPT_TAG_RE.exec(inner);

  const rawInput = inputMatch ? inputMatch[1].trim() : '';
  const transcriptRaw = transcriptMatch ? transcriptMatch[1].trim() : '';
  const entries = parseTranscriptDelta(transcriptRaw);

  let input = rawInput;
  if (!input && entries.length) {
    const lastUser = [...entries].reverse().find((entry) => entry.role === 'user');
    input = (lastUser || entries.at(-1))?.text || '';
  }
  if (!input && !entries.length && !transcriptRaw) return null;

  return {
    input,
    transcriptRaw,
    entries,
  };
}

function toFiniteMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Treat 10-digit Unix seconds as seconds; 12+ digits as milliseconds.
  return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
}

function normalizeComparableText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function buildPreview(entries, maxLength = 72) {
  if (!Array.isArray(entries) || !entries.length) return '';
  const preferred = entries.find((entry) => entry.role === 'user' && entry.text) || entries[0];
  const compact = normalizeComparableText(preferred?.text || '');
  if (!compact) return '';
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength - 1).trimEnd()}…`;
}

function extractVoiceTranscript(item) {
  if (!item || typeof item !== 'object') return null;
  const type = String(item.type || '');
  if (type === 'frame' && item.channels?.voice_transcript) {
    const vt = item.channels.voice_transcript;
    const text = String(vt.text || '').trim();
    if (!text) return null;
    return {
      id: String(item.id || ''),
      role: normalizeSpeakerRole(vt.role),
      text,
      observedAtMs: toFiniteMs(item.observedAtMs ?? item.observed_at_ms),
    };
  }
  if (type === 'transcriptSegment' || type === 'transcript_segment') {
    const text = String(item.text || '').trim();
    if (!text) return null;
    return {
      id: String(item.id || ''),
      role: normalizeSpeakerRole(item.role),
      text,
      observedAtMs: toFiniteMs(item.observedAtMs ?? item.observed_at_ms),
    };
  }
  return null;
}

export function groupRealtimeSessions(rawEntries, { source = 'official' } = {}) {
  const list = Array.isArray(rawEntries) ? rawEntries : [];
  const sessionsById = new Map();

  for (let index = 0; index < list.length; index += 1) {
    const row = list[index];
    if (!row || typeof row !== 'object') continue;
    const item = row.item && typeof row.item === 'object' ? row.item : row;
    const position = Number.isFinite(Number(row.position)) ? Number(row.position) : index;
    const sessionId = String(item.realtimeSessionId || item.realtime_session_id || 'realtime-session');
    const observedAtMs = toFiniteMs(item.observedAtMs ?? item.observed_at_ms);

    let bucket = sessionsById.get(sessionId);
    if (!bucket) {
      bucket = {
        sessionId,
        firstPosition: position,
        startedAtMs: null,
        endedAtMs: null,
        outcome: 'ended',
        source,
        delegatedTurnIds: [],
        seenIds: new Set(),
        entries: [],
      };
      sessionsById.set(sessionId, bucket);
    }
    if (position < bucket.firstPosition) bucket.firstPosition = position;

    const type = String(item.type || '');
    if (type === 'realtimeSessionStarted' || type === 'realtime_session_started') {
      if (observedAtMs !== null && (bucket.startedAtMs === null || observedAtMs < bucket.startedAtMs)) {
        bucket.startedAtMs = observedAtMs;
      }
      bucket.outcome = 'active';
      continue;
    }
    if (type === 'realtimeSessionClosed' || type === 'realtime_session_closed') {
      if (observedAtMs !== null && (bucket.endedAtMs === null || observedAtMs > bucket.endedAtMs)) {
        bucket.endedAtMs = observedAtMs;
      }
      bucket.outcome = String(item.outcome || 'ended');
      continue;
    }
    if (type === 'turnInputAccepted' || type === 'turn_input_accepted') {
      const turnId = String(item.turn_id || item.turnId || '').trim();
      if (turnId && !bucket.delegatedTurnIds.includes(turnId)) {
        bucket.delegatedTurnIds.push(turnId);
      }
      continue;
    }

    const transcript = extractVoiceTranscript(item);
    if (!transcript) continue;
    if (transcript.id && bucket.seenIds.has(transcript.id)) continue;

    const prev = bucket.entries.at(-1);
    if (
      prev
      && prev.role === transcript.role
      && normalizeComparableText(prev.text) === normalizeComparableText(transcript.text)
      && (
        prev.observedAtMs === null
        || transcript.observedAtMs === null
        || Math.abs(transcript.observedAtMs - prev.observedAtMs) <= 3000
      )
    ) {
      if (transcript.id) bucket.seenIds.add(transcript.id);
      continue;
    }

    if (transcript.id) bucket.seenIds.add(transcript.id);
    bucket.entries.push({
      id: transcript.id || `${sessionId}:${bucket.entries.length}`,
      role: transcript.role,
      text: transcript.text,
      observedAtMs: transcript.observedAtMs,
      position,
    });
  }

  const sessions = [];
  for (const bucket of sessionsById.values()) {
    if (!bucket.entries.length) continue;
    const firstEntryMs = bucket.entries.find((e) => e.observedAtMs !== null)?.observedAtMs ?? null;
    const lastEntryMs = [...bucket.entries].reverse().find((e) => e.observedAtMs !== null)?.observedAtMs ?? null;
    const startedAtMs = bucket.startedAtMs ?? firstEntryMs;
    const endedAtMs = bucket.endedAtMs ?? lastEntryMs ?? startedAtMs;
    const durationSec = (startedAtMs !== null && endedAtMs !== null && endedAtMs > startedAtMs)
      ? Math.max(1, Math.round((endedAtMs - startedAtMs) / 1000))
      : 0;

    sessions.push({
      sessionId: bucket.sessionId,
      firstPosition: bucket.firstPosition,
      startedAtMs,
      endedAtMs,
      sortTimestampMs: startedAtMs ?? endedAtMs ?? 0,
      durationSec,
      outcome: bucket.outcome,
      source: bucket.source,
      delegatedTurnIds: bucket.delegatedTurnIds,
      entries: bucket.entries,
      preview: buildPreview(bucket.entries),
    });
  }

  sessions.sort((a, b) => {
    if (a.sortTimestampMs !== b.sortTimestampMs) return a.sortTimestampMs - b.sortTimestampMs;
    return a.firstPosition - b.firstPosition;
  });
  return sessions;
}

export function buildLocalVoiceSession({ sessionId, startedAtMs, endedAtMs, captions }) {
  const entries = (Array.isArray(captions) ? captions : [])
    .map((entry, idx) => ({
      id: String(entry?.id || `local-${idx}`),
      role: normalizeSpeakerRole(entry?.role),
      text: String(entry?.text || '').trim(),
      observedAtMs: toFiniteMs(entry?.observedAtMs) ?? toFiniteMs(endedAtMs) ?? toFiniteMs(startedAtMs),
      position: idx,
    }))
    .filter((entry) => entry.text.length > 0);
  if (!entries.length) return null;

  const startMs = toFiniteMs(startedAtMs) ?? entries[0].observedAtMs ?? Date.now();
  const endMs = toFiniteMs(endedAtMs) ?? Date.now();
  const durationSec = endMs > startMs ? Math.max(1, Math.round((endMs - startMs) / 1000)) : 0;

  return {
    sessionId: String(sessionId || `local-${startMs}`),
    firstPosition: 0,
    startedAtMs: startMs,
    endedAtMs: endMs,
    sortTimestampMs: startMs,
    durationSec,
    outcome: 'ended',
    source: 'local',
    delegatedTurnIds: [],
    entries,
    preview: buildPreview(entries),
  };
}

export function computeVoiceSessionPlacements(sessions, renderedTurns, { hasOlderTurns = false } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const turns = (Array.isArray(renderedTurns) ? renderedTurns : [])
    .map((t) => ({
      turnId: String(t?.turnId || t?.id || ''),
      startedAtMs: toFiniteMs(t?.startedAtMs),
    }))
    .filter((t) => t.turnId);

  const firstTurnWithTime = turns.find((t) => t.startedAtMs !== null);
  const cutoffMs = (hasOlderTurns && firstTurnWithTime) ? (firstTurnWithTime.startedAtMs - 60_000) : null;

  const placements = [];
  for (const session of list) {
    if (!session || !Array.isArray(session.entries) || !session.entries.length) continue;
    const ts = toFiniteMs(session.sortTimestampMs);
    if (cutoffMs !== null && ts !== null && ts < cutoffMs) continue;

    let beforeTurnId = null;
    if (ts !== null) {
      const nextTurn = turns.find((turn) => turn.startedAtMs !== null && turn.startedAtMs > ts);
      if (nextTurn) beforeTurnId = nextTurn.turnId;
    }
    placements.push({ session, beforeTurnId });
  }
  return placements;
}

export function formatVoiceSessionDuration(totalSeconds) {
  const safe = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (!safe) return '';
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function formatVoiceSessionClock(ms, { nowMs = Date.now() } = {}) {
  const valid = toFiniteMs(ms);
  if (valid === null) return '';
  const date = new Date(valid);
  const now = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return hhmm;
  const md = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
  if (date.getFullYear() === now.getFullYear()) return `${md} ${hhmm}`;
  return `${date.getFullYear()}/${md} ${hhmm}`;
}

export function formatVoiceTranscriptCopyText(entries, { lang = 'zh' } = {}) {
  const isEn = String(lang || '').toLowerCase().startsWith('en');
  const userLabel = isEn ? 'You' : '你';
  const assistantLabel = 'Codex';
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => {
      const text = String(entry?.text || '').trim();
      if (!text) return '';
      const prefix = entry.role === 'user'
        ? userLabel
        : (entry.role === 'assistant' ? assistantLabel : (entry.label || (isEn ? 'Note' : '记录')));
      return `${prefix}: ${text}`;
    })
    .filter(Boolean)
    .join('\n');
}
