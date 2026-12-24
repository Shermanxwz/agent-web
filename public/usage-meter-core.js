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
 * The meter's rows: one per window of the snapshot. An expired window retains the last observed value until refreshed.
 * Windows without a usedPercent are left out; an empty snapshot gives no rows, and the meter is
 * hidden.
 * @param {{windows?: Array<{key: string, usedPercent: number, windowDurationMins: number|null, resetsAt: number|null}>}|null} snapshot
 * @param {{now?: number, lang?: 'zh'|'en'}} [options]
 * A window may carry a model-family `group`/`groupLabel` (Antigravity reports Gemini and Claude separately); both
 * are passed through so the meter can sub-head each family.
 * @returns {Array<{key: string, label: string, used: number, left: number|null, resetsAt: number|null, tone: string, group?: string, groupLabel?: string, groupDescription?: string}>}
 */
export function usageMeterRows(snapshot, { now = Date.now(), lang = 'zh' } = {}) {
  if (!snapshot || !Array.isArray(snapshot.windows)) return [];
  return snapshot.windows
    .filter((window) => window && ((typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent)) || window.disabled === true))
    .map((window) => {
      const reset = typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) ? window.resetsAt : null;
      const disabled = window.disabled === true;
      const rawUsed = typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent) ? window.usedPercent : 100;
      const used = Math.round(Math.min(100, Math.max(0, rawUsed)));
      const row = {
        key: window.key,
        label: typeof window.customLabel === 'string' && window.customLabel ? window.customLabel : usageWindowLabel(window.windowDurationMins, lang),
        used,
        left: 100 - used,
        resetsAt: reset,
        tone: disabled ? 'disabled' : usageToneOf(used),
      };
      if (disabled) {
        row.disabled = true;
        if (!Number.isFinite(window.usedPercent)) row.left = null;
      }
      if (typeof window.disabledReason === 'string' && window.disabledReason) row.disabledReason = window.disabledReason;
      if (typeof window.group === 'string' && window.group) row.group = window.group;
      if (typeof window.groupLabel === 'string' && window.groupLabel) row.groupLabel = window.groupLabel;
      if (typeof window.groupDescription === 'string' && window.groupDescription) row.groupDescription = window.groupDescription;
      if (typeof window.customValueText === 'string' && window.customValueText) row.customValueText = window.customValueText;
      if (typeof window.customTitle === 'string' && window.customTitle) row.customTitle = window.customTitle;
      if (typeof window.customMobileVal === 'string' && window.customMobileVal) row.customMobileVal = window.customMobileVal;
      return row;
    });
}

/** The text on the right of a row: "剩余 25%" or "25% left" (or "已暂停" / "Paused" when disabled). */
export function usageValueText(row, lang = 'zh') {
  if (typeof row?.customValueText === 'string' && row.customValueText) return row.customValueText;
  if (row?.disabled) return lang === 'zh' ? '已暂停' : 'Paused';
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
  if (typeof row?.customTitle === 'string' && row.customTitle) return row.customTitle;
  const zh = lang === 'zh';
  const name = rowName(row);
  const parts = row?.disabled
    ? [name + (zh ? ' · 已暂停' : ' · Paused')
        + (row.disabledReason ? ' (' + row.disabledReason + ')' : '')
        + (row.left == null ? '' : (zh ? ' · 原余量 ' : ' · Previously ') + row.left + '%')]
    : [zh
        ? `${name}：已用 ${row.used}%，剩余 ${row.left}%`
        : `${name}: ${row.used}% used, ${row.left}% left`];
  if (row.groupDescription) parts.push(zh ? `共享额度：${row.groupDescription}` : `Shared by ${row.groupDescription}`);
  if (row.resetsAt !== null && row.resetsAt > now) {
    parts.push(zh ? `${clockText(row.resetsAt, lang)} 重置` : `Resets ${clockText(row.resetsAt, lang)}`);
  }
  if (snapshot?.stale === true || (row.resetsAt !== null && row.resetsAt <= now)) {
    parts.push(zh ? '额度待更新' : 'Quota needs refresh');
    if (typeof snapshot?.at === 'number') parts.push(zh ? `上次更新 ${clockText(snapshot.at, lang)}` : `Last updated ${clockText(snapshot.at, lang)}`);
  }
  return parts.join(zh ? '；' : '. ');
}

/** A row's name including its model family, if any: "Claude 5 小时". */
function rowName(row) {
  return row.groupLabel ? `${row.groupLabel} ${row.label}` : row.label;
}

/** The accessible name of the meter: every row in one sentence. */
export function usageMeterSummary(rows, lang = 'zh') {
  if (lang === 'zh') {
    return `用量：${rows.map((row) => (row?.disabled ? `${rowName(row)}已暂停` : `${rowName(row)}剩余 ${row.left}%`)).join('，')}`;
  }
  return `Usage: ${rows.map((row) => (row?.disabled ? `${rowName(row)} paused` : `${rowName(row)} ${row.left}% left`)).join(', ')}`;
}
