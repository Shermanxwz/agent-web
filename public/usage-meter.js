import { usageMeterRows, usageMeterSummary, usageMeterTitle, usageValueText } from './usage-meter-core.js';
import { watchUsageRefresh } from './usage-refresh.js';

// The sidebar's rate-limit meter: one button with a row per window of the main Codex bucket. It is fed by GET /api/usage
// at load and by the rateLimitsChanged events app.js relays. A click opens the "使用情况和计费" dialog and asks the
// server for a refresh.
const slot = document.getElementById('sidebarUsage');
let snapshot = null;
let ready = false, events = 0;

function language() {
  const stored = localStorage.getItem('cweb_lang') || (navigator.language.startsWith('zh') ? 'zh' : 'en');
  return stored === 'zh' ? 'zh' : 'en';
}

function span(className, text = '') {
  const node = document.createElement('span');
  node.className = className;
  node.textContent = text;
  return node;
}

function lineOf(row, title, lang) {
  const line = span('usage-line');
  line.title = title;
  const fill = span(`usage-fill${row.tone === 'normal' ? '' : ` is-${row.tone}`}`);
  fill.style.width = `${row.left}%`;
  const bar = span('usage-bar');
  bar.append(fill);
  line.append(span('usage-label', row.label), bar, span('usage-value', usageValueText(row, lang)));
  return line;
}

function render() {
  if (!slot) return;
  const lang = language();
  const now = Date.now();
  const rows = usageMeterRows(snapshot, { now, lang });
  slot.replaceChildren();
  slot.classList.toggle('hidden', rows.length === 0);
  if (rows.length === 0) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `usage-meter${snapshot.stale ? ' is-stale' : ''}`;
  button.setAttribute('aria-label', usageMeterSummary(rows, lang));
  for (const row of rows) button.append(lineOf(row, usageMeterTitle(row, snapshot, { now, lang }), lang));
  button.addEventListener('click', () => void openUsage());
  slot.append(button);
}

function apply(usage) {
  if (!usage || typeof usage !== 'object' || !Array.isArray(usage.windows)) return;
  snapshot = usage;
  render();
}

async function load(refresh = false) {
  const before = events;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(refresh ? '/api/usage?refresh=1' : '/api/usage', { cache: 'no-store', signal: controller.signal });
    if (response.ok) {
      const value = await response.json();
      if (before === events) apply(value.usage);
    }
  } catch {
    // The meter keeps the figures it has.
  } finally { clearTimeout(timeout); }
}

async function openUsage() {
  window.dispatchEvent(new Event('cweb:open-usage'));
  await refreshLoop.refresh();
}

const refreshLoop = watchUsageRefresh(() => load(true), { enabled: () => ready });
window.addEventListener('cweb:rate-limits', (event) => { events++; apply(event.detail); });
window.addEventListener('cweb:app-ready', () => { ready = true; void refreshLoop.refresh(); });
window.addEventListener('pagehide', event => { if (!event.persisted) refreshLoop.dispose(); });
document.getElementById('langToggle')?.addEventListener('click', () => setTimeout(render));
// Reset times pass while the page stays open; a window that has reset reads 0 used.
setInterval(render, 60_000);
