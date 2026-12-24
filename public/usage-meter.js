import { qwenColabMode, colabStageLabel, colabGpuShortLabel } from './colab-runtime.js';
import { usageMeterRows, usageMeterSummary, usageMeterTitle, usageValueText } from './usage-meter-core.js';
import { watchUsageRefresh } from './usage-refresh.js';

const slot = document.getElementById('sidebarUsage');
let snapshot = null;
let platformsSnapshot = null;
const COLAB_SESSION_CACHE_KEY = 'cweb_colab_status_v1';
const COLAB_SESSION_CACHE_MAX_AGE_MS = 120_000;
let colabData = null;
let colabFetchedAt = 0;
let colabPowerBusy = false;
let colabPowerError = '';
let colabInFlight = null;
let colabSeq = 0;

function hydrateCachedColabState() {
  try {
    const raw = JSON.parse(sessionStorage.getItem(COLAB_SESSION_CACHE_KEY) || 'null');
    if (raw && raw.data && typeof raw.data.state === 'string' && typeof raw.fetchedAt === 'number' && Math.abs(Date.now() - raw.fetchedAt) <= COLAB_SESSION_CACHE_MAX_AGE_MS) {
      colabData = { ...raw.data, ctxSize: null, mtp: null };
      colabFetchedAt = raw.fetchedAt;
    }
  } catch {}
}
hydrateCachedColabState();

function persistCachedColabState(data, fetchedAt) {
  try {
    if (data && typeof data.state === 'string') sessionStorage.setItem(COLAB_SESSION_CACHE_KEY, JSON.stringify({ data, fetchedAt }));
  } catch {}
}

function mergeColabObservation(inc, prev = colabData) {
  if (!inc || typeof inc !== 'object' || (typeof inc.state !== 'string' && typeof inc.balance !== 'number')) return prev;
  const base = prev && typeof prev === 'object' ? prev : {};
  const nextState = typeof inc.state === 'string' ? inc.state : (base.state || 'stopped');
  const merged = {
    ...base, ...inc, state: nextState,
    balance: typeof inc.balance === 'number' ? inc.balance : (typeof base.balance === 'number' ? base.balance : null),
    totalUnits: typeof inc.totalUnits === 'number' ? inc.totalUnits : (typeof base.totalUnits === 'number' ? base.totalUnits : 1000),
  };
  if (inc.state || (inc.mode && inc.mode !== base.mode)) {
    merged.ready = nextState === 'running' && inc.ready !== false;
    merged.ctxSize = merged.ready ? inc.ctxSize ?? null : null;
    merged.mtp = nextState === 'running' ? inc.mtp ?? null : null;
    merged.visionCpu = nextState === 'running' && inc.visionCpu === true;
  }
  if (nextState !== 'booting') {
    merged.bootStartedAt = null;
    merged.bootElapsedSeconds = null;
    merged.bootStage = null;
    merged.bootMessage = null;
    merged.queueRound = null;
    merged.queueMaxRounds = null;
  }
  if (nextState !== 'running') { merged.autoStopAt = null; merged.autoStopInSeconds = null; }
  return merged;
}

function computeColabLiveTimers(raw, fetchedAt) {
  if (!raw || typeof raw !== 'object') return { bootSec: 0, autoLeft: null };
  const delta = fetchedAt ? Math.max(0, (Date.now() - fetchedAt) / 1000) : 0;
  const srvNow = (typeof raw.serverNow === 'number' && Number.isFinite(raw.serverNow) ? raw.serverNow : (fetchedAt ? fetchedAt / 1000 : Date.now() / 1000)) + delta;
  const bootSec = raw.state === 'booting'
    ? ((typeof raw.bootStartedAt === 'number' && raw.bootStartedAt > 0) ? Math.max(0, Math.floor(srvNow - raw.bootStartedAt)) : Math.max(0, Math.floor(Number(raw.bootElapsedSeconds || 0) + delta)))
    : 0;
  const autoLeft = raw.state === 'running'
    ? ((typeof raw.autoStopAt === 'number' && raw.autoStopAt > 0) ? Math.max(0, Math.ceil(raw.autoStopAt - srvNow)) : (raw.autoStopInSeconds != null ? Math.max(0, Math.round(Number(raw.autoStopInSeconds) - delta)) : null))
    : null;
  return { bootSec, autoLeft };
}
let ready = false, events = 0;
let panelExpanded = false;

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

