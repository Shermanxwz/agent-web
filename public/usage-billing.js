import { companions } from './companion-identity.js';
import { colabStageLabel, colabGpuShortLabel, colabWindowLabel } from './colab-runtime.js';

const modalEl = document.getElementById('accountUsageModal');
const overviewPanel = document.getElementById('ubPanelOverview');
const codexPanel = document.getElementById('ubPanelCodex');
const tabOverview = document.getElementById('ubTabOverview');
const tabCodex = document.getElementById('ubTabCodex');
const tabOverviewBadge = document.getElementById('ubTabOverviewBadge');
const refreshBtn = document.getElementById('refreshAccountUsage');
const footerNoteEl = document.getElementById('ubFooterNote');

let activeTab = 'overview';
let overviewData = null;
let overviewLoading = false;
let overviewInFlight = null;
let lastAccountData = null;
let latestGeminiWeb = null;
let geminiWebRefreshing = false;
let geminiWebNotice = '';

function lang() {
  const stored = localStorage.getItem('cweb_lang') || (navigator.language.startsWith('zh') ? 'zh' : 'en');
  return stored === 'zh' ? 'zh' : 'en';
}

function t(zh, en) {
  return lang() === 'zh' ? zh : en;
}

function isModalOpen() {
  return Boolean(modalEl && !modalEl.classList.contains('hidden'));
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== '') node.textContent = text;
  return node;
}

function fmtNum(val, digits = 2, fallback = '—') {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n.toFixed(digits) : fallback;
}

function clampPct(val) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

function fmtShortSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m${rem < 10 ? '0' : ''}${rem}s` : `${rem}s`;
}

function fmtResetClock(msOrSec) {
  const n = Number(msOrSec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const ms = n > 1e12 ? n : n * 1000;
  const now = Date.now();
  const diffSec = Math.max(0, Math.round((ms - now) / 1000));
  const dt = new Date(ms);
  if (Number.isNaN(dt.getTime())) return '';
  const mo = dt.getMonth() + 1;
  const d = dt.getDate();
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  if (diffSec > 0) {
    return t(`重置 ${fmtDuration(diffSec)} (${mo}/${d} ${hh}:${mm})`, `Resets in ${fmtDuration(diffSec)} (${mo}/${d} ${hh}:${mm})`);
  }
  return t(`重置 ${mo}/${d} ${hh}:${mm}`, `Resets ${mo}/${d} ${hh}:${mm}`);
}

function fmtTimestamp(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleTimeString(lang() === 'zh' ? 'zh-CN' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function fmtDateShort(epochSec) {
  const n = Number(epochSec);
  if (!Number.isFinite(n) || n <= 0) return '';
  try {
    return new Date(n * 1000).toLocaleDateString(lang() === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'numeric',
      day: 'numeric',
    });
  } catch {
    return '';
  }
}

function fmtDateFull(epochSec) {
  const n = Number(epochSec);
  if (!Number.isFinite(n) || n <= 0) return '';
  try {
    return new Date(n * 1000).toLocaleDateString(lang() === 'zh' ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    });
  } catch {
    return '';
  }
}

function maskEmail(email) {
  const raw = String(email || '').trim();
  if (!raw) return '';
  const at = raw.indexOf('@');
  if (at <= 0) return raw;
  const local = raw.slice(0, at);
  const domain = raw.slice(at);
  return `${local.length > 2 ? local.slice(0, 2) : local.slice(0, 1)}…${domain}`;
}

function toneForRemaining(remPct, { disabled = false } = {}) {
  if (disabled) return 'disabled';
  if (remPct === null) return 'normal';
  if (remPct <= 10) return 'bad';
  if (remPct <= 25) return 'warn';
  return 'ok';
}

function makeBrandIcon({ src = '', photo = false, variant = '', svg = '' }) {
  const wrap = el('span', `ub-brand-badge${photo ? ' is-photo' : ''}${variant ? ` is-${variant}` : ''}`);
  wrap.setAttribute('aria-hidden', 'true');
  if (src) {
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    img.loading = 'lazy';
    wrap.append(img);
  } else if (svg) {
    wrap.innerHTML = svg;
  }
  return wrap;
}

const COLAB_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.133-8-12.739-8-4.585 0-4.585 8 0 8 5.606 0 7.644-8 12.74-8z"/></svg>';
const GCLOUD_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';

function makePill(text, tone = 'neutral', { dot = false, spinning = false } = {}) {
  const pill = el('span', `ub-pill${tone && tone !== 'neutral' ? ` is-${tone}` : ''}${spinning ? ' is-spinning' : ''}`);
  if (dot || spinning) pill.append(el('span', 'ub-pill-dot'));
  pill.append(document.createTextNode(text));
  return pill;
}

function makeMeter({ label, remainingPercent, usedPercent, resetText = '', metaLeft = '', metaRight = '', disabled = false, disabledReason = '', fillVariant = '' }) {
  const rem = clampPct(remainingPercent !== undefined ? remainingPercent : (usedPercent !== undefined ? 100 - Number(usedPercent) : null));
  const used = rem !== null ? Number((100 - rem).toFixed(1)) : clampPct(usedPercent);
  const tone = toneForRemaining(rem, { disabled });

  const box = el('div', `ub-meter${disabled ? ' is-disabled' : ''}`);
  if (disabled && disabledReason) box.title = disabledReason;

  const head = el('div', 'ub-meter-head');
  head.append(el('span', 'ub-meter-label', label));
  const valText = disabled
    ? t('已暂停', 'Paused')
    : (rem !== null ? t(`剩余 ${Math.round(rem)}%`, `${Math.round(rem)}% left`) : '—');
  const valClass = disabled ? '' : (tone === 'bad' ? ' is-bad' : tone === 'warn' ? ' is-warn' : '');
  head.append(el('span', `ub-meter-val${valClass}`, valText));

  const track = el('div', 'ub-track');
  const fillClass = disabled
    ? ' is-disabled'
    : (tone === 'bad' ? ' is-bad' : tone === 'warn' ? ' is-warn' : (fillVariant ? ` is-${fillVariant}` : ''));
  const fill = el('span', `ub-fill${fillClass}`);
  fill.style.width = `${disabled ? 0 : (rem ?? 0)}%`;
  track.append(fill);

  const meta = el('div', 'ub-meter-meta');
  const leftText = disabled
    ? (disabledReason || t('受周限已暂停', 'Paused by weekly limit'))
    : (metaLeft || (used !== null ? t(`已用 ${used % 1 === 0 ? used.toFixed(0) : used.toFixed(1)}%`, `Used ${used % 1 === 0 ? used.toFixed(0) : used.toFixed(1)}%`) : ''));
  const rightText = metaRight || resetText || '';
  meta.append(el('span', '', leftText), el('span', '', rightText));

  box.append(head, track, meta);
  return box;
}

function setActiveTab(nextTab, { focus = false } = {}) {
  const tab = nextTab === 'codex' ? 'codex' : 'overview';
  activeTab = tab;
  const isOverview = tab === 'overview';
  if (tabOverview) {
    tabOverview.classList.toggle('is-active', isOverview);
    tabOverview.setAttribute('aria-selected', String(isOverview));
  }
  if (tabCodex) {
    tabCodex.classList.toggle('is-active', !isOverview);
    tabCodex.setAttribute('aria-selected', String(!isOverview));
  }
  if (overviewPanel) {
    overviewPanel.classList.toggle('hidden', !isOverview);
    overviewPanel.classList.toggle('is-active', isOverview);
  }
  if (codexPanel) {
    codexPanel.classList.toggle('hidden', isOverview);
    codexPanel.classList.toggle('is-active', !isOverview);
  }
  const scrollBody = document.getElementById('accountUsageBody');
  if (scrollBody) scrollBody.scrollTop = 0;
  if (focus) (isOverview ? tabOverview : tabCodex)?.focus();
}

function syncTabLabels() {
  if (tabOverview) {
    const label = tabOverview.querySelector('.ub-tab-label');
    if (label) label.textContent = t('全渠道总览', 'All Channels');
  }
  if (tabCodex) {
    const label = tabCodex.querySelector('.ub-tab-label');
    if (label) label.textContent = t('Codex 账户与用量', 'Codex Account & Usage');
  }
  if (footerNoteEl) {
    footerNoteEl.textContent = t('直连各平台官方接口与本地监控网关 · 自动同步', 'Direct official cloud APIs & local monitor gateway · Auto-synced');
  }
  const refreshLabel = refreshBtn?.querySelector('.ub-refresh-label');
  if (refreshLabel) refreshLabel.textContent = t('刷新', 'Refresh');
}

function resolveColabState() {
  const ctrl = window.__cwebColabControl?.getState?.();
  const live = ctrl?.data || null;
  const fetchedAt = ctrl?.fetchedAt || 0;
  const fallback = overviewData?.colab || null;
  const data = window.__cwebAppBridge?.getState?.()?.meta?.plugins?.googleMonitor === false ? null : live || fallback;
  const timers = window.__cwebColabControl?.computeTimers?.(data, fetchedAt) || { bootSec: 0, autoLeft: null };
  return {
    data,
    fetchedAt,
    powerBusy: Boolean(ctrl?.powerBusy),
    powerError: String(ctrl?.powerError || ''),
    bootSec: timers.bootSec,
    autoLeft: timers.autoLeft,
  };
}

function resolvePlatforms() {
  const fromOverview = overviewData?.platforms || null;
  const fromGlobal = window.__cwebPlatformUsage || null;
  if (!fromOverview) return fromGlobal || {};
  if (!fromGlobal) return fromOverview;
  const pick = (a, b) => {
    if (!a) return b;
    if (!b) return a;
    return Number(b.at || 0) > Number(a.at || 0) ? { ...a, ...b } : { ...b, ...a };
  };
  return {
    agy: pick(fromOverview.agy, fromGlobal.agy),
    muse: pick(fromOverview.muse, fromGlobal.muse),
    dsh: pick(fromOverview.dsh, fromGlobal.dsh),
    vercel: pick(fromOverview.vercel, fromGlobal.vercel),
  };
}

function resolveCodexSnapshot() {
  const rpcAccount = lastAccountData?.results?.['account/read']?.result || null;
  const rpcLimits = lastAccountData?.results?.['account/rateLimits/read']?.result || null;
  const usageSnap = overviewData?.usage || null;
  const account = rpcAccount?.account || null;
  const bucket = rpcLimits?.rateLimitsByLimitId?.codex || rpcLimits?.rateLimits || null;
  const disabled = Boolean(rpcAccount?.engineDisabled || rpcLimits?.engineDisabled);
  const windows = [];
  if (bucket) {
    for (const key of ['primary', 'secondary']) {
      const w = bucket[key];
      if (!w || w.usedPercent == null) continue;
      const used = Number(w.usedPercent);
      const resetsAt = Number(w.resetsAt);
      windows.push({
        key,
        usedPercent: used,
        remainingPercent: Math.max(0, 100 - used),
        windowDurationMins: Number(w.windowDurationMins) || (key === 'primary' ? 300 : 10080),
        resetsAt: Number.isFinite(resetsAt) && resetsAt > 0 ? (resetsAt > 1e12 ? resetsAt : resetsAt * 1000) : null,
      });
    }
  } else if (Array.isArray(usageSnap?.windows) && usageSnap.windows.length) {
    for (const w of usageSnap.windows) {
      const used = Number(w.usedPercent ?? 0);
      windows.push({
        key: w.key,
        usedPercent: used,
        remainingPercent: Math.max(0, 100 - used),
        windowDurationMins: Number(w.windowDurationMins) || (w.key === 'primary' ? 300 : 10080),
        resetsAt: w.resetsAt || null,
      });
    }
  }
  const credits = bucket?.credits || rpcLimits?.rateLimits?.credits || null;
  return {
    disabled,
    email: account?.email || '',
    plan: account?.planType || bucket?.planType || '',
    windows,
    credits,
    stale: Boolean(usageSnap?.stale && !bucket),
  };
}

let colabUiSelectedMode = null;
let colabUiLastRunKey = '';

function extractQuantTag(modelFile) {
  const name = String(modelFile || '');
  const m = name.match(/(Q\d+(?:_K(?:_[A-Z])?|_\d+)|IQ\d+_[A-Z]+|BF16)/i);
  return m ? m[1].toUpperCase() : '';
}

function buildColabCard(colabCtx) {
  const raw = colabCtx.data;
  const hasData = Boolean(raw && typeof raw === 'object' && (typeof raw.state === 'string' || typeof raw.balance === 'number'));
  const st = hasData ? (raw.state || 'stopped') : 'syncing';
  const activeMode = raw?.mode || null;
  const activeGpu = activeMode
    ? colabGpuShortLabel(raw?.gpuName, (st === 'booting' && !raw?.gpuName && (activeMode === 'flash' || activeMode === 'muse')) ? null : activeMode, '')
    : '';
  const serverErr = st === 'stopped' && typeof raw?.lastError === 'string' && raw.lastError.trim() ? raw.lastError.trim() : '';
  const serverErrCode = serverErr ? String(raw?.lastErrorCode || '') : '';
  const hasErr = Boolean(!colabCtx.powerBusy && (colabCtx.powerError || serverErr));
  const isBusyOrRunning = st === 'running' || st === 'booting';
  const stageShort = colabStageLabel(raw?.bootStage || 'allocating', lang());

  // Sync selected model tile automatically whenever active run state transitions, while preserving manual clicks.
  const validModes = ['muse', 'flash', 'max', 'daily'];
  const runKey = isBusyOrRunning ? `${st}:${activeMode || ''}` : st;
  if (runKey !== colabUiLastRunKey) {
    colabUiLastRunKey = runKey;
    if (isBusyOrRunning && validModes.includes(activeMode)) {
      colabUiSelectedMode = activeMode;
    }
  }
  if (!validModes.includes(colabUiSelectedMode)) {
    colabUiSelectedMode = validModes.includes(activeMode) ? activeMode : 'muse';
  }
  const selectedMode = colabUiSelectedMode;

  const cardStateClass = st === 'running'
    ? ' is-colab-running'
    : (st === 'booting' || colabCtx.powerBusy)
      ? ' is-colab-booting'
      : hasErr
        ? ' is-colab-error'
        : '';

  const card = el('article', `ub-card is-featured${cardStateClass}`);
  card.id = 'ubColabCard';

  // 1. Clean header (keep masked email in hover tooltip so narrow mobile never clips `ro......`)
  const head = el('div', 'ub-card-head');
  const brand = el('div', 'ub-card-brand');
  brand.append(makeBrandIcon({ variant: 'colab', svg: COLAB_SVG }));
  const titles = el('div', 'ub-card-titles');
  const subEl = el('p', 'ub-card-sub', raw?.plan || 'Colab Pro+');
  if (raw?.email) subEl.title = `${raw?.plan || 'Colab Pro+'} · ${maskEmail(raw.email)}`;
  titles.append(el('h3', 'ub-card-title', 'Google Colab'), subEl);
  brand.append(titles);

  const headRight = el('div', 'ub-head-right');
  const rateLabel = raw?.burnRate ? `${raw.burnRateSource === 'live' ? '' : '≈'}${fmtNum(raw.burnRate, 2)} CU/h` : '';
  let badge;
  if (colabCtx.powerBusy) {
    badge = makePill(t('指令下发中…', 'Sending…'), 'warn', { spinning: true });
  } else if (st === 'running') {
    badge = makePill(t(`运行中 · ${activeGpu}`, `Running · ${activeGpu}`), 'ok', { dot: true });
    if (raw?.burnRate) badge.title = `${raw.gpuName || activeGpu} · ${rateLabel}`;
  } else if (st === 'booting') {
    const qRound = Number(raw?.queueRound || 0);
    const qMax = Number(raw?.queueMaxRounds || 0);
    const roundBadge = qMax > 0 ? `${qRound}/${qMax}` : `#${qRound}`;
    const label = (raw?.bootStage === 'queuing' && qRound > 0)
      ? `${activeGpu || 'GPU'} ${t('蹲卡', 'Queue')} ${roundBadge} · ${colabCtx.bootSec}s`
      : `${activeGpu || 'GPU'} · ${stageShort} ${colabCtx.bootSec}s`;
    badge = makePill(label, 'warn', { spinning: true });
  } else if (hasErr) {
    const shortErr = serverErrCode === 'COLAB_CAPACITY_503'
      ? t('缺卡 (503)', 'No GPU (503)')
      : serverErrCode === 'COLAB_USAGE_LIMIT_412'
        ? t('限流 (412)', 'Rate Limit (412)')
        : serverErrCode === 'COLAB_TIMEOUT'
          ? t('申请超时', 'Timeout')
          : t('异常', 'Error');
    badge = makePill(shortErr, 'bad', { dot: true });
  } else if (st === 'syncing') {
    badge = makePill(t('同步中…', 'Syncing…'), 'neutral', { spinning: true });
  } else {
    badge = makePill(t('休眠 · 0 扣费', 'Idle · 0 CU/h'), 'neutral', { dot: true });
  }
  badge.id = 'ubColabStateBadge';
  headRight.append(badge);
  if (raw?.stale) headRight.append(makePill(t('缓存', 'Stale'), 'warn'));
  head.append(brand, headRight);
  card.append(head);

  // 2. Compute Units meter (concise 1-line metadata)
  const bal = typeof raw?.balance === 'number' ? raw.balance : null;
  const total = typeof raw?.totalUnits === 'number' && raw.totalUnits > 0 ? raw.totalUnits : 1000;
  const remPct = bal !== null ? clampPct(raw.remainingPercent ?? ((bal / total) * 100)) : null;
  const usedCu = bal !== null ? (typeof raw?.usedUnits === 'number' ? raw.usedUnits : Math.max(0, total - bal)) : null;
  const tone = toneForRemaining(remPct);

  const figRow = el('div', 'ub-figure-row');
  const figMain = el('div', 'ub-figure-main');
  figMain.append(
    el('strong', '', bal !== null ? fmtNum(bal, 2) : '—'),
    el('span', '', `/ ${fmtNum(total, 0)} CU`),
  );
  const figPct = el('span', `ub-figure-pct${tone === 'bad' ? ' is-bad' : tone === 'warn' ? ' is-warn' : ''}`, remPct !== null ? t(`剩余 ${fmtNum(remPct, 1)}%`, `${fmtNum(remPct, 1)}% left`) : '');
  figRow.append(figMain, figPct);
  card.append(figRow);

  const track = el('div', 'ub-track is-tall');
  const fill = el('span', `ub-fill${tone === 'bad' ? ' is-bad' : tone === 'warn' ? ' is-warn' : ''}`);
  fill.style.width = `${remPct ?? 0}%`;
  track.append(fill);
  card.append(track);

  const nowS = Math.floor(Date.now() / 1000);
  const refillSecs = typeof raw?.nextRefillAt === 'number'
    ? Math.max(0, raw.nextRefillAt - nowS)
    : (raw?.resetAfterSeconds != null ? Math.max(0, Number(raw.resetAfterSeconds)) : null);
  const refillDate = fmtDateShort(raw?.nextRefillAt);
  const expDate = fmtDateFull(raw?.expiresAt);
  const expDays = typeof raw?.expiresAt === 'number' ? Math.max(0, Math.ceil((raw.expiresAt - nowS) / 86400)) : null;

  const cuMeta = el('div', 'ub-meter-meta');
  const leftMeta = usedCu !== null ? t(`已用 ${fmtNum(usedCu, 2)} CU`, `Used ${fmtNum(usedCu, 2)} CU`) : t('等待同步计算单元', 'Waiting for CU sync');
  const rightBits = [];
  if (refillSecs !== null) rightBits.push(t(`${fmtDuration(refillSecs)} 后补发`, `Refill ${fmtDuration(refillSecs)}`));
  if (expDays !== null) rightBits.push(t(`剩 ${expDays} 天`, `${expDays}d left`));
  else if (expDate) rightBits.push(t(`有效至 ${expDate}`, `Exp ${expDate}`));
  const rightMetaEl = el('span', '', rightBits.join(' · '));
  if (refillDate || expDate) {
    rightMetaEl.title = [
      refillDate ? t(`下次补发：${refillDate}`, `Next refill: ${refillDate}`) : '',
      expDate ? t(`到期日：${expDate}`, `Expires: ${expDate}`) : '',
    ].filter(Boolean).join(' · ');
  }
  cuMeta.append(el('span', '', leftMeta), rightMetaEl);
  card.append(cuMeta);

  // 3. Contextual live telemetry / error banner (omitted when cleanly dormant!)
  const showStatusLine = colabCtx.powerBusy || st === 'running' || st === 'booting' || hasErr || Boolean(raw?.error && !raw?.success);
  if (showStatusLine) {
    const statusLine = el('div', `ub-colab-status-line${st === 'running' ? ' is-running' : (st === 'booting' || colabCtx.powerBusy) ? ' is-booting' : ' is-error'}`);
    statusLine.id = 'ubColabStatusLine';
    if (colabCtx.powerBusy) {
      statusLine.textContent = t('正在下发 Colab 电源指令…', 'Sending Colab power command…');
    } else if (st === 'running') {
      const ctxK = colabWindowLabel(raw, activeMode, lang());
      const quant = extractQuantTag(raw?.modelFile);
      const parts = [
        t(`${raw?.gpuName || activeGpu} 运行中`, `${raw?.gpuName || activeGpu} running`),
        quant || '',
        ctxK,
        raw?.visionCpu ? t('视觉用 CPU', 'Vision on CPU') : '',
        rateLabel,
        colabCtx.autoLeft != null ? t(`闲置 ${fmtShortSec(colabCtx.autoLeft)} 关机`, `auto-stop ${fmtShortSec(colabCtx.autoLeft)}`) : '',
      ].filter(Boolean);
      statusLine.textContent = colabCtx.powerError || parts.join(' · ');
    } else if (st === 'booting') {
      const stage = raw?.bootStage || 'allocating';
      const rawMsg = typeof raw?.bootMessage === 'string' ? raw.bootMessage.trim() : '';
      const detail = stage === 'recovering'
        ? t('设备仍在线，正在重新载入模型；就绪后可发送。', 'GPU is still online. Reloading the model; send when ready.')
        : stage === 'error'
          ? t('模型恢复失败，正在释放设备。', 'Model recovery failed; releasing the GPU.')
          : stage === 'downloading_from_drive'
            ? t('正在从 Google Drive 拉取权重…', 'Downloading weights from Google Drive…')
            : stage === 'loading_vram'
              ? t('正在载入显存并预热…', 'Loading into VRAM and warming up…')
              : stage === 'queuing'
                ? (rawMsg || t('正在自动蹲卡排队，可随时取消…', 'Queuing for a Colab GPU…'))
                : ((rawMsg && /[^\x00-\x7f]/.test(rawMsg)) ? rawMsg : t('正在分配 Colab GPU 实例…', 'Allocating a Colab GPU…'));
      statusLine.textContent = colabCtx.powerError || `${raw?.gpuName || activeGpu || 'Colab GPU'} · ${stageShort} (${colabCtx.bootSec}s) · ${detail}`;
    } else if (hasErr) {
      statusLine.textContent = colabCtx.powerError || serverErr;
    } else {
      statusLine.textContent = raw.error;
    }
    card.append(statusLine);
  }

  // 4. Unified inset control console: Model picker -> Context-aware GPU pills -> Dynamic CTA
  const MODEL_SPECS = [
    {
      id: 'muse',
      elId: 'ubColabModelMuse',
      name: 'Qwen3 32B',
      sub: 'Q6_K',
      spec: 'Q6_K',
      autoHint: t('自动 · G4 优先', 'Auto · G4 first'),
      autoShort: t('自动', 'Auto'),
      allowedGpus: ['G4', 'A100', 'H100'],
    },
    {
      id: 'flash',
      elId: 'ubColabModelFlash',
      name: 'Qwen3 4B',
      sub: 'Q5_K_M',
      spec: 'Q5_K_M',
      autoHint: t('自动 · G4 优先', 'Auto · G4 first'),
      autoShort: t('自动', 'Auto'),
      allowedGpus: ['G4', 'A100', 'H100'],
    },
    {
      id: 'max',
      elId: 'ubColabModelMax',
      name: 'Qwen3 14B',
      sub: t('Q8 · A100', 'Q8 · A100'),
      spec: 'Q8_0',
      autoHint: t('仅限 A100 40G', 'A100 40G only'),
      autoShort: 'Q8_0',
      allowedGpus: ['A100_STD'],
    },
    {
      id: 'daily',
      elId: 'ubColabModelDaily',
      name: 'Qwen3 8B',
      sub: t('L4 省电', 'L4 Eco'),
      spec: 'Q4_K_M',
      autoHint: t('仅限 L4', 'L4 only'),
      autoShort: t('L4 省电', 'L4 Eco'),
      allowedGpus: ['L4'],
    },
  ];
  for (const spec of MODEL_SPECS) {
    const active = st === 'running' && activeMode === spec.id;
    const acceleration = active && raw?.mtp && raw.mtp !== 'disabled' ? raw.mtp : '';
    spec.spec = [colabWindowLabel(raw, spec.id, lang()), active && extractQuantTag(raw.modelFile) || spec.spec, acceleration].filter(Boolean).join(' · ');
  }
  const selectedSpec = MODEL_SPECS.find((m) => m.id === selectedMode) || MODEL_SPECS[0];
  const activeSpec = MODEL_SPECS.find((m) => m.id === activeMode) || null;

  if (typeof window.__cwebSelectedColabGpu !== 'string') window.__cwebSelectedColabGpu = '';
  const isSingleGpu = selectedSpec.allowedGpus.length === 1;
  let pinnedGpu = String(window.__cwebSelectedColabGpu || '').toUpperCase();
  if (isSingleGpu || (pinnedGpu && !selectedSpec.allowedGpus.includes(pinnedGpu))) {
    pinnedGpu = '';
    window.__cwebSelectedColabGpu = '';
  }

  const controls = el('div', 'ub-colab-controls');

  // 4a. Model selector (3 equal-width 2-line tiles — zero clipping on mobile!)
  const modelHead = el('div', 'ub-colab-sec-head');
  modelHead.append(
    el('span', 'ub-colab-sec-label', t('模型', 'Model')),
    el('span', 'ub-colab-sec-meta', selectedSpec.spec),
  );
  const modelGrid = el('div', 'ub-colab-models');
  modelGrid.setAttribute('role', 'radiogroup');
  modelGrid.setAttribute('aria-label', t('选择 Colab 本地模型', 'Select Colab model'));
  for (const m of MODEL_SPECS) {
    const isSelected = m.id === selectedMode;
    const isThisLive = isBusyOrRunning && activeMode === m.id;
    const tile = el('button', `ub-colab-model-btn${isSelected ? ' is-selected' : ''}${isThisLive ? (st === 'booting' ? ' is-booting' : ' is-live') : ''}`);
    tile.type = 'button';
    tile.id = m.elId;
    tile.dataset.colabMode = m.id;
    tile.setAttribute('role', 'radio');
    tile.setAttribute('aria-checked', isSelected ? 'true' : 'false');
    tile.append(el('span', 'ub-colab-model-name', m.name));
    const subWrap = el('span', 'ub-colab-model-sub');
    if (isThisLive) {
      const dot = el('span', `ub-colab-live-dot${st === 'booting' ? ' is-booting' : ''}`);
      dot.setAttribute('aria-hidden', 'true');
      subWrap.append(dot, document.createTextNode(st === 'booting' ? stageShort : t('运行中', 'Live')));
    } else {
      subWrap.textContent = m.sub;
    }
    tile.append(subWrap);
    tile.addEventListener('click', () => {
      colabUiSelectedMode = m.id;
      const curGpu = String(window.__cwebSelectedColabGpu || '').toUpperCase();
      if (curGpu && !m.allowedGpus.includes(curGpu)) window.__cwebSelectedColabGpu = '';
      renderOverview();
    });
    modelGrid.append(tile);
  }
  controls.append(modelHead, modelGrid);

  // 4b. Context-aware GPU strategy row (only shows GPUs compatible with selected model!)
  const gpuRates = { ...raw?.gpuRates };
  const gpuHours = {
    G4: raw?.flashHoursLeft, A100: raw?.a100HoursLeft, A100_STD: raw?.maxHoursLeft,
    H100: raw?.h100HoursLeft, L4: raw?.dailyHoursLeft,
  };
  if (st === 'running' && raw.burnRate > 0) {
    const key = activeMode === 'max' ? 'A100_STD' : activeGpu;
    gpuRates[key] = raw.burnRate;
    if (bal !== null) gpuHours[key] = bal / raw.burnRate;
  }
  for (const key of Object.keys(gpuHours)) {
    if (gpuHours[key] == null && bal !== null && gpuRates[key] > 0) gpuHours[key] = bal / gpuRates[key];
  }
  const gpuLabel = (id) => (id === 'A100_STD' ? 'A100 40G' : id);
  const gpuHead = el('div', 'ub-colab-sec-head');
  const pinnedHrsVal = pinnedGpu ? gpuHours[pinnedGpu] : null;
  const pinnedHrs = pinnedHrsVal != null && Number.isFinite(Number(pinnedHrsVal))
    ? ` · ~${Math.round(Number(pinnedHrsVal))}h`
    : '';
  const pinnedDisplay = gpuLabel(pinnedGpu);
  gpuHead.append(
    el('span', 'ub-colab-sec-label', t('显卡', 'GPU')),
    el('span', 'ub-colab-sec-meta', pinnedGpu ? t(`锁定 ${pinnedDisplay}${pinnedHrs}`, `Pinned ${pinnedDisplay}${pinnedHrs}`) : selectedSpec.autoHint),
  );
  const gpuRow = el('div', 'ub-colab-gpu-row');
  gpuRow.setAttribute('role', 'radiogroup');
  gpuRow.setAttribute('aria-label', t('选择显卡策略', 'Select GPU target'));

  const makeGpuPill = (gpuId, label, hrs, forceSelected = false) => {
    const isSel = forceSelected || (!isSingleGpu && pinnedGpu === gpuId);
    const pill = el('button', `ub-colab-gpu-btn${isSel ? ' is-selected' : ''}`);
    pill.type = 'button';
    pill.dataset.colabGpu = gpuId || 'AUTO';
    pill.setAttribute('role', 'radio');
    pill.setAttribute('aria-checked', isSel ? 'true' : 'false');
    pill.append(el('span', 'ub-colab-gpu-name', label));
    if (hrs !== null && hrs !== undefined && Number.isFinite(Number(hrs))) {
      pill.append(el('span', 'ub-colab-gpu-hrs', `${Math.round(Number(hrs))}h`));
      if (gpuId && gpuRates[gpuId]) {
        pill.title = t(`${label} · 约可用 ${Math.round(Number(hrs))}h（${fmtNum(gpuRates[gpuId], 2)} CU/h）`, `${label} · ~${Math.round(Number(hrs))}h (${fmtNum(gpuRates[gpuId], 2)} CU/h)`);
      }
    }
    pill.addEventListener('click', () => {
      window.__cwebSelectedColabGpu = isSingleGpu ? '' : gpuId;
      renderOverview();
    });
    return pill;
  };

  if (!isSingleGpu) {
    gpuRow.append(makeGpuPill('', t('自动', 'Auto'), null));
  }
  for (const gpuId of selectedSpec.allowedGpus) {
    gpuRow.append(makeGpuPill(gpuId, gpuLabel(gpuId), gpuHours[gpuId], isSingleGpu));
  }
  controls.append(gpuHead, gpuRow);

  // 4c. Dynamic full-width primary action dock (zero dead buttons, zero clipping)
  const dock = el('div', 'ub-colab-cta-row');
  dock.id = 'ubColabPowerDock';

  const makeStopBtn = (fullWidth = false) => {
    const btn = el('button', `ub-colab-cta is-stop${fullWidth ? ' is-full' : ''}`);
    btn.type = 'button';
    btn.id = 'ubColabBtnStop';
    btn.dataset.colabAction = 'stop';
    btn.disabled = colabCtx.powerBusy || !isBusyOrRunning;
    if (st === 'booting' && raw?.bootStage === 'queuing') {
      btn.textContent = t('取消蹲卡', 'Cancel Queue');
    } else if (st === 'booting') {
      btn.textContent = t('取消启动', 'Cancel');
    } else {
      btn.textContent = fullWidth ? t('立即关机 · 停止扣费', 'Shut Down · Stop Billing') : t('立即关机', 'Shut Down');
    }
    btn.addEventListener('click', () => {
      void window.__cwebColabControl?.triggerPower?.('stop', '');
    });
    return btn;
  };

  if (st === 'booting') {
    const progressBtn = el('button', 'ub-colab-cta is-booting');
    progressBtn.type = 'button';
    progressBtn.id = 'ubColabPrimaryAction';
    progressBtn.dataset.colabAction = activeMode || selectedMode;
    progressBtn.disabled = true;
    progressBtn.textContent = `${activeSpec?.name || selectedSpec.name} · ${stageShort}`;
    dock.append(progressBtn, makeStopBtn(false));
  } else if (st === 'running') {
    if (selectedMode === activeMode) {
      dock.classList.add('is-single');
      dock.append(makeStopBtn(true));
    } else {
      const switchBtn = el('button', 'ub-colab-cta is-primary');
      switchBtn.type = 'button';
      switchBtn.id = 'ubColabPrimaryAction';
      switchBtn.dataset.colabAction = selectedMode;
      switchBtn.disabled = colabCtx.powerBusy || st === 'syncing';
      const targetSuffix = pinnedGpu ? ` (${pinnedDisplay})` : '';
      switchBtn.textContent = t(`切换至 ${selectedSpec.name}${targetSuffix}`, `Switch to ${selectedSpec.name}${targetSuffix}`);
      switchBtn.addEventListener('click', () => {
        void window.__cwebColabControl?.triggerPower?.(selectedMode, pinnedGpu);
      });
      dock.append(switchBtn, makeStopBtn(false));
    }
  } else {
    dock.classList.add('is-single');
    const startBtn = el('button', 'ub-colab-cta is-primary is-full');
    startBtn.type = 'button';
    startBtn.id = 'ubColabPrimaryAction';
    startBtn.dataset.colabAction = selectedMode;
    startBtn.disabled = colabCtx.powerBusy || st === 'syncing';
    startBtn.textContent = pinnedGpu
      ? t(`在 ${pinnedDisplay} 启动 ${selectedSpec.name}`, `Start ${selectedSpec.name} on ${pinnedDisplay}`)
      : t(`启动 ${selectedSpec.name} · ${selectedSpec.autoShort}`, `Start ${selectedSpec.name} · ${selectedSpec.autoShort}`);
    startBtn.addEventListener('click', () => {
      void window.__cwebColabControl?.triggerPower?.(selectedMode, pinnedGpu);
    });
    dock.append(startBtn);
  }

  controls.append(dock);
  card.append(controls);

  return card;
}

