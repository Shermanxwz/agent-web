import { isActiveOfficialStatus, statusKey } from './live-activity.js';

/** Presentation only: a stopped/unknown turn is not evidence that the work succeeded. */
export function turnStatusForDisplay(turn, active = false) {
  const status = statusKey(turn?.status);
  if (active) return 'inprogress';
  if (turn?.error || ['failed', 'error'].includes(status)) return 'failed';
  if (isActiveOfficialStatus(status)) return 'inprogress';
  if (['completed', 'complete', 'done', 'success', 'succeeded'].includes(status)) return 'completed';
  if (status === 'interrupted') return 'interrupted';
  if (status === 'aborted') return 'aborted';
  if (['cancelled', 'canceled', 'stopped'].includes(status)) return 'stopped';
  return 'unknown';
}