function lineOf(row, title, lang, stale = false) {
  const line = span(`usage-line${row.disabled ? ' is-disabled' : ''}`);
  line.title = title;
  const fill = span(`usage-fill${row.tone === 'normal' ? '' : ` is-${row.tone}`}`);
  fill.style.width = `${row.disabled ? 0 : row.left}%`;
  const bar = span('usage-bar');
  bar.append(fill);
  line.append(span('usage-label', row.label), bar, span('usage-value', `${usageValueText(row, lang)}${stale ? (lang === 'zh' ? ' · 待更新' : ' · Stale') : ''}`));
  return line;
}

function appendRows(parent, rows, snap, now, lang) {
  // A platform with several model families (Antigravity: Gemini, Claude) gets a small sub-heading per family.
  const families = new Set(rows.map((row) => row.group || ''));
  const subhead = families.size > 1;
  let current = null;
  for (const row of rows) {
    const family = row.group || '';
    if (subhead && family !== current) {
      current = family;
      const title = span('usage-subgroup-title', row.groupLabel || family);
      if (row.groupDescription) title.title = row.groupDescription;
      parent.append(title);
    }
    parent.append(lineOf(row, usageMeterTitle(row, snap, { now, lang }), lang, snap?.stale || (row.resetsAt !== null && row.resetsAt <= now)));
  }
}

function renderPlatformGroup(titleText, rows, snap, now, lang, showHeader, metaText = '') {
  if (!rows.length) return span('usage-line', `${titleText} · ${lang === 'zh' ? '额度暂不可用' : 'Quota unavailable'}`);
  if (!showHeader) {
    const frag = document.createDocumentFragment();
    appendRows(frag, rows, snap, now, lang);
    return frag;
  }
  const group = span('usage-platform-group');
  const head = span('usage-platform-head');
  head.append(span('usage-platform-title', titleText));
  if (metaText) head.append(span('usage-platform-meta', metaText));
  group.append(head);
  appendRows(group, rows, snap, now, lang);
  return group;
}

function worstTone(rows) {
  if (rows.some((r) => r.tone === 'danger')) return 'danger';
  if (rows.some((r) => r.tone === 'warning')) return 'warning';
  if (rows.length > 0 && rows.every((r) => r.disabled || r.tone === 'disabled')) return 'disabled';
  return 'normal';
}

function renderMobileCell(label, rows, customVal = '', { wide = false, stale = false } = {}) {
  const cell = span(`usage-mc-cell${wide ? ' is-wide' : ''}${stale ? ' is-stale' : ''}`);
  const head = span('usage-mc-head');
  const valText = customVal || rows.map((r) => r.customMobileVal || (r.disabled ? '—' : `${r.left}%`)).join('/');
  head.append(span('usage-mc-name', label), span('usage-mc-val', valText));
  const activeRows = rows.filter((r) => !r.disabled);
  const minLeft = activeRows.length ? Math.min(...activeRows.map((r) => r.left)) : 0;
  const tone = worstTone(rows);
  const fill = span(`usage-fill${tone === 'normal' ? '' : ` is-${tone}`}`);
  fill.style.width = `${minLeft}%`;
  const bar = span('usage-bar');
  bar.append(fill);
  cell.append(head, bar);
  return cell;
}

function monitorAvailable() {
  return window.__cwebAppBridge?.getState?.()?.meta?.plugins?.googleMonitor !== false;
}