function formatGcloudCreditDisplay(rawName) {
  const full = String(rawName || '').trim();
  const stripped = full.replace(/\s*-\s*CREDIT_TYPE_MONTHLY$/i, '').trim();
  if (!stripped) {
    return {
      title: t('促销赠金抵扣', 'Promotional credit'),
      meta: t('官方账单抵扣', 'Official billing credit'),
      fullTitle: full || t('促销赠金抵扣', 'Promotional credit'),
      monoMeta: false,
    };
  }
  const freeTrial = stripped.match(/^FreeTrial:Credit-(.+)$/i);
  if (freeTrial) {
    return {
      title: t('Free Trial 试用赠金', 'Free Trial Credit'),
      meta: stripped,
      fullTitle: full,
      monoMeta: true,
    };
  }
  const pctDiscount = stripped.match(
    /^(\d+%\s+discount)\s+for\s+(.+?)(?:\s+until\s+billing\s+comes\s+into\s+effect.*|\s+\(billing activated only.*)?$/i,
  );
  if (pctDiscount) {
    const pct = pctDiscount[1].replace(/\s+discount$/i, '').trim();
    const subject = pctDiscount[2].replace(/\s+\(billing activated only.*$/i, '').trim();
    return {
      title: subject || stripped,
      meta: pct === '100%'
        ? t('100% 官方折扣免除', '100% official discount')
        : t(`${pct} 官方折扣`, `${pct} official discount`),
      fullTitle: full,
      monoMeta: false,
    };
  }
  const promo = stripped.match(/^(.+?)\s+(?:Price|Launch)\s+Promotion\s*-\s*(.+)$/i);
  if (promo) {
    return {
      title: promo[1].trim(),
      meta: t(`官方促销 · ${promo[2].trim()}`, `Official promo · ${promo[2].trim()}`),
      fullTitle: full,
      monoMeta: false,
    };
  }
  return {
    title: stripped,
    meta: t('BigQuery 官方月度抵扣', 'BigQuery official credit'),
    fullTitle: full,
    monoMeta: false,
  };
}

function buildVmChip(rawVm, active = true) {
  const chip = el('span', 'ub-chip is-vm');
  chip.title = rawVm;
  const dot = el('span', `ub-chip-dot${active ? ' is-ok' : ''}`);
  dot.setAttribute('aria-hidden', 'true');
  const textWrap = el('span', 'ub-chip-text');
  const m = rawVm.match(/^([^\s(]+)\s*\((.+)\)$/);
  if (m) {
    textWrap.append(
      el('strong', '', m[1]),
      el('span', 'ub-chip-sep', ` · ${m[2]}`),
    );
  } else {
    textWrap.textContent = rawVm;
  }
  chip.append(dot, textWrap);
  return chip;
}

const GCLOUD_LEDGER_PAGE_SIZE = 5;
const gcloudLedgerState = {
  services: { open: false, page: 1 },
  credits: { open: false, page: 1 },
};

function buildCollapsibleLedger({ key, title, summary, summaryTone = '', items, renderRow, pageSize = GCLOUD_LEDGER_PAGE_SIZE }) {
  const state = gcloudLedgerState[key] || (gcloudLedgerState[key] = { open: false, page: 1 });
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (state.page > totalPages) state.page = totalPages;
  if (state.page < 1) state.page = 1;

  const wrap = el('div', `ub-ledger is-collapsible${state.open ? ' is-open' : ''}`);
  const toggle = el('button', 'ub-ledger-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', state.open ? 'true' : 'false');

  const toggleLeft = el('span', 'ub-ledger-toggle-left');
  const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chevron.setAttribute('viewBox', '0 0 16 16');
  chevron.setAttribute('width', '12');
  chevron.setAttribute('height', '12');
  chevron.setAttribute('aria-hidden', 'true');
  chevron.classList.add('ub-ledger-chevron');
  const chevPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  chevPath.setAttribute('d', 'M6 3.5L10.5 8L6 12.5');
  chevPath.setAttribute('fill', 'none');
  chevPath.setAttribute('stroke', 'currentColor');
  chevPath.setAttribute('stroke-width', '1.8');
  chevPath.setAttribute('stroke-linecap', 'round');
  chevPath.setAttribute('stroke-linejoin', 'round');
  chevron.append(chevPath);
  toggleLeft.append(chevron, el('span', 'ub-ledger-title', title));

  const summaryEl = el('span', `ub-ledger-summary${summaryTone ? ` ${summaryTone}` : ''}`, summary);
  toggle.append(toggleLeft, summaryEl);

  const body = el('div', 'ub-ledger-body');
  body.hidden = !state.open;
  const list = el('div', 'ub-ledger-list');
  body.append(list);

  const renderPage = () => {
    list.textContent = '';
    const start = (state.page - 1) * pageSize;
    const end = Math.min(total, start + pageSize);
    for (let i = start; i < end; i++) {
      list.append(renderRow(items[i], i));
    }
    if (totalPages > 1) {
      const pager = el('div', 'ub-ledger-pager');
      const range = el('span', 'ub-pager-range', t(`第 ${start + 1}–${end} 项 · 共 ${total} 项`, `${start + 1}–${end} of ${total}`));
      const controls = el('div', 'ub-pager-controls');
      const prevBtn = el('button', 'ub-pager-btn', t('上一页', 'Prev'));
      prevBtn.type = 'button';
      prevBtn.disabled = state.page <= 1;
      prevBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (state.page > 1) {
          state.page -= 1;
          renderPage();
        }
      });
      const indicator = el('span', 'ub-pager-indicator', `${state.page} / ${totalPages}`);
      const nextBtn = el('button', 'ub-pager-btn', t('下一页', 'Next'));
      nextBtn.type = 'button';
      nextBtn.disabled = state.page >= totalPages;
      nextBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (state.page < totalPages) {
          state.page += 1;
          renderPage();
        }
      });
      controls.append(prevBtn, indicator, nextBtn);
      pager.append(range, controls);
      list.append(pager);
    }
  };

  if (state.open) renderPage();

  toggle.addEventListener('click', () => {
    state.open = !state.open;
    wrap.classList.toggle('is-open', state.open);
    toggle.setAttribute('aria-expanded', state.open ? 'true' : 'false');
    body.hidden = !state.open;
    if (state.open && !list.childNodes.length) renderPage();
  });

  wrap.append(toggle, body);
  return wrap;
}

