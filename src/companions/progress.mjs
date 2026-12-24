import { createHash } from 'node:crypto';

export const statusSignal = run => [
  run.state || run.status, run.status_text || run.phase || run.step_detail,
  run.steps?.at(-1)?.text, run.approval_action,
].join('\n');

// Count observations, not polls, elapsed time, or a duplicate heartbeat.
// Keep only timestamps and a short change detector, never another copy of
// the message body, step, or approval data.
export function observeProgress(msg, kind, at, signal = '', run = null) {
  if (!msg || !Number.isFinite(Date.parse(at))) return null;
  const prev = msg.progress || {};
  const stamp = createHash('sha256').update(kind + '\n' + signal).digest('hex').slice(0, 16);
  if (stamp === prev.stamp) {
    if (run) run.progress = prev;
    return prev;
  }
  const start = prev.started_at || msg.created_at || at;
  const gap = Date.parse(at) - Date.parse(prev.last_progress_at || start);
  const p = {
    ...prev, started_at: start, phase: kind, stamp, last_progress_at: at,
    max_silence_ms: Math.max(prev.max_silence_ms || 0, gap || 0),
  };
  if (kind === 'pickup') p.picked_up_at ||= at;
  if (['progress', 'waiting', 'draft', 'final'].includes(kind)) p.first_progress_at ||= at;
  if (kind === 'draft' || kind === 'final') {
    if (signal.trim()) p.first_body_at ||= at;
    if (kind === 'draft') p.draft_updates = (p.draft_updates || 0) + 1;
  }
  if (['final', 'failed', 'interrupted', 'expired', 'timed_out'].includes(kind)) p.finished_at = at;
  msg.progress = p;
  if (run) run.progress = p;
  return p;
}