function buildColabSnap(raw, lang) {
  if (!monitorAvailable()) return null;
  if (!raw || typeof raw !== 'object' || typeof raw.balance !== 'number') return null;
  const zh = lang === 'zh';
  const bal = Number(raw.balance);
  const total = typeof raw.totalUnits === 'number' && raw.totalUnits > 0 ? raw.totalUnits : 1000;
  const remPct = typeof raw.remainingPercent === 'number' ? raw.remainingPercent : Math.max(0, Math.min(100, (bal / total) * 100));
  const usedPct = Math.max(0, Math.min(100, 100 - remPct));
  const st = raw.state || 'stopped';
  const modeStr = raw.gpuName
    ? colabGpuShortLabel(raw.gpuName, raw.mode, '')
    : (st === 'running' ? colabGpuShortLabel('', raw.mode, '') : '');
  const { bootSec } = computeColabLiveTimers(raw, colabFetchedAt);
  const stateBadge = st === 'running'
    ? (zh ? `🟢 运行中${modeStr ? `·${modeStr}` : ''}` : `🟢 Run${modeStr ? `·${modeStr}` : ''}`)
    : st === 'booting'
      ? `🟡 ${colabStageLabel(raw.bootStage, zh ? 'zh' : 'en')}${modeStr ? `·${modeStr}` : ''} ${bootSec}s`
      : (zh ? '⚪ 待机' : '⚪ Idle');
  const mobileLabel = st === 'running'
    ? (zh ? `Colab · 🟢${modeStr || '运行'}` : `Colab · 🟢${modeStr || 'Run'}`)
    : st === 'booting'
      ? `Colab · 🟡 ${colabStageLabel(raw.bootStage, zh ? 'zh' : 'en')}${modeStr ? `·${modeStr}` : ''} ${bootSec}s`
      : (zh ? 'Colab · 待机' : 'Colab · Idle');
  const pctInt = Math.round(remPct);
  const customValueText = `${bal.toFixed(1)} CU (${pctInt}%)`;
  const customMobileVal = `${bal.toFixed(1)} / ${total} CU (${pctInt}%)`;
  const customTitle = zh
    ? `Google Colab Pro+ (${stateBadge})：剩余 ${bal.toFixed(2)} / ${total} CU (${remPct.toFixed(1)}%) · 日常版约 ${raw.dailyHoursLeft ?? '-'}h / 满血版约 ${raw.maxHoursLeft ?? '-'}h`
    : `Google Colab Pro+ (${stateBadge}): ${bal.toFixed(2)} / ${total} CU left (${remPct.toFixed(1)}%)`;
  return {
    metaText: stateBadge,
    mobileLabel,
    customMobileVal,
    stale: Boolean(raw.stale),
    at: raw._lastUpdated ? Date.parse(raw._lastUpdated) : Date.now(),
    windows: [
      {
        key: 'primary',
        usedPercent: usedPct,
        remainingPercent: remPct,
        windowDurationMins: null,
        resetsAt: null,
        customLabel: zh ? '算力单元' : 'Compute',
        customValueText,
        customMobileVal,
        customTitle,
        groupLabel: `Pro+ (${bal.toFixed(1)} / ${total} CU)`,
        groupDescription: stateBadge,
      },
    ],
  };
}

function fmtUsdShort(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  const rounded = n >= 1 ? n.toFixed(2) : n.toFixed(n >= 0.01 ? 2 : 4);
  return `$${rounded.replace(/\.00$/, '')}`;
}