function buildGcloudCard(gc) {
  const card = el('article', 'ub-card is-featured');
  card.id = 'ubGcloudCard';

  const head = el('div', 'ub-card-head');
  const brand = el('div', 'ub-card-brand');
  brand.append(makeBrandIcon({ variant: 'gcloud', svg: GCLOUD_SVG }));
  const titles = el('div', 'ub-card-titles');
  const billSub = gc?.billingDisplayName && gc?.billingAccountId
    ? `${gc.billingDisplayName} (${gc.billingAccountId})`
    : (gc?.billingAccountId ? `ID: ${gc.billingAccountId}` : t('Google Cloud 官方结算', 'Google Cloud Official Billing'));
  titles.append(
    el('h3', 'ub-card-title', 'Google Cloud'),
    el('p', 'ub-card-sub', billSub),
  );
  brand.append(titles);

  const headRight = el('div', 'ub-head-right');
  if (gc?.success) {
    const vms = Number.isFinite(Number(gc.activeVms)) ? Number(gc.activeVms) : null;
    if (gc.billingOpen === false) {
      headRight.append(makePill(t('结算已关闭', 'Billing Closed'), 'bad', { dot: true }));
    } else if (gc.stale) {
      headRight.append(makePill(t('待更新', 'Stale'), 'warn', { dot: true }));
    } else if (vms !== null) {
      headRight.append(makePill(t(`运行 ${vms} 台 VM`, `${vms} active VMs`), 'ok', { dot: true }));
    } else {
      headRight.append(makePill(t('账单正常', 'Billing Open'), 'ok', { dot: true }));
    }
  } else {
    headRight.append(makePill(t('未连接', 'Unavailable'), 'bad', { dot: true }));
  }
  head.append(brand, headRight);
  card.append(head);

  if (!gc?.success) {
    card.append(el('p', 'ub-card-sub', gc?.error || t('等待同步 Google Cloud 官方账单与实例状态…', 'Waiting for official Google Cloud billing sync…')));
    return card;
  }

  const hasBqData = Boolean(
    gc.bqReady
    && gc.bqHasData !== false
    && gc.netCost !== null
    && gc.netCost !== undefined
    && Number.isFinite(Number(gc.netCost)),
  );
  const bqAwaitingRows = Boolean(gc.bqReady && !hasBqData);
  const hasLegacyCredits = gc.remainingCredit !== null && gc.remainingCredit !== undefined && Number.isFinite(Number(gc.remainingCredit)) && gc.totalCredit != null;
  const curr = gc.currency || 'USD';

  const makeMiniGrid = (cols = 2) => {
    const grid = el('div', `ub-mini-grid${cols === 3 ? ' is-cols-3' : ''}`);
    const addStat = (label, value, { sub = '', valClass = '' } = {}) => {
      const box = el('div', 'ub-mini-stat');
      box.append(el('span', 'ub-mini-label', label), el('strong', `ub-mini-val${valClass ? ` ${valClass}` : ''}`, value));
      if (sub) box.append(el('span', 'ub-mini-sub', sub));
      grid.append(box);
    };
    return { grid, addStat };
  };

  if (hasBqData) {
    const figRow = el('div', 'ub-figure-row');
    const figMain = el('div', 'ub-figure-main');
    figMain.append(
      el('strong', '', `$${fmtNum(gc.netCost, 2)}`),
      el('span', '', t(`本月净应付 (${curr})`, `Month net (${curr})`)),
    );
    figRow.append(figMain, el('span', 'ub-figure-pct is-blue', gc.invoiceMonth ? `${gc.invoiceMonth} · BigQuery` : 'BigQuery'));
    card.append(figRow);

    const { grid: stats, addStat } = makeMiniGrid(2);
    addStat(
      t('本月毛费用', 'Month Gross'),
      `$${fmtNum(gc.grossCost ?? 0, 2)}`,
      { sub: gc.bqMonthRowCount ? t(`本月 ${gc.bqMonthRowCount} 条明细`, `${gc.bqMonthRowCount} rows this mo`) : '' },
    );
    addStat(
      t('本月赠金抵扣', 'Month Credits'),
      `-$${fmtNum(gc.creditsApplied ?? 0, 2)}`,
      { valClass: Number(gc.creditsApplied) > 0 ? 'is-credit' : '', sub: gc.billingOpen === false ? t('账单已关闭', 'Billing closed') : t('账单正常开启', 'Billing active') },
    );
    const hasToday = gc.todayGrossCost !== null && gc.todayGrossCost !== undefined && Number.isFinite(Number(gc.todayGrossCost));
    if (hasToday) {
      const todayCred = Number(gc.todayCreditsApplied || 0);
      addStat(
        t('今日费用 (CST)', 'Today Gross'),
        `$${fmtNum(gc.todayGrossCost, 2)}`,
        {
          sub: todayCred > 0
            ? t(`抵扣 -$${fmtNum(todayCred, 2)} · 实付 $${fmtNum(gc.todayNetCost ?? 0, 2)}`, `Cred -$${fmtNum(todayCred, 2)} · Net $${fmtNum(gc.todayNetCost ?? 0, 2)}`)
            : t(`实付 $${fmtNum(gc.todayNetCost ?? 0, 2)}`, `Net $${fmtNum(gc.todayNetCost ?? 0, 2)}`),
        },
      );
    }
    const hasTotal = gc.totalCreditsApplied !== null && gc.totalCreditsApplied !== undefined && Number.isFinite(Number(gc.totalCreditsApplied));
    if (hasTotal) {
      addStat(
        t('累计已抵扣赠金', 'Total Credits Used'),
        `-$${fmtNum(gc.totalCreditsApplied, 2)}`,
        {
          valClass: Number(gc.totalCreditsApplied) > 0 ? 'is-credit' : '',
          sub: t(`累计毛费 $${fmtNum(gc.totalGrossCost ?? 0, 2)}`, `Total gross $${fmtNum(gc.totalGrossCost ?? 0, 2)}`),
        },
      );
    } else if (!hasToday) {
      addStat(t('账单状态', 'Billing'), gc.billingOpen === false ? t('已关闭', 'Closed') : t('正常开启', 'Active'));
    }
    card.append(stats);

    const bqServices = Array.isArray(gc.bqServices) ? gc.bqServices : [];
    if (bqServices.length) {
      const svcSummary = t(
        `${bqServices.length} 项服务 · 净应付 $${fmtNum(gc.netCost ?? 0, 2)}`,
        `${bqServices.length} services · Net $${fmtNum(gc.netCost ?? 0, 2)}`,
      );
      card.append(buildCollapsibleLedger({
        key: 'services',
        title: t('本月按服务费用拆分', 'Monthly Cost by Service'),
        summary: svcSummary,
        items: bqServices,
        renderRow: (s) => {
          const row = el('div', 'ub-ledger-row');
          const left = el('div', 'ub-ledger-left');
          const metaParts = [t(`毛费 $${fmtNum(s.gross, 2)}`, `Gross $${fmtNum(s.gross, 2)}`)];
          if (Number(s.credits) > 0) metaParts.push(t(`抵扣 -$${fmtNum(s.credits, 2)}`, `Credit -$${fmtNum(s.credits, 2)}`));
          const nameEl = el('span', 'ub-ledger-name', s.service);
          nameEl.title = String(s.service || '');
          left.append(
            nameEl,
            el('span', 'ub-ledger-meta', metaParts.join(' · ')),
          );
          const right = el('div', 'ub-ledger-right');
          right.append(
            el('span', 'ub-ledger-amount', `$${fmtNum(s.net, 2)}`),
            el('span', 'ub-ledger-orig', t('净应付', 'Net')),
          );
          row.append(left, right);
          return row;
        },
      }));
    }

    const bqCredits = Array.isArray(gc.bqCredits) ? gc.bqCredits : [];
    if (bqCredits.length) {
      const credTotal = Number(gc.creditsApplied ?? bqCredits.reduce((sum, item) => sum + (Number(item?.amount) || 0), 0));
      const credSummary = credTotal > 0
        ? t(`${bqCredits.length} 项 · -$${fmtNum(credTotal, 2)}`, `${bqCredits.length} items · -$${fmtNum(credTotal, 2)}`)
        : t(`${bqCredits.length} 项`, `${bqCredits.length} items`);
      card.append(buildCollapsibleLedger({
        key: 'credits',
        title: t('本月赠金抵扣明细', 'Monthly Credits Applied'),
        summary: credSummary,
        summaryTone: credTotal > 0 ? 'is-credit' : '',
        items: bqCredits,
        renderRow: (c) => {
          const row = el('div', 'ub-ledger-row');
          const fmt = formatGcloudCreditDisplay(c.name);
          row.title = fmt.fullTitle;
          const left = el('div', 'ub-ledger-left');
          const nameEl = el('span', 'ub-ledger-name', fmt.title);
          nameEl.title = fmt.fullTitle;
          const metaEl = el('span', `ub-ledger-meta${fmt.monoMeta ? ' is-mono' : ''}`, fmt.meta);
          if (fmt.monoMeta) metaEl.title = fmt.fullTitle;
          left.append(nameEl, metaEl);
          const right = el('div', 'ub-ledger-right');
          const amtEl = el('span', `ub-ledger-amount${Number(c.amount) > 0 ? ' is-credit' : ''}`, `-$${fmtNum(c.amount, 2)}`);
          right.append(amtEl);
          row.append(left, right);
          return row;
        },
      }));
    }
  } else if (hasLegacyCredits) {
    const remPct = clampPct(gc.remainingPercent);
    const figRow = el('div', 'ub-figure-row');
    const figMain = el('div', 'ub-figure-main');
    figMain.append(
      el('strong', '', `$${fmtNum(gc.remainingCredit, 2)}`),
      el('span', '', `/ $${fmtNum(gc.totalCredit, 0)} ${curr}`),
    );
    const pctTone = remPct !== null && remPct <= 15 ? ' is-bad' : remPct !== null && remPct <= 30 ? ' is-warn' : ' is-blue';
    figRow.append(figMain, el('span', `ub-figure-pct${pctTone}`, remPct !== null ? t(`剩余 ${fmtNum(remPct, 1)}%`, `${fmtNum(remPct, 1)}% left`) : ''));
    card.append(figRow);
  } else if (bqAwaitingRows) {
    const shortTable = String(gc.bqTable || '').split('.').pop() || 'gcp_billing_export_v1_*';
    const { grid: stats, addStat } = makeMiniGrid(3);
    addStat(t('账单状态', 'Billing'), gc.billingOpen === false ? t('已关闭', 'Closed') : t('正常开启', 'Active'));
    addStat(t('运行实例', 'Active VMs'), t(`${gc.activeVms ?? 0} 台`, `${gc.activeVms ?? 0} VMs`));
    addStat(t('BigQuery 导出', 'BigQuery'), t('已建表 · 0 行', 'Table ready · 0 rows'));
    card.append(stats);

    const notice = el('div', 'ub-ledger');
    const list = el('div', 'ub-ledger-list');
    const row = el('div', 'ub-ledger-row is-notice');
    const left = el('div', 'ub-ledger-left');
    left.append(
      el('span', 'ub-ledger-name', t('BigQuery 账单表已就绪 · 等待 Google 写入首条账单', 'BigQuery export table ready · Awaiting first rows')),
      el('span', 'ub-ledger-meta', t(
        `表 ${shortTable} 当前暂无记录（不回填开启前的历史账单）。通常数小时～24 小时内写入首笔用量后，将自动展示本月费用、今日费用、累计抵扣及按服务拆分。`,
        `Table ${shortTable} currently has 0 rows (no historical backfill). Monthly/daily spend, credits, and service breakdown will appear automatically once Google streams the first batch.`,
      )),
    );
    const right = el('div', 'ub-ledger-right');
    right.append(makePill(t('待首条入账', 'Awaiting Rows'), 'blue'));
    row.append(left, right);
    list.append(row);
    notice.append(list);
    card.append(notice);
  } else {
    const notice = el('div', 'ub-ledger');
    const list = el('div', 'ub-ledger-list');
    const row = el('div', 'ub-ledger-row is-notice');
    const left = el('div', 'ub-ledger-left');
    left.append(
      el('span', 'ub-ledger-name', gc.bqDataset
        ? t(`BigQuery 账单导出已启用（${gc.bqDataset}）`, `BigQuery Billing Export enabled (${gc.bqDataset})`)
        : t('官方 GCP Cloud Billing & Compute API 已连接', 'Official GCP Cloud Billing & Compute API connected')),
      el('span', 'ub-ledger-meta', gc.bqDataset
        ? t('等待 Google 自动建表并写入首批账单明细（通常数小时～24 小时内自动显示本月费用与赠金抵扣）', 'Waiting for Google to create the export table and stream first rows (typically within 24h)')
        : t('在 GCP 控制台启用 Billing Export → BigQuery 后即可显示月度费用与赠金抵扣', 'Enable Billing Export to BigQuery in GCP Console to show monthly cost & credits')),
    );
    const right = el('div', 'ub-ledger-right');
    right.append(makePill(gc.bqDataset ? t('等待首表', 'Awaiting Table') : t('纯官方 API', 'Official API'), 'blue'));
    row.append(left, right);
    list.append(row);
    notice.append(list);
    card.append(notice);
  }

  // Active VM chips parsed cleanly from accountName
  const vmItems = String(gc.accountName || '').split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean);
  if (vmItems.length) {
    const vmRow = el('div', 'ub-chip-row');
    for (const vm of vmItems) {
      vmRow.append(buildVmChip(vm, gc.billingOpen !== false));
    }
    card.append(vmRow);
  }

  if (gc.staleReason) {
    card.append(el('div', 'ub-meter-meta', gc.staleReason));
  }

  const foot = el('div', 'ub-card-foot');
  const ts = fmtTimestamp(gc._lastUpdated);
  const lastUsageTs = hasBqData ? fmtTimestamp(gc.bqLastUsageAt) : '';
  const footLeft = hasBqData
    ? (lastUsageTs ? t(`官方 GCP API · BigQuery（账单截至 ${lastUsageTs}）`, `Official GCP API · BigQuery (through ${lastUsageTs})`) : t('官方 GCP API · BigQuery', 'Official GCP API · BigQuery'))
    : (bqAwaitingRows ? t('官方 GCP API · BigQuery（已建表）', 'Official GCP API · BigQuery (table ready)') : t('官方 GCP Billing & GCE API', 'Official GCP Billing & GCE API'));
  foot.append(
    el('span', '', footLeft),
    el('span', '', ts ? t(`同步于 ${ts}`, `Synced ${ts}`) : ''),
  );
  card.append(foot);
  return card;
}

