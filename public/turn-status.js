import { isActiveOfficialStatus, statusKey } from './live-activity.js';

/** Presentation only: a stopped/unknown turn is not evidence that the work succeeded. */
export function turnStatusForDisplay(turn, active = false) {
  const status = statusKey(turn?.status);
  if (turn?.error || ['failed', 'error'].includes(status)) return 'failed';
  if (['completed', 'complete', 'done', 'success', 'succeeded'].includes(status)) return 'completed';
  if (status === 'interrupted') return 'interrupted';
  if (status === 'aborted') return 'aborted';
  if (['cancelled', 'canceled', 'stopped'].includes(status)) return 'stopped';
  // Inferred thread activity cannot reopen a known terminal turn. A real
  // turn/started notification updates the turn record before it is rendered.
  if (active || isActiveOfficialStatus(status)) return 'inprogress';
  return 'unknown';
}