function buildVercelSnap(raw, lang) {
  if (!raw || raw.configured === false || !raw.success) return null;
  const zh = lang === 'zh';
  const tp = raw.tokenPass;
  const balText = typeof raw.balance === 'number' ? fmtUsdShort(raw.balance) : '—';
  const at = typeof raw.at === 'number' ? raw.at : (raw._lastUpdated ? Date.parse(raw._lastUpdated) : Date.now());
  if (tp && typeof tp.granted === 'number' && typeof tp.remaining === 'number') {
    const windows = [];
    const win = tp.window;
    if (win && typeof win.limit === 'number') {
      const pct = Math.round(win.remainingPercent);
      const val = `${fmtUsdShort(win.remaining)} / ${fmtUsdShort(win.limit)} (${pct}%)`;
      windows.push({
        key: 'vercel-window',
        usedPercent: win.usedPercent,
        remainingPercent: win.remainingPercent,
        windowDurationMins: win.durationMins || 300,
        resetsAt: win.resetsAt || null,
        customValueText: val,
        customMobileVal: `${pct}%`,
        customTitle: zh
          ? `Vercel Token Pass 窗口：已用 ${fmtUsdShort(win.used)} / ${fmtUsdShort(win.limit)}，剩余 ${pct}%${win.resetsAt ? `；${new Date(win.resetsAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 重置` : ''}`
          : `Vercel Token Pass window: ${fmtUsdShort(win.used)} / ${fmtUsdShort(win.limit)} used, ${pct}% left`,
      });
    }
    const mPct = Math.round(tp.remainingPercent);
    windows.push({
      key: 'vercel-monthly',
      usedPercent: tp.usedPercent,
      remainingPercent: tp.remainingPercent,
      windowDurationMins: null,
      resetsAt: tp.resetsAt || null,
      customLabel: zh ? '月度' : 'Monthly',
      customValueText: `${fmtUsdShort(tp.remaining)} / ${fmtUsdShort(tp.granted)} (${mPct}%)`,
      customMobileVal: `${mPct}%`,
      customTitle: zh
        ? `Vercel Token Pass 月度：剩余 ${fmtUsdShort(tp.remaining)} / ${fmtUsdShort(tp.granted)} (${mPct}%) · 通用余额 ${balText}`
        : `Vercel Token Pass monthly: ${fmtUsdShort(tp.remaining)} / ${fmtUsdShort(tp.granted)} left (${mPct}%) · Balance ${balText}`,
    });
    const pctSummary = windows.map((w) => w.customMobileVal).join('/');
    return {
      metaText: zh ? `通用余额 ${balText}` : `Balance ${balText}`,
      mobileLabel: 'Vercel · Token Pass',
      customMobileVal: `${pctSummary} · ${fmtUsdShort(tp.remaining)}`,
      stale: Boolean(raw.stale),
      at,
      windows,
    };
  }
  return {
    metaText: zh ? '按量余额' : 'Credits',
    mobileLabel: 'Vercel · Gateway',
    customMobileVal: balText,
    stale: Boolean(raw.stale),
    at,
    windows: [
      {
        key: 'vercel-balance',
        usedPercent: raw.balance > 0 ? 0 : 100,
        remainingPercent: raw.balance > 0 ? 100 : 0,
        windowDurationMins: null,
        resetsAt: null,
        customLabel: zh ? '通用余额' : 'Balance',
        customValueText: balText,
        customMobileVal: balText,
        customTitle: zh ? `Vercel AI Gateway 通用余额：${balText}` : `Vercel AI Gateway balance: ${balText}`,
      },
    ],
  };
}

function buildCompactCells(codexRows, agyRows, colabRows, colabSnap, snaps = {}, vercelRows = [], vercelSnap = null) {
  const cells = [];
  if (codexRows.length) cells.push(renderMobileCell('Codex', codexRows, '', { stale: Boolean(snaps.codex?.stale) }));
  let agyCount = 0;
  if (agyRows.length) {
    const byFamily = new Map();
    for (const r of agyRows) {
      const k = r.groupLabel || r.group || 'AGY';
      if (!byFamily.has(k)) byFamily.set(k, []);
      byFamily.get(k).push(r);
    }
    for (const [fam, fRows] of byFamily) {
      cells.push(renderMobileCell(fam, fRows, '', { stale: Boolean(snaps.agy?.stale) }));
      agyCount += 1;
    }
  }
  // Keep 2-column sidebar grid balanced: when Codex stands alongside a 2-family AGY pair (Gemini + Claude),
  // give Codex the full top row so Gemini and Claude sit symmetrically side-by-side beneath it.
  if (cells.length % 2 === 1) {
    if (codexRows.length && agyCount === 2) {
      cells[0].classList.add('is-full');
    } else if (colabRows.length && colabSnap) {
      cells[cells.length - 1].classList.add('is-full');
    }
  }
  if (colabRows.length && colabSnap) {
    cells.push(renderMobileCell(colabSnap.mobileLabel, colabRows, colabSnap.customMobileVal, { wide: true, stale: Boolean(colabSnap.stale) }));
  }
  if (vercelRows.length && vercelSnap) {
    cells.push(renderMobileCell(vercelSnap.mobileLabel, vercelRows, vercelSnap.customMobileVal, { wide: true, stale: Boolean(vercelSnap.stale) }));
  }
  return cells;
}

function buildCompactTopBar(lang) {
  const topBar = span('usage-mobile-bar');
  topBar.append(span('usage-mobile-title', lang === 'zh' ? '实时余量监控' : 'Quota'));
  const toggle = span(
    'usage-mobile-toggle',
    panelExpanded ? (lang === 'zh' ? '收起 ▴' : 'Less ▴') : (lang === 'zh' ? '展开 ▾' : 'More ▾'),
  );
  toggle.setAttribute('aria-expanded', String(panelExpanded));
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    panelExpanded = !panelExpanded;
    render();
  });
  topBar.append(toggle);
  return topBar;
}