function buildCodexOverviewCard(cx) {
  if (cx.disabled && !cx.windows.length && !cx.email) return null;
  const card = el('article', 'ub-card');
  card.id = 'ubCodexCard';

  const head = el('div', 'ub-card-head');
  const brand = el('div', 'ub-card-brand');
  brand.append(makeBrandIcon({ src: '/platform-icons/codex.svg' }));
  const titles = el('div', 'ub-card-titles');
  const subBits = [cx.plan ? String(cx.plan).toUpperCase() : 'OpenAI', cx.email ? maskEmail(cx.email) : ''].filter(Boolean);
  titles.append(
    el('h3', 'ub-card-title', 'OpenAI Codex'),
    el('p', 'ub-card-sub', subBits.join(' · ')),
  );
  brand.append(titles);

  const hot = cx.windows.some((w) => w.remainingPercent <= 0);
  const warn = cx.windows.some((w) => w.remainingPercent > 0 && w.remainingPercent <= 20);
  const headRight = el('div', 'ub-head-right');
  headRight.append(makePill(
    cx.stale ? t('待更新', 'Stale') : hot ? t('已超限', 'Limited') : warn ? t('偏紧', 'Low') : t('可用', 'Healthy'),
    cx.stale || warn ? 'warn' : hot ? 'bad' : 'ok',
    { dot: true },
  ));
  head.append(brand, headRight);
  card.append(head);

  if (cx.windows.length) {
    const list = el('div', 'ub-meter-list');
    for (const w of cx.windows) {
      const label = w.windowDurationMins >= 1440 ? t('每周限额', 'Weekly limit') : t('5 小时限额', '5h limit');
      list.append(makeMeter({
        label,
        remainingPercent: w.remainingPercent,
        usedPercent: w.usedPercent,
        resetText: fmtResetClock(w.resetsAt),
        fillVariant: 'violet',
      }));
    }
    card.append(list);
  } else {
    card.append(el('p', 'ub-card-sub', t('暂无官方限额窗口', 'No official quota windows yet')));
  }

  const foot = el('div', 'ub-card-foot');
  const cred = cx.credits;
  const credText = cred
    ? (cred.unlimited ? t('Credits: 不限额', 'Credits: Unlimited') : t(`Credits 余额: $${cred.balance ?? '0'}`, `Credits: $${cred.balance ?? '0'}`))
    : t('查看账户与 14 天令牌详情', 'Inspect account & 14d token stats');
  foot.append(el('span', '', credText));
  const jumpBtn = el('button', 'ub-ghost-link', t('账户与用量 →', 'Account & Usage →'));
  jumpBtn.type = 'button';
  jumpBtn.addEventListener('click', () => setActiveTab('codex', { focus: true }));
  foot.append(jumpBtn);
  card.append(foot);
  return card;
}

