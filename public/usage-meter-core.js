/**
 * The pure part of the sidebar's rate-limit meter: its rows, labels, tones and text, from a snapshot of GET /api/usage
 * (`{windows, at, stale}`). The browser module draws these; the tests check them.
 */

export const USAGE_WARNING_PERCENT = 70;
export const USAGE_DANGER_PERCENT = 90;

/**
 * @param {number} usedPercent
 * @returns {'normal'|'warning'|'danger'}
 */
export function usageToneOf(usedPercent) {
  if (usedPercent >= USAGE_DANGER_PERCENT) return 'danger';
  if (usedPercent >= USAGE_WARNING_PERCENT) return 'warning';
  return 'normal';
}

/**
 * The label of a window from its length in minutes: 10080 is the weekly window, any other length is written as its
 * hours, days or minutes (300 is "5 小时" / "5 h").
 * @param {number|null} minutes
 * @param {'zh'|'en'} lang
 * @returns {string}
 */
export function usageWindowLabel(minutes, lang = 'zh') {
  const zh = lang === 'zh';
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return zh ? '额度' : 'Limit';
  if (minutes === 10080) return zh ? '每周' : 'Weekly';
  if (minutes % 1440 === 0) return zh ? `${minutes / 1440} 天` : `${minutes / 1440} d`;
  if (minutes % 60 === 0) return zh ? `${minutes / 60} 小时` : `${minutes / 60} h`;
  return zh ? `${minutes} 分钟` : `${minutes} min`;
}

/**
 * The meter's rows: one per window of the snapshot. A window whose reset time has come has reset since the last read,
 * so it reads 0 used. Windows without a usedPercent are left out; an empty snapshot gives no rows, and the meter is
 * hidden.
 * @param {{windows?: Array<{key: string, usedPercent: number, windowDurationMins: number|null, resetsAt: number|null}>}|null} snapshot
 * @param {{now?: number, lang?: 'zh'|'en'}} [options]
 * @returns {Array<{key: string, label: string, used: number, left: number, resetsAt: number|null, tone: string}>}
 */
export function usageMeterRows(snapshot, { now = Date.now(), lang = 'zh' } = {}) {
  if (!snapshot || !Array.isArray(snapshot.windows)) return [];
  return snapshot.windows
    .filter((window) => window && typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent))
    .map((window) => {
      const reset = typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) ? window.resetsAt : null;
      const used = reset !== null && reset <= now ? 0 : Math.round(Math.min(100, Math.max(0, window.usedPercent)));
      return {
        key: window.key,
        label: usageWindowLabel(window.windowDurationMins, lang),
        used,
        left: 100 - used,
        resetsAt: reset,
        tone: usageToneOf(used),
      };
    });
}

/** The text on the right of a row: "剩余 25%" or "25% left". */
export function usageValueText(row, lang = 'zh') {
  return lang === 'zh' ? `剩余 ${row.left}%` : `${row.left}% left`;
}

function clockText(ms, lang) {
  return new Date(ms).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

/**
 * The tooltip of a row: its share used and left, when it resets (if the reset is still to come), and, for a stale
 * snapshot, when the figures were last updated.
 * @param {ReturnType<typeof usageMeterRows>[number]} row
 * @param {{stale?: boolean, at?: number|null}} snapshot
 * @param {{now?: number, lang?: 'zh'|'en'}} [options]
 * @returns {string}
 */
export function usageMeterTitle(row, snapshot, { now = Date.now(), lang = 'zh' } = {}) {
  const zh = lang === 'zh';
  const parts = [zh
    ? `${row.label}：已用 ${row.used}%，剩余 ${row.left}%`
    : `${row.label}: ${row.used}% used, ${row.left}% left`];
  if (row.resetsAt !== null && row.resetsAt > now) {
    parts.push(zh ? `${clockText(row.resetsAt, lang)} 重置` : `Resets ${clockText(row.resetsAt, lang)}`);
  }
  if (snapshot?.stale === true && typeof snapshot.at === 'number') {
    parts.push(zh ? `上次更新 ${clockText(snapshot.at, lang)}` : `Last updated ${clockText(snapshot.at, lang)}`);
  }
  return parts.join(zh ? '；' : '. ');
}

/** The accessible name of the meter: every row in one sentence. */
export function usageMeterSummary(rows, lang = 'zh') {
  if (lang === 'zh') return `用量：${rows.map((row) => `${row.label}剩余 ${row.left}%`).join('，')}`;
  return `Usage: ${rows.map((row) => `${row.label} ${row.left}% left`).join(', ')}`;
}