function render() {
  if (!slot) return;
  const lang = language();
  const now = Date.now();
  const codexRows = usageMeterRows(snapshot, { now, lang });
  const agySnap = platformsSnapshot?.agy
    ? { windows: platformsSnapshot.agy.windows, at: platformsSnapshot.agy.at, stale: platformsSnapshot.agy.stale }
    : null;
  const colabSnap = buildColabSnap(colabData || platformsSnapshot?.colab, lang);
  const vercelSnap = buildVercelSnap(platformsSnapshot?.vercel, lang);
  const agyRows = agySnap ? usageMeterRows(agySnap, { now, lang }) : [];
  const colabRows = colabSnap ? usageMeterRows(colabSnap, { now, lang }) : [];
  const vercelRows = vercelSnap ? usageMeterRows(vercelSnap, { now, lang }) : [];

  // Sidebar quota card tracks coding engines only; Meta Muse quota lives inside the Muse conversation topbar.
  const activeGroups = [
    codexRows.length ? { title: 'OpenAI Codex', rows: codexRows, snap: snapshot } : null,
    agyRows.length || (platformsSnapshot?.agy?.authenticated && agySnap?.stale) ? { title: 'Google Antigravity', rows: agyRows, snap: agySnap } : null,
    colabRows.length ? { title: 'Google Colab', rows: colabRows, snap: colabSnap, metaText: colabSnap?.metaText } : null,
    vercelRows.length ? { title: 'Vercel AI Gateway', rows: vercelRows, snap: vercelSnap, metaText: vercelSnap?.metaText } : null,
  ].filter(Boolean);

  slot.replaceChildren();
  slot.classList.toggle('hidden', activeGroups.length === 0);
  if (activeGroups.length === 0) return;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = `usage-meter${snapshot?.stale ? ' is-stale' : ''}${panelExpanded ? ' is-mobile-expanded' : ''}`;
  const allRows = activeGroups.flatMap((g) => g.rows);
  button.setAttribute('aria-label', usageMeterSummary(allRows, lang));

  const compactCells = buildCompactCells(codexRows, agyRows, colabRows, colabSnap, {
    codex: snapshot,
    agy: agySnap,
  }, vercelRows, vercelSnap);
  if (compactCells.length > 1) {
    button.append(buildCompactTopBar(lang));
    if (!panelExpanded) {
      const grid = span('usage-mobile-grid');
      for (const c of compactCells) grid.append(c);
      button.append(grid);
    } else {
      const showHeader = activeGroups.length > 1;
      for (const g of activeGroups) {
        button.append(renderPlatformGroup(g.title, g.rows, g.snap, now, lang, showHeader, g.metaText));
      }
    }
  } else {
    const showHeader = activeGroups.length > 1;
    for (const g of activeGroups) {
      button.append(renderPlatformGroup(g.title, g.rows, g.snap, now, lang, showHeader, g.metaText));
    }
  }

  button.addEventListener('click', () => void openUsage());
  slot.append(button);
}