function buildAgyFamilyCards(agy) {
  if (!agy || (!agy.authenticated && (!Array.isArray(agy.windows) || !agy.windows.length))) return [];
  const windows = Array.isArray(agy.windows) ? agy.windows : [];
  const byFamily = new Map();
  for (const w of windows) {
    const fam = w.group || 'gemini';
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    byFamily.get(fam).push(w);
  }
  const cards = [];
  const families = [...byFamily.entries()];
  families.forEach(([fam, fRows], idx) => {
    const isGemini = fam === 'gemini';
    const card = el('article', 'ub-card');
    card.id = isGemini ? 'ubAgyGeminiCard' : `ubAgy${fam.charAt(0).toUpperCase() + fam.slice(1)}Card`;

    const head = el('div', 'ub-card-head');
    const brand = el('div', 'ub-card-brand');
    brand.append(makeBrandIcon({ src: '/platform-icons/antigravity.svg' }));
    const titles = el('div', 'ub-card-titles');
    const titleLabel = isGemini
      ? t('反重力 · Gemini 模型', 'Antigravity · Gemini')
      : (fam === 'claude' ? t('反重力 · Claude / GPT', 'Antigravity · Claude / GPT') : `Antigravity · ${fRows[0]?.groupLabel || fam}`);
    const desc = fRows[0]?.groupDescription || (agy.email ? maskEmail(agy.email) : 'Google AI Ultra');
    const subEl = el('p', 'ub-card-sub', desc);
    subEl.title = desc;
    titles.append(el('h3', 'ub-card-title', titleLabel), subEl);
    brand.append(titles);

    const hot = fRows.some((w) => !w.disabled && Number(w.remainingPercent ?? (100 - Number(w.usedPercent || 0))) <= 0);
    const allDisabled = fRows.length > 0 && fRows.every((w) => w.disabled);
    const headRight = el('div', 'ub-head-right');
    headRight.append(makePill(
      agy.stale ? t('待更新', 'Stale') : hot ? t('已超限', 'Limited') : allDisabled ? t('已暂停', 'Paused') : t('可用', 'Healthy'),
      agy.stale ? 'warn' : hot ? 'bad' : allDisabled ? 'neutral' : 'ok',
      { dot: true },
    ));
    head.append(brand, headRight);
    card.append(head);

    const list = el('div', 'ub-meter-list');
    for (const w of fRows) {
      const label = w.windowDurationMins >= 1440 ? t('每周限额', 'Weekly limit') : t('5 小时限额', '5h limit');
      list.append(makeMeter({
        label,
        remainingPercent: w.remainingPercent,
        usedPercent: w.usedPercent,
        resetText: fmtResetClock(w.resetsAt),
        disabled: w.disabled === true,
        disabledReason: w.disabledReason || '',
      }));
    }
    card.append(list);

    const showCredits = agy.credits && Number.isFinite(Number(agy.credits.remainingCredits)) && (fam === 'claude' || idx === families.length - 1);
    if (showCredits) {
      const foot = el('div', 'ub-card-foot');
      const left = el('span');
      left.append(document.createTextNode('AI Credits '), el('strong', '', Number(agy.credits.remainingCredits).toLocaleString('en-US')));
      foot.append(left);
      const upgradeUrl = typeof agy.credits.upgradeUrl === 'string' && /^https:\/\//i.test(agy.credits.upgradeUrl) ? agy.credits.upgradeUrl : '';
      if (upgradeUrl) {
        const a = el('a', 'ub-ghost-link', t('管理 / 升级 ↗', 'Manage / Upgrade ↗'));
        a.href = upgradeUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        foot.append(a);
      }
      card.append(foot);
    } else if (agy.email) {
      const foot = el('div', 'ub-card-foot');
      foot.append(el('span', '', maskEmail(agy.email)), el('span', '', 'Antigravity CLI'));
      card.append(foot);
    }

    cards.push(card);
  });
  return cards;
}

function resolveGeminiWeb() {
  const fromOverview = overviewData?.geminiWeb || null;
  if (!fromOverview) return latestGeminiWeb;
  if (!latestGeminiWeb) return fromOverview;
  const tA = Date.parse(String(fromOverview?.usage?.updatedAt || '')) || 0;
  const tB = Date.parse(String(latestGeminiWeb?.usage?.updatedAt || '')) || 0;
  return tB > tA ? latestGeminiWeb : fromOverview;
}

async function refreshGeminiWebLive() {
  if (geminiWebRefreshing) return;
  geminiWebRefreshing = true;
  geminiWebNotice = '';
  renderOverview();
  try {
    const resp = await fetch('/api/gemini/usage/refresh', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(45_000),
    });
    const data = await resp.json().catch(() => null);
    if (data && typeof data === 'object') {
      latestGeminiWeb = data;
      if (overviewData && typeof overviewData === 'object') {
        overviewData = { ...overviewData, geminiWeb: data };
      }
      window.dispatchEvent(new CustomEvent('cweb:gemini-usage-updated', { detail: data }));
      if (data.needsHumanTakeover || (!data.ok && data.message)) {
        geminiWebNotice = String(data.message || t('请打开云端浏览器完成 Google 登录/验证后再刷新。', 'Open Cloud Browser to sign in/verify, then refresh.'));
      } else {
        geminiWebNotice = '';
      }
    } else {
      geminiWebNotice = t('刷新 Gemini 网页版实时额度失败，请稍后重试。', 'Failed to refresh Gemini Web quota.');
    }
  } catch (err) {
    geminiWebNotice = t('刷新 Gemini 网页版额度超时或失败：', 'Gemini Web refresh failed: ') + (err?.message || 'error');
  } finally {
    geminiWebRefreshing = false;
    renderOverview();
  }
}

function buildGeminiWebCard(gw) {
  if (!gw || gw.available === false) return null;
  const u = gw.usage && typeof gw.usage === 'object' ? gw.usage : null;
  const card = el('article', 'ub-card');
  card.id = 'ubGeminiWebCard';

  const head = el('div', 'ub-card-head');
  const brand = el('div', 'ub-card-brand');
  brand.append(makeBrandIcon({ src: companions.gemini.avatar, photo: true }));
  const titles = el('div', 'ub-card-titles');
  const tier = u?.planTier ? String(u.planTier).toUpperCase() : '';
  const subBits = [
    tier,
    u?.accountEmail ? maskEmail(u.accountEmail) : '',
  ].filter(Boolean);
  const subText = subBits.length ? subBits.join(' · ') : 'gemini.google.com';
  const subEl = el('p', 'ub-card-sub', subText);
  if (u?.accountEmail) subEl.title = [tier, u.accountEmail].filter(Boolean).join(' · ');
  titles.append(
    el('h3', 'ub-card-title', t('Google Gemini 网页版', 'Google Gemini Web')),
    subEl,
  );
  brand.append(titles);

  const curRem = clampPct(u?.currentRemainingPercent);
  const weekRem = clampPct(u?.weeklyRemainingPercent);
  const hasMeters = curRem !== null || weekRem !== null;
  const hot = (curRem !== null && curRem <= 0) || (weekRem !== null && weekRem <= 0);
  const warn = !hot && ((curRem !== null && curRem <= 20) || (weekRem !== null && weekRem <= 20));
  const headRight = el('div', 'ub-head-right');
  if (geminiWebRefreshing) {
    headRight.append(makePill(t('刷新中…', 'Refreshing…'), 'warn', { spinning: true }));
  } else if (hasMeters) {
    headRight.append(makePill(
      hot ? t('已超限', 'Limited') : warn ? t('偏紧', 'Low') : t('可用', 'Healthy'),
      hot ? 'bad' : warn ? 'warn' : 'ok',
      { dot: true },
    ));
  } else {
    headRight.append(makePill(t('待同步', 'Not synced'), 'neutral', { dot: true }));
  }
  head.append(brand, headRight);
  card.append(head);

  if (hasMeters) {
    const list = el('div', 'ub-meter-list');
    if (curRem !== null) {
      list.append(makeMeter({
        label: t('当前用量（5h 窗口）', 'Current window (5h)'),
        remainingPercent: curRem,
        usedPercent: u?.currentUsedPercent,
        metaRight: String(u?.currentResetText || '').trim(),
        fillVariant: 'blue',
      }));
    }
    if (weekRem !== null) {
      list.append(makeMeter({
        label: t('每周限额', 'Weekly limit'),
        remainingPercent: weekRem,
        usedPercent: u?.weeklyUsedPercent,
        metaRight: String(u?.weeklyResetText || '').trim(),
        fillVariant: 'blue',
      }));
    }
    card.append(list);
  } else {
    card.append(el('p', 'ub-card-sub', t(
      '尚未同步网页版额度快照，点击下方「刷新实时额度」可按需读取（平时 0 MB 休眠）。',
      'No cached Gemini Web snapshot yet. Click Refresh live below to sync on demand.',
    )));
  }

  const noticeText = geminiWebNotice || (!gw.ok && gw.message ? String(gw.message) : '');
  if (noticeText) {
    card.append(el('div', 'ub-card-notice', noticeText));
  }

  const foot = el('div', 'ub-card-foot');
  const cbRunning = gw.cloudBrowser?.running;
  const ts = fmtTimestamp(u?.updatedAt);
  const extraRaw = String(u?.extraUsageText || '').trim();
  const extraLabel = extraRaw || (u?.extraUsageEnabled === true ? t('已开启', 'Enabled') : (u?.extraUsageEnabled === false ? t('已关闭', 'Off') : ''));
  const leftMetaBits = [];
  if (extraLabel) leftMetaBits.push(t(`额外用量: ${extraLabel}`, `Extra: ${extraLabel}`));
  if (ts) leftMetaBits.push(t(`同步 ${ts}`, `Synced ${ts}`));
  else if (cbRunning === false) leftMetaBits.push(t('0 MB 休眠', '0 MB sleep'));
  const leftSpan = el('span', '', leftMetaBits.join(' · ') || 'gemini.google.com/usage');
  leftSpan.title = [
    cbRunning === false ? t('云端浏览器当前 0 MB 休眠（打开本面板不唤醒）', 'Cloud Browser sleeping at 0 MB (zero-wake)') : (cbRunning === true ? t('云端浏览器运行中', 'Cloud Browser active') : ''),
    ts ? t(`最近同步：${ts}`, `Last synced: ${ts}`) : '',
  ].filter(Boolean).join(' · ');
  foot.append(leftSpan);

  const actions = el('div', 'ub-card-foot-actions');
  const refreshLiveBtn = el(
    'button',
    `ub-ghost-link${geminiWebRefreshing ? ' is-busy' : ''}`,
    geminiWebRefreshing ? t('同步中…', 'Syncing…') : t('刷新实时额度', 'Refresh live'),
  );
  refreshLiveBtn.type = 'button';
  refreshLiveBtn.id = 'ubGeminiWebRefreshBtn';
  refreshLiveBtn.disabled = geminiWebRefreshing;
  refreshLiveBtn.title = t('按需唤醒云端浏览器只读抓取 Gemini 网页版最新额度', 'Wake Cloud Browser on demand to read live Gemini Web usage');
  refreshLiveBtn.addEventListener('click', () => {
    void refreshGeminiWebLive();
  });
  actions.append(refreshLiveBtn);

  const usageLink = el('a', 'ub-ghost-link', t('用量页 ↗', 'Usage ↗'));
  usageLink.href = typeof gw.usageUrl === 'string' && /^https:\/\//i.test(gw.usageUrl) ? gw.usageUrl : 'https://gemini.google.com/usage';
  usageLink.target = '_blank';
  usageLink.rel = 'noopener noreferrer';
  actions.append(usageLink);

  foot.append(actions);
  card.append(foot);
  return card;
}

