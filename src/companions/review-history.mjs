import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const turnKey = (provider, run) => hash([provider, run.thread_id, run.turn_id]);
const isSentinelRun = run => (run?.thread_id === '__site__' || run?.thread_id === '__unassigned__')
  && run?.turn_id === '__unattended__';
const lifetime = 24 * 60 * 60 * 1000;
const outcomes = ['sending', 'closed', 'submitted', 'unknown', 'changed'];

// Reserve a native request before dispatch. If the server stops between
// the click and the acknowledgement, the next process must not try again.
// Neither the file nor the MCP response contains website text, URLs, tool
// arguments, login sessions, button handles or browser decision tickets.
export function createReviewHistory({ directory, now = Date.now, onChange = () => {} } = {}) {
  const file = directory && path.join(directory, 'companion-review-history.json');
  const attempts = new Map();
  const latest = new Map();
  const handledHints = new Map();
  let healthy = true;

  function publish(turn, state, at, provider, run, { countSubmission = true, deferOwner = false } = {}) {
    const previous = latest.get(turn);
    const displayState = deferOwner
      ? (state === 'changed' ? 'retrying' : state)
      : (state === 'submitted' ? 'still_open' : state);
    const summary = { state: displayState, updated_at: new Date(at).toISOString(),
      auto_submitted: (previous?.auto_submitted || 0) + Number(countSubmission && (state === 'closed' || state === 'submitted')),
      needs_owner: !deferOwner && ['manual', 'unknown', 'changed', 'submitted', 'still_open'].includes(state) };
    latest.delete(turn);
    latest.set(turn, summary);
    if (run?.approval_episode && state !== 'cleared') handledHints.set(turn, run.approval_episode);
    if (latest.size > 1024) {
      const oldest = latest.keys().next().value;
      latest.delete(oldest);
      handledHints.delete(oldest);
    }
    if (provider && run?.thread_id && !isSentinelRun(run)) {
      onChange(provider, run, { ...summary });
    }
  }

  function failed(err) {
    healthy = false;
    console.error('[companions] Automatic review paused, receipt storage unavailable:', err?.code || 'invalid data');
  }
  if (file) {
    try {
      const records = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(records) || records.length > 1024) throw new Error();
      for (const entry of records) {
        const { id, turn, at, state } = entry;
        if (![id, turn, ...(entry.request === undefined ? [] : [entry.request])].every(k => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k))
            || (entry.settled !== undefined && (entry.settled !== true || state !== 'submitted'))
            || !Number.isSafeInteger(at) || !outcomes.includes(state)) throw new Error();
        if (at <= now() - lifetime) continue;
        if (state === 'sending') entry.state = 'unknown';
        attempts.set(id, entry);
        publish(turn, entry.settled ? 'closed' : entry.state, at);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') failed(err);
    }
  }
  function save() {
    if (!healthy || !file) return healthy;
    const tmp = file + '.tmp-' + process.pid;
    try {
      fs.writeFileSync(tmp, JSON.stringify([...attempts.values()]) + '\n', { mode: 0o600, flush: true });
      fs.renameSync(tmp, file);
      return true;
    } catch (err) {
      failed(err);
      return false;
    }
  }
  function read(provider, run) {
    const record = latest.get(turnKey(provider, run));
    if (record && Date.parse(record.updated_at) > now() - lifetime) return { ...record };
    return null;
  }
  function observe(provider, run, state) {
    const previous = read(provider, run);
    if (previous?.state === state) return;
    if (state === 'cleared' && !['manual', 'still_open', 'changed', 'retrying'].includes(previous?.state)) return;
    publish(turnKey(provider, run), state, now(), provider, run, { countSubmission: false });
  }
  function settleSubmitted(provider, run, fingerprint) {
    const turn = turnKey(provider, run);
    const entry = attempts.get(hash([provider, fingerprint]));
    if (!entry || entry.turn !== turn || entry.state !== 'submitted') return;
    // Persist the display outcome separately. A settled submission must
    // still block a second click on an identical remounted request.
    entry.settled = true;
    entry.at = now();
    save();
    if (['submitted', 'still_open'].includes(read(provider, run)?.state)) {
      publish(turn, 'closed', entry.at, provider, run, { countSubmission: false });
    }
  }
  // Upgrade a submitted click to closed ONLY when the browser proved the
  // exact clicked DOM prompt left the visible page and stayed clear.
  function confirmClosed(provider, request, run = null, fingerprint = '') {
    if (!request) return;
    const reqId = hash([provider, request]);
    const at = now();
    const since = at - lifetime;
    const targetTurn = run ? turnKey(provider, run) : '';
    const targetId = fingerprint ? hash([provider, fingerprint]) : '';
    let changed = false;
    for (const entry of attempts.values()) {
      if (entry.request !== reqId || entry.at <= since || entry.state !== 'submitted') continue;
      if (targetId && entry.id !== targetId) continue;
      entry.state = 'closed';
      delete entry.settled;
      entry.at = at;
      changed = true;
      if (targetTurn && entry.turn === targetTurn) {
        if (['submitted', 'still_open'].includes(read(provider, run)?.state)) {
          publish(targetTurn, 'closed', at, provider, run, { countSubmission: false });
        }
      } else if (['submitted', 'still_open'].includes(latest.get(entry.turn)?.state)) {
        publish(entry.turn, 'closed', at);
      }
    }
    if (changed) save();
  }
  // A DOM remount or an idle/active watcher switch changes the local
  // reservation key. An unresolved click still belongs to the same request.
  function unresolved(provider, run, request) {
    const id = hash([provider, request]);
    const turn = turnKey(provider, run);
    const since = now() - lifetime;
    const sentinelTurns = new Set([
      turnKey(provider, { thread_id: '__site__', turn_id: '__unattended__' }),
      turnKey(provider, { thread_id: '__unassigned__', turn_id: '__unattended__' }),
    ]);
    const runIsSentinel = isSentinelRun(run);
    for (const entry of attempts.values()) {
      if (entry.request !== id || entry.at <= since) continue;
      if (entry.settled && entry.turn !== turn && !runIsSentinel && !sentinelTurns.has(entry.turn)) continue;
      if (['sending', 'unknown', 'submitted'].includes(entry.state)) return entry.state;
    }
    return '';
  }
  function reserve(provider, run, fingerprint, { retryChanged = false, request } = {}) {
    if (!healthy || !fingerprint) return null;
    const at = now();
    for (const [id, entry] of attempts) if (entry.at <= at - lifetime) attempts.delete(id);
    const id = hash([provider, fingerprint]);
    const turn = turnKey(provider, run);
    const existing = attempts.get(id);
    if (existing) {
      if (!retryChanged || existing.state !== 'changed') return null;
      attempts.delete(id);
    }
    if (attempts.size >= 1024) {
      for (const [oldId, oldEntry] of attempts) {
        if (oldEntry.state === 'closed' || oldEntry.state === 'changed') {
          attempts.delete(oldId);
          break;
        }
      }
      if (attempts.size >= 1024) return null;
    }
    const entry = { id, turn, at, state: 'sending' };
    if (request) entry.request = hash([provider, request]);
    attempts.set(id, entry);
    if (!save()) {
      attempts.delete(id);
      return null;
    }
    publish(turn, entry.state, at, provider, run);
    return (state, { defer = false } = {}) => {
      if (entry.state !== 'sending' || !outcomes.includes(state) || state === 'sending') return;
      entry.at = now();
      entry.state = state;
      save();
      publish(turn, state, entry.at, provider, run, { deferOwner: defer });
    };
  }
  function previousAttempt(provider, fingerprint, run) {
    const record = attempts.get(hash([provider, fingerprint]));
    if (run && record?.turn !== turnKey(provider, run)) return '';
    return record?.at > now() - lifetime ? record.state : '';
  }
  return { read, observe, settleSubmitted, confirmClosed, reserve, previousAttempt, unresolved, available: () => healthy,
    handledHint: (provider, run) => !!run?.approval_episode
      && handledHints.get(turnKey(provider, run)) === run.approval_episode };
}