function apply(usage, platforms = null, colab = undefined) {
  if (usage && typeof usage === 'object' && Array.isArray(usage.windows)) {
    snapshot = usage;
  }
  if (colab !== undefined && colab !== null) {
    const mc = mergeColabObservation(colab, colabData);
    if (mc) { colabData = mc; colabFetchedAt = Date.now(); persistCachedColabState(colabData, colabFetchedAt); }
  }
  if (platforms && typeof platforms === 'object') {
    const merged = { ...platforms };
    if (colabData) {
      const cSnap = buildColabSnap(colabData, language());
      if (cSnap) {
        merged.colab = {
          engine: 'colab',
          label: 'Google Colab',
          installed: true,
          authenticated: true,
          windows: cSnap.windows,
          at: cSnap.at,
          stale: cSnap.stale,
        };
      }
    }
    platformsSnapshot = merged;
    window.__cwebPlatformUsage = merged;
    window.dispatchEvent(new CustomEvent('cweb:platform-usage', { detail: merged }));
  }
  render();
  notifyColabSubscribers();
}

async function load(refresh = false) {
  const before = events;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const colabTask = !monitorAvailable() ? null : fetch('/api/colab-usage', { cache: 'no-store', signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) return null;
        const cVal = await r.json().catch(() => null);
        if (cVal && (typeof cVal.state === 'string' || typeof cVal.balance === 'number')) { colabPowerError = ''; apply(null, platformsSnapshot, cVal); }
        return cVal;
      }).catch(() => null);
    const [usageRes] = await Promise.allSettled([
      fetch(refresh ? '/api/usage?refresh=1' : '/api/usage', { cache: 'no-store', signal: controller.signal }),
      colabTask,
    ]);
    if (usageRes.status === 'fulfilled' && usageRes.value.ok) {
      const value = await usageRes.value.json();
      apply(before === events ? value.usage : null, value.platforms || {}, undefined);
    } else throw new Error('usage request failed');
  } catch {
    if (snapshot && before === events) snapshot = { ...snapshot, stale: true };
    if (platformsSnapshot) {
      platformsSnapshot = { ...platformsSnapshot,
        agy: { ...platformsSnapshot.agy, stale: true },
        ...(platformsSnapshot.muse ? { muse: { ...platformsSnapshot.muse, stale: true } } : {}),
        ...(platformsSnapshot.vercel ? { vercel: { ...platformsSnapshot.vercel, stale: true } } : {}) };
    }
    if (colabData) colabData = { ...colabData, stale: true };
    apply(null, platformsSnapshot, colabData);
  } finally { clearTimeout(timeout); }
}

async function openUsage() {
  window.dispatchEvent(new Event('cweb:open-usage'));
  await refreshLoop.refresh();
}

const refreshLoop = watchUsageRefresh(() => load(true), { enabled: () => ready });
window.addEventListener('cweb:rate-limits', (event) => { events++; apply(event.detail); });
window.addEventListener('cweb:external-auth-updated', (event) => {
  if (event.detail?.usage) apply(snapshot, event.detail.usage);
  else void load(true);
});
window.addEventListener('cweb:app-ready', () => {
  ready = true;
  if (!monitorAvailable()) {
    colabData = null;
    colabFetchedAt = 0;
    render();
  }
  void refreshLoop.refresh();
});
window.addEventListener('pagehide', event => { if (!event.persisted) refreshLoop.dispose(); });
document.getElementById('langToggle')?.addEventListener('click', () => setTimeout(render));
try {
  window.matchMedia?.('(max-width: 760px)')?.addEventListener?.('change', () => render());
} catch {}
setInterval(render, 60_000);


function isQwenColabSelected() {
  return qwenColabMode(document.getElementById('modelSelect')?.value) !== null;
}

function isUsageModalOpen() {
  const modal = document.getElementById('accountUsageModal');
  return Boolean(modal && !modal.classList.contains('hidden'));
}

function isColabWatchActive() {
  if (!monitorAvailable()) return false;
  return isQwenColabSelected() || isUsageModalOpen();
}

function notifyColabSubscribers() {
  window.dispatchEvent(new CustomEvent('cweb:colab-updated', {
    detail: {
      data: colabData,
      fetchedAt: colabFetchedAt,
      powerBusy: colabPowerBusy,
      powerError: colabPowerError,
    },
  }));
}