function buildMuseCard(muse) {
  if (!muse) return null;
  const card = el('article', 'ub-card');
  card.id = 'ubMuseCard';

  const head = el('div', 'ub-card-head');
  const brand = el('div', 'ub-card-brand');
  brand.append(makeBrandIcon({ src: companions.muse.avatar, photo: true }));
  const titles = el('div', 'ub-card-titles');
  const isMcpMode = muse.mode === 'mcp' || muse.source === 'subscription-status';
  const hookPollOnline = Boolean(muse.hookPollOnline ?? muse.hookOnline);
  const mcpActive = Boolean(muse.mcpActive);
  const subBits = [
    muse.plan || 'Muse',
    isMcpMode
      ? (hookPollOnline
        ? t('官方 MCP · Hook 在线', 'Official MCP · Hook online')
        : (mcpActive ? t('官方 MCP · 任务执行中', 'Official MCP · Working') : t('官方 MCP · 等待 Hook', 'Official MCP · Waiting for Hook')))
      : (muse.accountLabel || ''),
  ].filter(Boolean);
  titles.append(
    el('h3', 'ub-card-title', 'Meta Muse'),
    el('p', 'ub-card-sub', subBits.join(' · ')),
  );
  brand.append(titles);

  const win = Array.isArray(muse.windows) ? muse.windows[0] : null;
  const resetPassed = Boolean(muse.resetPassed);
  const ok = Boolean(muse.authenticated && win && !resetPassed);
  const headRight = el('div', 'ub-head-right');
  const pillLabel = resetPassed
    ? t('已重置待刷新', 'Reset · refresh')
    : muse.stale && win
      ? t('历史快照', 'Stale')
      : ok
        ? (mcpActive && !hookPollOnline ? t('执行中', 'Working') : t('可用', 'Healthy'))
        : (muse.hookOnline || mcpActive)
          ? t('待上报', 'Pending')
          : t('Hook 离线', 'Offline');
  const pillTone = resetPassed || (muse.stale && win) || (!win && (muse.hookOnline || mcpActive))
    ? 'warn'
    : ok
      ? 'ok'
      : 'bad';
  headRight.append(makePill(pillLabel, pillTone, { dot: true }));
  head.append(brand, headRight);
  card.append(head);

  if (win && !resetPassed) {
    const resetMs = win.resetsAt || (muse.weeklyReset ? Date.parse(String(muse.weeklyReset)) : NaN);
    const resetText = Number.isFinite(resetMs)
      ? fmtResetClock(resetMs)
      : (muse.weeklyReset ? t(`重置 ${muse.weeklyReset}`, `Resets ${muse.weeklyReset}`) : t('官方直报', 'Official report'));
    const list = el('div', 'ub-meter-list');
    list.append(makeMeter({
      label: t('每周额度', 'Weekly quota'),
      remainingPercent: win.remainingPercent,
      usedPercent: win.usedPercent,
      metaRight: resetText,
    }));
    card.append(list);
  } else if (resetPassed) {
    card.append(el('p', 'ub-card-sub', t('本周期已重置，下次 Muse 上报后将自动更新最新剩余额度', 'Weekly cycle has reset; waiting for next Muse report')));
  } else {
    card.append(el('p', 'ub-card-sub', t('暂未收到 Muse 官方额度上报（对话或巡检时自动同步）', 'Waiting for Muse official quota report')));
  }

  const foot = el('div', 'ub-card-foot');
  if (muse.extraLeft) {
    const expNote = muse.extraExpires === 'never'
      ? t('（永不过期）', ' (never expires)')
      : (muse.extraExpires ? ` (${muse.extraExpires})` : '');
    const extraSpan = el('span');
    extraSpan.append(document.createTextNode(t('额外包 ', 'Extra ')), el('strong', '', `${muse.extraLeft}${expNote}`));
    foot.append(extraSpan);
  } else {
    foot.append(el('span', '', isMcpMode ? t('官方 subscription-status 直报', 'Official subscription-status CLI') : t('官方 MCP 通道', 'Official MCP')));
  }
  const ts = fmtTimestamp(muse.at);
  if (ts) foot.append(el('span', '', t(`上报 ${ts}`, `Reported ${ts}`)));
  card.append(foot);
  return card;
}

function buildDeepSeekCard(ds) {
  if (!ds || ds.configured === false) return null;
  const card = el('article', 'ub-card');
  card.id = 'ubDeepSeekCard';

  const head = el('div', 'ub-card-head');
  const brand = el('div', 'ub-card-brand');
  brand.append(makeBrandIcon({ src: '/platform-icons/deepseek.svg' }));
  const titles = el('div', 'ub-card-titles');
  titles.append(
    el('h3', 'ub-card-title', t('DeepSeek API 余额', 'DeepSeek API Balance')),
    el('p', 'ub-card-sub', 'api.deepseek.com/user/balance'),
  );
  brand.append(titles);

  const headRight = el('div', 'ub-head-right');
  if (!ds.success) {
    headRight.append(makePill(ds._lastAttempt ? t('查询失败', 'Error') : t('待查询', 'Pending'), ds._lastAttempt ? 'bad' : 'neutral', { dot: true }));
  } else {
    const status = ds.stale ? t('历史余额', 'Stale') : (ds.is_available ? t('可用', 'Available') : t('余额不足', 'Depleted'));
    const tone = !ds.stale && ds.is_available ? 'ok' : (ds.stale ? 'warn' : 'bad');
    headRight.append(makePill(status, tone, { dot: true }));
  }
  head.append(brand, headRight);
  card.append(head);

  if (ds.success && Array.isArray(ds.balance_infos) && ds.balance_infos.length) {
    const primary = ds.balance_infos.find((item) => item.currency === 'CNY') || ds.balance_infos[0];
    const sym = primary.currency === 'USD' ? '$' : '¥';
    const figRow = el('div', 'ub-figure-row');
    const figMain = el('div', 'ub-figure-main');
    figMain.append(el('strong', '', `${sym}${primary.total_balance}`), el('span', '', primary.currency));
    figRow.append(figMain);
    card.append(figRow);

    const grid = el('div', 'ub-balance-grid');
    const topTile = el('div', 'ub-balance-tile');
    topTile.append(el('small', '', t('充值余额', 'Topped-up')), el('strong', '', `${sym}${primary.topped_up_balance}`));
    const grantTile = el('div', 'ub-balance-tile');
    grantTile.append(el('small', '', t('赠送余额', 'Granted')), el('strong', '', `${sym}${primary.granted_balance}`));
    grid.append(topTile, grantTile);
    card.append(grid);

    for (const extra of ds.balance_infos) {
      if (extra === primary) continue;
      const esym = extra.currency === 'USD' ? '$' : '¥';
      const row = el('div', 'ub-meter-meta');
      row.append(
        el('span', '', `${extra.currency} ${t('总余额', 'Total')}: ${esym}${extra.total_balance}`),
        el('span', '', `${t('充值', 'Top-up')} ${esym}${extra.topped_up_balance} · ${t('赠送', 'Grant')} ${esym}${extra.granted_balance}`),
      );
      card.append(row);
    }
  } else if (!ds.success) {
    card.append(el('p', 'ub-card-sub', ds.error || t('等待查询 DeepSeek 官方余额…', 'Waiting for DeepSeek balance…')));
  }

  const foot = el('div', 'ub-card-foot');
  const ts = fmtTimestamp(ds._lastUpdated);
  foot.append(
    el('span', '', ts ? t(`更新于 ${ts}`, `Updated ${ts}`) : t('官方按量余额', 'Official pay-as-you-go')),
    el('span', '', ds.staleReason || (ds.is_available ? t('可正常调用', 'Ready') : '')),
  );
  card.append(foot);
  return card;
}

function fmtVercelUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `$${n.toFixed(n >= 0.01 ? 2 : 4).replace(/\.00$/, '')}`;
}

const VERCEL_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M12 3.2 21.6 20H2.4L12 3.2z"/></svg>';

function buildVercelCard(vc) {
  if (!vc || vc.configured === false) return null;
  const card = el('article', 'ub-card');
  card.id = 'ubVercelCard';

  const head = el('div', 'ub-card-head');
  const brand = el('div', 'ub-card-brand');
  brand.append(makeBrandIcon({ variant: 'vercel', svg: VERCEL_SVG }));
  const titles = el('div', 'ub-card-titles');
  titles.append(
    el('h3', 'ub-card-title', vc.tokenPass ? 'Vercel Token Pass' : 'Vercel AI Gateway'),
    el('p', 'ub-card-sub', 'ai-gateway.vercel.sh/v1/credits'),
  );
  brand.append(titles);

  const headRight = el('div', 'ub-head-right');
  if (!vc.success) {
    headRight.append(makePill(vc._lastAttempt ? t('查询失败', 'Error') : t('待查询', 'Pending'), vc._lastAttempt ? 'bad' : 'neutral', { dot: true }));
  } else {
    const status = vc.stale ? t('历史额度', 'Stale') : t('可用', 'Available');
    headRight.append(makePill(status, vc.stale ? 'warn' : 'ok', { dot: true }));
  }
  head.append(brand, headRight);
  card.append(head);

  if (vc.success && vc.tokenPass) {
    const tp = vc.tokenPass;
    const list = el('div', 'ub-meter-list');
    if (tp.window) {
      list.append(makeMeter({
        label: t('Token Pass 5 小时窗口', 'Token Pass 5h Window'),
        remainingPercent: tp.window.remainingPercent,
        usedPercent: tp.window.usedPercent,
        metaRight: `${fmtVercelUsd(tp.window.remaining)} / ${fmtVercelUsd(tp.window.limit)}${tp.window.resetsAt ? ` · ${fmtResetClock(tp.window.resetsAt)}` : ''}`,
      }));
    }
    list.append(makeMeter({
      label: t('Token Pass 月度总额', 'Token Pass Monthly'),
      remainingPercent: tp.remainingPercent,
      usedPercent: tp.usedPercent,
      metaRight: `${fmtVercelUsd(tp.remaining)} / ${fmtVercelUsd(tp.granted)}${tp.resetsAt ? ` · ${fmtResetClock(tp.resetsAt)}` : ''}`,
    }));
    card.append(list);

    const grid = el('div', 'ub-balance-grid');
    const balTile = el('div', 'ub-balance-tile');
    balTile.append(el('small', '', t('通用余额', 'General Balance')), el('strong', '', fmtVercelUsd(vc.balance)));
    const usedTile = el('div', 'ub-balance-tile');
    usedTile.append(el('small', '', t('累计已用', 'Total Used')), el('strong', '', fmtVercelUsd(vc.totalUsed ?? tp.used)));
    grid.append(balTile, usedTile);
    card.append(grid);
  } else if (vc.success) {
    const figRow = el('div', 'ub-figure-row');
    const figMain = el('div', 'ub-figure-main');
    figMain.append(el('strong', '', fmtVercelUsd(vc.balance)), el('span', '', 'USD'));
    figRow.append(figMain);
    card.append(figRow);
  } else {
    card.append(el('p', 'ub-card-sub', vc.error || t('等待查询 Vercel AI Gateway 额度…', 'Waiting for Vercel AI Gateway credits…')));
  }

  const foot = el('div', 'ub-card-foot');
  const ts = fmtTimestamp(vc._lastUpdated);
  foot.append(
    el('span', '', ts ? t(`更新于 ${ts}`, `Updated ${ts}`) : t('Token Pass 实时余量', 'Token Pass live quota')),
    el('span', '', vc.staleReason || (vc.success ? t('可正常调用', 'Ready') : '')),
  );
  card.append(foot);
  return card;
}