async function fetchColabOnly() {
  if (!monitorAvailable()) return;
  if (colabInFlight) return colabInFlight;
  const startSeq = colabSeq;
  let needRefetch = false;
  colabInFlight = (async () => {
    try {
      const r = await fetch('/api/colab-usage', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (startSeq !== colabSeq) {
        needRefetch = true;
        return;
      }
      if (r.ok) {
        const cVal = await r.json().catch(() => null);
        if (startSeq !== colabSeq) {
          needRefetch = true;
          return;
        }
        if (cVal && (typeof cVal.state === 'string' || typeof cVal.balance === 'number')) {
          colabPowerError = '';
          apply(null, platformsSnapshot, cVal);
        }
      } else {
        const errBody = await r.json().catch(() => null);
        if (startSeq === colabSeq && !colabData && errBody?.error) {
          colabPowerError = `⚠️ ${errBody.error}`;
          notifyColabSubscribers();
        }
      }
    } catch {} finally { colabInFlight = null; }
  })();
  await colabInFlight;
  if (needRefetch && isColabWatchActive()) return fetchColabOnly();
}

async function triggerColabPower(action, gpu = '') {
  if (colabPowerBusy) return;
  colabPowerBusy = true;
  colabPowerError = '';
  notifyColabSubscribers();
  try {
    const r = await fetch('/api/colab-power', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gpu ? { action, gpu } : { action }), signal: AbortSignal.timeout(20000),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d?.ok) {
      colabPowerError = `⚠️ ${d?.error || d?.message || `HTTP ${r.status}`}`;
    } else {
      colabSeq += 1;
      colabPowerError = '';
      apply(null, platformsSnapshot, d);
    }
  } catch {
    colabPowerError = '⚠️ 电源请求超时或网络异常';
  } finally {
    colabPowerBusy = false;
    notifyColabSubscribers();
    await fetchColabOnly();
  }
}

window.__cwebColabControl = {
  getState: () => ({
    data: colabData,
    fetchedAt: colabFetchedAt,
    powerBusy: colabPowerBusy,
    powerError: colabPowerError,
  }),
  computeTimers: (raw = colabData, fetchedAt = colabFetchedAt) => computeColabLiveTimers(raw, fetchedAt),
  triggerPower: (action, gpu = '') => triggerColabPower(action, gpu),
  refresh: () => fetchColabOnly(),
};

function wireColabRuntime() {
  const modelSel = document.getElementById('modelSelect');
  window.addEventListener('cweb:models-rendered', () => {
    notifyColabSubscribers();
    if (isQwenColabSelected()) void fetchColabOnly();
  });
  modelSel?.addEventListener('change', () => {
    notifyColabSubscribers();
    if (isQwenColabSelected()) void fetchColabOnly();
  });
  window.addEventListener('cweb:colab-status', (event) => {
    if (event.detail && typeof event.detail === 'object') {
      colabSeq += 1;
      colabPowerError = '';
      apply(null, platformsSnapshot, event.detail);
      void fetchColabOnly();
    }
  });
  window.addEventListener('cweb:turn-started', () => {
    if (!isQwenColabSelected()) return;
    for (const ms of [800, 2500, 5500]) setTimeout(() => { if (isQwenColabSelected()) void fetchColabOnly(); }, ms);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && ready && isColabWatchActive()) void fetchColabOnly();
  });
  let lastTickKey = '';
  setInterval(() => {
    if (!isColabWatchActive()) return;
    const st = colabData?.state || 'syncing';
    const { bootSec, autoLeft } = computeColabLiveTimers(colabData, colabFetchedAt);
    const tickKey = `${st}:${colabPowerBusy ? 1 : 0}:${bootSec}:${autoLeft ?? ''}:${colabData?.bootStage || ''}:${colabData?.queueRound || ''}:${colabData?.bootMessage || ''}`;
    if (tickKey !== lastTickKey) {
      lastTickKey = tickKey;
      notifyColabSubscribers();
      if (st === 'booting') render();
    }
    if (document.visibilityState === 'hidden') return;
    const age = Date.now() - colabFetchedAt;
    if ((st === 'syncing' && ready && age >= 1500) || (st === 'booting' && age >= 2000) || (st === 'running' && age >= 8000) || (st === 'stopped' && ready && age >= 15000)) {
      void fetchColabOnly();
    }
  }, 250);
}
wireColabRuntime();