function buildHeroStrip({ colabCtx, gcloud, deepseek, channelCount, warningCount }) {
  const strip = el('div', 'ub-kpi-strip');

  // 1. Online channels
  const kpiChannels = el('div', `ub-kpi${warningCount > 0 ? ' is-warn' : ' is-ok'}`);
  kpiChannels.append(
    el('span', 'ub-kpi-label', t('实时监控渠道', 'Active Channels')),
    el('strong', 'ub-kpi-value', t(`${channelCount} 项`, `${channelCount}`)),
    el('span', 'ub-kpi-sub', warningCount > 0 ? t(`${warningCount} 项需关注`, `${warningCount} need attention`) : t('全渠道运行正常', 'All channels healthy')),
  );

  // 2. Colab GPU + CU (clickable jump)
  const cb = colabCtx.data;
  const st = cb?.state || 'stopped';
  const gpuShort = cb?.mode
    ? colabGpuShortLabel(cb.gpuName, (cb.state === 'booting' && !cb.gpuName && (cb.mode === 'flash' || cb.mode === 'muse')) ? null : cb.mode, '')
    : '';
  const colabTone = st === 'running' ? 'is-ok' : (st === 'booting' || colabCtx.powerBusy) ? 'is-warn' : (colabCtx.powerError || cb?.lastError) ? 'is-bad' : '';
  const kpiColab = el('button', `ub-kpi${colabTone ? ` ${colabTone}` : ''}`);
  kpiColab.type = 'button';
  kpiColab.append(
    el('span', 'ub-kpi-label', t('Colab 算力', 'Colab Compute')),
    el('strong', 'ub-kpi-value', typeof cb?.balance === 'number' ? `${fmtNum(cb.balance, 1)} CU` : '—'),
    el('span', 'ub-kpi-sub', st === 'running'
      ? t(`运行中 · ${gpuShort}`, `Running · ${gpuShort}`)
      : st === 'booting'
        ? `${colabStageLabel(cb?.bootStage || 'allocating', lang())} ${colabCtx.bootSec}s`
        : t('休眠 · 点击控制显卡', 'Idle · Click to control')),
  );
  kpiColab.addEventListener('click', () => {
    document.getElementById('ubColabCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  // 3. Google Cloud (Official Billing + BigQuery + GCE)
  const kpiGc = el('div', `ub-kpi${gcloud?.success ? (gcloud.stale ? ' is-warn' : ' is-ok') : ''}`);
  const gcBqHasData = Boolean(
    gcloud?.success
    && gcloud.bqReady
    && gcloud.bqHasData !== false
    && gcloud.netCost !== null
    && gcloud.netCost !== undefined,
  );
  const gcBqAwaitingRows = Boolean(gcloud?.success && gcloud.bqReady && !gcBqHasData);
  const gcVal = gcBqHasData
    ? `$${fmtNum(gcloud.netCost, 2)}`
    : (gcloud?.success && gcloud.remainingCredit != null
      ? `$${fmtNum(gcloud.remainingCredit, 2)}`
      : (gcloud?.success ? t(`${gcloud.activeVms ?? 0} 台 VM`, `${gcloud.activeVms ?? 0} VMs`) : '—'));
  const gcSub = gcBqHasData
    ? (gcloud.todayGrossCost !== null && gcloud.todayGrossCost !== undefined
      ? t(`今日 $${fmtNum(gcloud.todayGrossCost, 2)} · 抵扣 $${fmtNum(gcloud.creditsApplied ?? 0, 2)}`, `Today $${fmtNum(gcloud.todayGrossCost, 2)} · Cred $${fmtNum(gcloud.creditsApplied ?? 0, 2)}`)
      : t(`本月抵扣 $${fmtNum(gcloud.creditsApplied ?? 0, 2)} · ${gcloud.activeVms ?? 0} VMs`, `Credits $${fmtNum(gcloud.creditsApplied ?? 0, 2)} · ${gcloud.activeVms ?? 0} VMs`))
    : (gcloud?.success && gcloud.remainingCredit != null
      ? t(`剩余 ${fmtNum(gcloud.remainingPercent, 1)}% · ${gcloud.activeVms ?? 0} VMs`, `${fmtNum(gcloud.remainingPercent, 1)}% left · ${gcloud.activeVms ?? 0} VMs`)
      : (gcBqAwaitingRows
        ? t('BigQuery 已建表 · 待首条入账', 'BQ ready · Awaiting rows')
        : (gcloud?.success
          ? (gcloud.bqDataset ? t('账单正常 · BigQuery 待首表', 'Billing active · BQ pending') : t('账单正常 · 官方 API', 'Billing active · Official API'))
          : t('未连接账单监控', 'Billing unavailable'))));
  kpiGc.append(
    el('span', 'ub-kpi-label', gcBqHasData ? t('Google Cloud 净应付', 'GCP Month Net') : t('Google Cloud', 'Google Cloud')),
    el('strong', 'ub-kpi-value', gcVal),
    el('span', 'ub-kpi-sub', gcSub),
  );

  // 4. DeepSeek Balance
  const dsPrimary = deepseek?.success && Array.isArray(deepseek.balance_infos)
    ? (deepseek.balance_infos.find((item) => item.currency === 'CNY') || deepseek.balance_infos[0])
    : null;
  const dsSym = dsPrimary?.currency === 'USD' ? '$' : '¥';
  const kpiDs = el('div', `ub-kpi${deepseek?.success ? (deepseek.stale ? ' is-warn' : (deepseek.is_available ? ' is-ok' : ' is-bad')) : ''}`);
  kpiDs.append(
    el('span', 'ub-kpi-label', t('DeepSeek 余额', 'DeepSeek Balance')),
    el('strong', 'ub-kpi-value', dsPrimary ? `${dsSym}${dsPrimary.total_balance}` : '—'),
    el('span', 'ub-kpi-sub', deepseek?.success
      ? (deepseek.stale ? t('缓存余额', 'Cached balance') : (deepseek.is_available ? t('余额可用', 'Available') : t('余额不足', 'Depleted')))
      : t('未配置余额密钥', 'Not configured')),
  );

  strip.append(kpiChannels);
  if (colabCtx.data && colabCtx.data.configured !== false) strip.append(kpiColab);
  if (gcloud && gcloud.configured !== false) strip.append(kpiGc);
  if (deepseek && deepseek.configured !== false) strip.append(kpiDs);
  return strip;
}

function renderOverview() {
  if (!overviewPanel) return;
  syncTabLabels();

  const colabCtx = resolveColabState();
  const platforms = resolvePlatforms();
  const codex = resolveCodexSnapshot();
  const geminiWeb = resolveGeminiWeb();
  const gcloud = overviewData?.gcloud || null;
  const deepseek = overviewData?.deepseek || null;
  const vercel = overviewData?.vercel || platforms.vercel || null;

  const platformCards = [
    buildCodexOverviewCard(codex),
    ...buildAgyFamilyCards(platforms.agy),
    buildGeminiWebCard(geminiWeb),
    buildMuseCard(platforms.muse),
    buildDeepSeekCard(deepseek),
    buildVercelCard(vercel),
  ].filter(Boolean);

  const computeCards = [];
  if (colabCtx.data && colabCtx.data.configured !== false) computeCards.push(buildColabCard(colabCtx));
  if (gcloud && gcloud.configured !== false) computeCards.push(buildGcloudCard(gcloud));

  const channelCount = platformCards.length + computeCards.length;
  let warningCount = 0;
  if (colabCtx.powerError || colabCtx.data?.lastError || colabCtx.data?.stale) warningCount++;
  if (gcloud?.stale || (gcloud && gcloud.configured !== false && !gcloud.success)) warningCount++;
  if (deepseek?.stale || (deepseek && deepseek.configured !== false && (!deepseek.success || !deepseek.is_available))) warningCount++;
  if (vercel?.stale || (vercel && vercel.configured !== false && !vercel.success)) warningCount++;
  if (platforms.agy?.stale) warningCount++;
  if (platforms.muse?.stale) warningCount++;
  if (geminiWeb && geminiWeb.available !== false) {
    const gwCur = clampPct(geminiWeb?.usage?.currentRemainingPercent);
    const gwWk = clampPct(geminiWeb?.usage?.weeklyRemainingPercent);
    if (geminiWebNotice || geminiWeb.needsHumanTakeover || (gwCur !== null && gwCur <= 0) || (gwWk !== null && gwWk <= 0)) {
      warningCount++;
    }
  }

  if (tabOverviewBadge) {
    tabOverviewBadge.textContent = channelCount > 0 ? String(channelCount) : '';
  }

  const root = document.createDocumentFragment();
  const section = el('section', 'ub-panel');
  section.id = 'multiPlatformUsageSection';

  if (channelCount > 0) {
    section.append(buildHeroStrip({ colabCtx, gcloud, deepseek, channelCount, warningCount }));
  }

  if (computeCards.length) {
    const zone = el('div', 'ub-zone');
    const zHead = el('div', 'ub-zone-head');
    zHead.append(
      el('h3', 'ub-zone-title', t('GPU 算力与云资源', 'Compute & Cloud Resources')),
      el('span', 'ub-zone-hint', t('Colab 显卡电源与官方 GCP 账单监控', 'Colab GPU controls & official GCP billing')),
    );
    const grid = el('div', 'ub-bento-2');
    for (const c of computeCards) grid.append(c);
    zone.append(zHead, grid);
    section.append(zone);
  }

  if (platformCards.length) {
    const zone = el('div', 'ub-zone');
    const zHead = el('div', 'ub-zone-head');
    zHead.append(
      el('h3', 'ub-zone-title', t('AI 平台实时额度与余额', 'AI Platforms & Balances')),
      el('span', 'ub-zone-hint', t('进度条统一表示当前剩余额度', 'Bars indicate remaining quota')),
    );
    const grid = el('div', 'ub-bento-2 is-equal');
    for (const c of platformCards) grid.append(c);
    zone.append(zHead, grid);
    section.append(zone);
  }

  if (!channelCount) {
    section.append(el('div', 'account-usage-empty', overviewLoading
      ? t('正在读取全渠道额度与计费数据…', 'Loading multi-channel quota and billing data…')
      : t('暂无可显示的渠道监控数据', 'No channel usage data available yet')));
  }

  root.append(section);
  overviewPanel.replaceChildren(root);
}

async function loadBillingOverview(force = false) {
  if (overviewInFlight && !force) return overviewInFlight;
  overviewLoading = true;
  refreshBtn?.classList.add('is-loading');
  const task = (async () => {
    try {
      const resp = await fetch(force ? '/api/billing-overview?refresh=1' : '/api/billing-overview', {
        cache: 'no-store',
        signal: AbortSignal.timeout(16_000),
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => null);
        if (data && typeof data === 'object') {
          overviewData = data;
          if (data.platforms && typeof data.platforms === 'object') {
            window.dispatchEvent(new CustomEvent('cweb:external-auth-updated', { detail: { usage: data.platforms } }));
          }
          if (data.colab) {
            window.dispatchEvent(new CustomEvent('cweb:colab-status', { detail: data.colab }));
          }
          if (data.geminiWeb && typeof data.geminiWeb === 'object') {
            latestGeminiWeb = data.geminiWeb;
            window.dispatchEvent(new CustomEvent('cweb:gemini-usage-updated', { detail: data.geminiWeb }));
          }
        }
      }
    } catch {
      // Keep cached overview or fallback to global platform/colab state.
    } finally {
      overviewLoading = false;
      refreshBtn?.classList.remove('is-loading');
      renderOverview();
    }
  })();
  overviewInFlight = task;
  try {
    await task;
  } finally {
    if (overviewInFlight === task) overviewInFlight = null;
  }
}

function wireBillingHub() {
  tabOverview?.addEventListener('click', () => setActiveTab('overview'));
  tabCodex?.addEventListener('click', () => setActiveTab('codex'));

  const tablist = document.querySelector('.ub-tabs');
  tablist?.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      setActiveTab(activeTab === 'overview' ? 'codex' : 'overview', { focus: true });
    }
  });

  window.addEventListener('cweb:open-usage', (event) => {
    const requested = event?.detail?.tab;
    setActiveTab(requested === 'codex' ? 'codex' : 'overview');
    renderOverview();
    void loadBillingOverview(true);
    void window.__cwebColabControl?.refresh?.();
  });

  window.addEventListener('cweb:account-usage-rendered', (event) => {
    if (event?.detail?.data) lastAccountData = event.detail.data;
    renderOverview();
    if (event?.detail?.force && !overviewInFlight) {
      void loadBillingOverview(true);
    }
  });

  window.addEventListener('cweb:platform-usage', () => {
    if (isModalOpen()) renderOverview();
  });

  window.addEventListener('cweb:colab-updated', () => {
    if (isModalOpen()) renderOverview();
  });

  window.addEventListener('cweb:gemini-usage-updated', (event) => {
    const detail = event?.detail;
    if (detail && typeof detail === 'object') {
      latestGeminiWeb = detail;
      if (overviewData && typeof overviewData === 'object') {
        overviewData = { ...overviewData, geminiWeb: detail };
      }
      if (detail.ok && detail.usage) geminiWebNotice = '';
      if (isModalOpen()) renderOverview();
    }
  });

  refreshBtn?.addEventListener('click', () => {
    void loadBillingOverview(true);
    void window.__cwebColabControl?.refresh?.();
  });

  document.getElementById('langToggle')?.addEventListener('click', () => {
    setTimeout(() => {
      syncTabLabels();
      if (isModalOpen()) renderOverview();
    });
  });

  // Live 1s UI tick while modal is open so Colab boot/auto-stop timers stay silky smooth
  setInterval(() => {
    if (!isModalOpen() || activeTab !== 'overview') return;
    const cb = resolveColabState().data;
    if (cb && (cb.state === 'booting' || cb.state === 'running')) {
      renderOverview();
    }
  }, 1000);

  syncTabLabels();
}

wireBillingHub();
