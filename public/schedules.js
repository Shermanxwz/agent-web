import { laneLabel } from './gemini-channels.js';
import { dotsSubscriptions } from './dots-binding.js';
import { companions, companionKeyForModel, companionOrder } from './companion-identity.js';

const panel = document.getElementById('schedulePanel');
const content = document.getElementById('scheduleContent');
const titleNode = document.getElementById('scheduleTitle');
const summary = document.getElementById('scheduleSummary');
const newButton = document.getElementById('newSchedule');
const errorBox = document.getElementById('scheduleError');
const openButton = document.getElementById('openSchedules');
const closeButton = document.getElementById('closeSchedules');
const backButton = button('', list, 'schedule-back');
backButton.hidden = true;
backButton.append(svgIcon('M12.5 5 7.5 10l5 5', 'sched-chevron'));
titleNode.parentElement.before(backButton);
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const t = (zh, en) => document.documentElement.lang.startsWith('en') ? en : zh;
const api = (path, options) => window.__cwebAppBridge.api('/api/schedules' + path, options);

let readSequence = 0, projects = [], selectedProject, modelUpdates;
let screen, timer, revision = 0, writable = false, snapshot = '', acting = false;
const liveCompanions = Object.fromEntries(companionOrder.map(key => [key, null]));
let liveCatalog = [], engineFilter = 'all', listData, lastListPosition, pausedExpanded = false;
const HISTORY_PAGE_SIZE = 6;
let historyPage = 1, historyRuns = [], historyJob = null;

const COMPANION_UI = {
  dots: {
    prefix: 'dots:',
    notifPrefix: 'dots:',
    workspaceId: 'dotsWorkspace',
    threadsApi: '/api/dots/threads',
    defaultLabel: () => 'OpenAI Dots',
    createPlaceholder: () => t('新建 Dots 专属话题，如：每日邮件巡检', 'New Dots thread title…'),
    groupLabel: () => t('OpenAI Dots 话题（实时）', 'OpenAI Dots Threads (Live)'),
    openReceiptLabel: () => t('在 Dots 中打开回执', 'Open in Dots'),
    openPanelLabel: () => t('去 Dots 重连', 'Open Dots'),
    quotaNote: () => t('使用 Dots 每日独立额度', 'Uses the Dots daily quota'),
  },
  muse: {
    prefix: 'muse:',
    notifPrefix: 'jarvis:',
    workspaceId: 'jarvisWorkspace',
    threadsApi: '/api/muse/threads',
    defaultLabel: () => 'Muse (Meta)',
    createPlaceholder: () => t('新建 Muse 专属话题，如：代码巡检日报', 'New Muse thread title…'),
    groupLabel: () => t('Meta Muse 话题（实时）', 'Meta Muse Threads (Live)'),
    openReceiptLabel: () => t('在 Muse 中打开回执', 'Open in Muse'),
    openPanelLabel: () => t('打开 Muse 面板', 'Open Muse'),
    quotaNote: () => t('使用 Muse 独立额度', 'Uses Muse quota'),
  },
  gemini: {
    prefix: 'gemini:',
    notifPrefix: 'gemini:',
    workspaceId: 'geminiWorkspace',
    threadsApi: '/api/gemini/threads',
    defaultLabel: () => 'Google Gemini',
    createPlaceholder: () => t('新建共享话题，独立会话请在 Gemini 面板创建', 'New shared topic. For independent chats use Gemini.'),
    groupLabel: () => t('Google Gemini 话题（实时）', 'Google Gemini Threads (Live)'),
    openReceiptLabel: () => t('在 Gemini 中打开回执', 'Open in Gemini'),
    openPanelLabel: () => t('打开 Gemini 面板', 'Open Gemini'),
    quotaNote: () => t('使用 Gemini 网页端额度', 'Uses Gemini web quota'),
  },
};

function companionKeyForThread(threadId) {
  const id = String(threadId || '');
  return companionOrder.find(key => {
    const ui = COMPANION_UI[key];
    return id.startsWith(ui.prefix) || id.startsWith(ui.notifPrefix);
  }) || '';
}

function companionRawThreadId(threadId) {
  const id = String(threadId || '');
  const idx = id.indexOf(':');
  return idx >= 0 ? id.slice(idx + 1) : id;
}

// A running gateway may still include old logos. Resolve companion identity
// from its model/engine and leave other engines' catalog icons untouched.
function syncCatalog(payload) {
  if (!Array.isArray(payload.catalog)) return;
  liveCatalog = payload.catalog.map(group => {
    const key = Object.hasOwn(companions, group.engine) ? group.engine : companionKeyForModel(group.models?.[0]?.id);
    return key ? { ...group, icon: companions[key].avatar } : group;
  });
}

function syncLiveCompanions(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.companions && typeof payload.companions === 'object') {
    for (const k of companionOrder) {
      if (Object.hasOwn(payload.companions, k)) liveCompanions[k] = payload.companions[k] || null;
    }
  }
  if (payload.dots !== undefined && (!payload.companion || payload.companion === 'dots')) liveCompanions.dots = payload.dots || null;
  if (payload.companion && payload.companionMeta !== undefined && Object.hasOwn(liveCompanions, payload.companion)) {
    liveCompanions[payload.companion] = payload.companionMeta || null;
  }
}
let viewedJob = null, confirmingDelete = false, openPickerClose = null;

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function svgIcon(pathD, cls = 'sched-chevron') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 20 20');
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  if (cls) s.setAttribute('class', cls);
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', pathD);
  s.append(p);
  return s;
}

function button(text, fn, cls = 'secondary-button') {
  const b = el('button', text, cls);
  b.type = 'button';
  b.addEventListener('click', fn);
  return b;
}

function closeActivePicker() {
  if (typeof openPickerClose === 'function') {
    const fn = openPickerClose;
    openPickerClose = null;
    fn();
  }
}

function heading(title, mode) {
  closeActivePicker();
  modelUpdates?.abort();
  screen = mode;
  revision++;
  snapshot = '';
  panel.dataset.view = mode;
  backButton.hidden = mode === 'list';
  backButton.title = t('所有任务', 'All tasks');
  backButton.setAttribute('aria-label', backButton.title);
  titleNode.textContent = title;
  summary.replaceChildren();
  newButton.hidden = true;
  content.scrollTop = 0;
  if (panel.open) titleNode.focus({ preventScroll: true });
  closeButton.setAttribute('aria-label', t('关闭', 'Close'));
  content.replaceChildren();
  errorBox.hidden = true;
}

function error(e) {
  errorBox.textContent = e?.message || String(e || t('操作失败', 'Request failed'));
  errorBox.hidden = false;
}

function date(ms, zone) {
  if (!ms) return '—';
  try {
    return new Intl.DateTimeFormat(document.documentElement.lang || 'zh-CN', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: zone || localZone,
    }).format(ms);
  } catch {
    return new Date(ms).toLocaleString();
  }
}

function shortDateTime(ms, zone) {
  if (!ms) return '—';
  try {
    return new Intl.DateTimeFormat(document.documentElement.lang || 'zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: zone || localZone,
    }).format(ms);
  } catch {
    return new Date(ms).toLocaleString();
  }
}

function relativeTime(ms) {
  if (!ms) return '';
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  const mins = Math.round(abs / 60000);
  if (abs < 60_000) return diff >= 0 ? t('不到 1 分钟后', 'in <1m') : t('刚刚', 'just now');
  if (mins < 60) return diff >= 0 ? t(`${mins} 分钟后`, `in ${mins}m`) : t(`${mins} 分钟前`, `${mins}m ago`);
  const hours = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hours < 24) {
    const str = remM ? t(`${hours} 小时 ${remM} 分`, `${hours}h ${remM}m`) : t(`${hours} 小时`, `${hours}h`);
    return diff >= 0 ? t(`${str}后`, `in ${str}`) : t(`${str}前`, `${str} ago`);
  }
  const days = Math.floor(hours / 24);
  return diff >= 0 ? t(`${days} 天后`, `in ${days}d`) : t(`${days} 天前`, `${days}d ago`);
}

function formatDuration(started, finished) {
  if (!started) return '';
  const end = finished || Date.now();
  const sec = Math.max(0, Math.round((end - started) / 1000));
  if (sec < 60) return t(`${sec} 秒`, `${sec}s`);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s ? t(`${m} 分 ${s} 秒`, `${m}m ${s}s`) : t(`${m} 分钟`, `${m}m`);
  const h = Math.floor(m / 60);
  return t(`${h} 小时 ${m % 60} 分`, `${h}h ${m % 60}m`);
}

const weekdays = () => t('周日 周一 周二 周三 周四 周五 周六', 'Sun Mon Tue Wed Thu Fri Sat').split(' ');
const shortWeekdays = () => t('日 一 二 三 四 五 六', 'S M T W T F S').split(' ');

function rule(job) {
  if (job.kind === 'once') return t('仅一次', 'Once');
  const match = /^(\d+) (\d+) (\*|\d+) \* (\*|[0-6]|1-5)$/.exec(job.cron || '');
  if (!match) return job.cron || '';
  const [, minute, hour, day, weekday] = match;
  const clock = hour.padStart(2, '0') + ':' + minute.padStart(2, '0');
  if (day !== '*') {
    if (weekday !== '*') return job.cron;
    return t(`每月 ${Number(day)} 日`, `Monthly on day ${Number(day)}`) + ' ' + clock;
  }
  const label = weekday === '*' ? t('每天', 'Daily') : weekday === '1-5' ? t('周一至周五', 'Mon–Fri') : weekdays()[Number(weekday)];
  return label + ' ' + clock;
}

function status(s) {
  return ({
    starting: t('正在派发', 'Dispatching'),
    running: t('运行中', 'Running'),
    completed: t('已完成', 'Completed'),
    skipped: t('目标忙，已跳过', 'Skipped · busy'),
    unknown: t('结果待核对', 'Unconfirmed'),
    failed: t('失败', 'Failed'),
    interrupted: t('已中断', 'Interrupted'),
    canceled: t('已取消', 'Canceled'),
    cancelled: t('已取消', 'Canceled'),
    aborted: t('已中止', 'Aborted'),
    stopped: t('已停止', 'Stopped'),
  })[s] || s;
}

function stateLabel(job) {
  if (job.last && ['starting', 'running'].includes(job.last.status)) return status(job.last.status);
  if (job.enabled) return t('已启用', 'Enabled');
  return job.kind === 'once' && job.last ? t('已结束', 'Finished') : t('已暂停', 'Paused');
}

function stateKind(job) {
  if (job.last && ['starting', 'running'].includes(job.last.status)) return job.last.status;
  return job.enabled ? 'enabled' : 'paused';
}

function badge(label, kind, { dot = false, pulse = false } = {}) {
  const b = el('span', undefined, 'schedule-state');
  b.dataset.kind = kind;
  if (dot) {
    const tone = (kind === 'enabled' || kind === 'completed' || kind === 'ok')
      ? 'ok'
      : (kind === 'failed' || kind === 'bad')
        ? 'bad'
        : (kind === 'running' || kind === 'starting' || kind === 'unknown' || kind === 'warn')
          ? 'warn'
          : '';
    const d = el('span', undefined, 'sched-dot' + (pulse ? ' pulse' : ''));
    if (tone) d.dataset.tone = tone;
    b.append(d);
  }
  b.append(document.createTextNode(label));
  return b;
}

function engineInfoForModel(modelId) {
  const id = String(modelId || '');
  for (const g of liveCatalog) {
    const found = (g.models || []).find((m) => m.id === id);
    if (found) return { group: g, model: found };
  }
  const cKey = companionKeyForModel(id);
  if (cKey) {
    const ui = COMPANION_UI[cKey];
    const meta = liveCompanions[cKey];
    const name = meta?.profile?.name || ui.defaultLabel();
    return {
      group: { engine: cKey, companion: true, label: name, icon: companions[cKey].avatar, ready: Boolean(meta?.online), tone: meta?.online ? 'ok' : 'bad' },
      model: { id, label: name, shortLabel: name, ready: Boolean(meta?.online), tone: meta?.online ? 'ok' : 'bad' },
    };
  }
  const [engine, label, icon] = id.startsWith('agy/') ? ['agy', 'Google Antigravity', 'antigravity']
    : id.startsWith('custom/') ? ['custom', t('自定义服务商', 'Custom Providers'), 'deepseek']
    : id.startsWith('dsh/') ? ['dsh', 'DeepSeek', 'deepseek']
    : ['codex', 'OpenAI Codex', 'codex'];
  return {
    group: { engine, label, icon: '/platform-icons/' + icon + '.svg', ready: false, tone: 'warn' },
    model: { id, label: id, shortLabel: id, ready: false, missing: true },
  };
}

function makePlatformIcon(src, lg = false) {
  const img = document.createElement('img');
  img.src = src || '/platform-icons/codex.svg';
  img.alt = '';
  img.className = lg ? 'sched-icon lg' : 'sched-icon';
  if (Object.values(companions).some(item => item.avatar === src)) img.classList.add('is-companion-avatar');
  return img;
}

function notifThreadForTarget(threadId) {
  const cKey = companionKeyForThread(threadId);
  if (!cKey) return threadId;
  return `${COMPANION_UI[cKey].notifPrefix}${companionRawThreadId(threadId) || 'main'}`;
}

function conversationUrl(job, threadId) {
  const url = new URL('/', location.origin);
  if (job.scope) url.searchParams.set('collection', job.scope);
  url.searchParams.set('notificationThread', notifThreadForTarget(threadId));
  return url.href;
}

function openConversationTarget(event, job, threadId) {
  if (!threadId) return;
  const cKey = companionKeyForThread(threadId);
  if (cKey) {
    event.preventDefault();
    panel.close();
    const notifTarget = notifThreadForTarget(threadId);
    window.dispatchEvent(new CustomEvent('cweb:notification-open', { detail: { thread: notifTarget } }));
    const url = conversationUrl(job, threadId);
    setTimeout(() => {
      const ws = document.getElementById(COMPANION_UI[cKey].workspaceId);
      if (ws && (ws.hidden || ws.classList.contains('hidden'))) location.href = url;
    }, 150);
  }
}

function conversationName(job) {
  const id = String(job.targetThreadId || '');
  const cKey = companionKeyForThread(id);
  const shortId = cKey ? companionRawThreadId(id) : id.slice(0, 12);
  return job.targetThreadTitle ? `${job.targetThreadTitle} · ${shortId}` : id;
}

function currentConversation() {
  const state = window.__cwebAppBridge.getState?.();
  const thread = state?.currentThread;
  if (!thread?.id || state.homeView || state.composerSelectionPending || state.collectionStopped
    || thread.archived || (thread.status?.type || thread.status) === 'archived') return null;
  return thread;
}

function companionStatusSummary(key, meta) {
  const ui = COMPANION_UI[key];
  const label = meta?.profile?.name || ui?.defaultLabel?.() || key;
  if (!meta || !meta.enabled) {
    return { tone: 'bad', label: t('未启用', 'Disabled'), detail: t(`未配置 ${label}。`, `${label} is not configured.`) };
  }
  if (key === 'dots') {
    if (!meta.online) {
      return {
        tone: 'bad',
        label: t('离线 · 无活跃订阅', 'Offline · no subscription'),
        detail: t('MCP Events 订阅未建立或已过期，请先打开 Dots 面板重连，否则定时任务到点无法投递。', 'No active MCP Events subscription. Reconnect in Dots so scheduled runs can deliver.'),
      };
    }
    const expMs = meta.refreshBefore ? Date.parse(meta.refreshBefore) : 0;
    const hrsLeft = expMs ? Math.round((expMs - Date.now()) / 3600000) : null;
    const expiring = hrsLeft !== null && hrsLeft <= 3;
    const parts = [];
    if (meta.activeSubscriptions != null) parts.push(t(`${meta.activeSubscriptions} 个活跃订阅`, `${meta.activeSubscriptions} active subscription(s)`));
    if (expMs) parts.push(t(`续订截止 ${shortDateTime(expMs, localZone)}`, `refresh before ${shortDateTime(expMs, localZone)}`));
    if (meta.lastDeliveredAt) parts.push(t(`最近投递 ${relativeTime(Date.parse(meta.lastDeliveredAt))}`, `last delivery ${relativeTime(Date.parse(meta.lastDeliveredAt))}`));
    if (meta.failureCount > 0) parts.push(t(`异常计数 ${meta.failureCount}`, `failures ${meta.failureCount}`));
    return {
      tone: expiring ? 'warn' : 'ok',
      label: expiring ? t('在线 · 即将到期', 'Online · expiring soon') : t('在线 · 实时就绪', 'Online · ready'),
      detail: parts.join(' · '),
    };
  }
  if (key === 'muse') {
    if (!meta.online) {
      return {
        tone: 'bad',
        label: t('离线 · 门铃未在线', 'Offline · doorbell idle'),
        detail: t('Muse 门铃当前无活跃轮询，请先确认 Muse 会话在线后再执行定时任务。', 'Muse doorbell has no active poller. Confirm Muse is online before scheduled runs.'),
      };
    }
    const parts = [];
    if (meta.usage?.weeklyRemainingPercent !== null && meta.usage?.weeklyRemainingPercent !== undefined) {
      parts.push(t(`周额度剩余 ${meta.usage.weeklyRemainingPercent}%`, `${meta.usage.weeklyRemainingPercent}% weekly quota left`));
    }
    if (meta.usage?.additionalTokensLeft) {
      parts.push(t(`额外额度 ${meta.usage.additionalTokensLeft}`, `${meta.usage.additionalTokensLeft} extra`));
    }
    if (meta.lastPollAt) parts.push(t(`门铃心跳 ${relativeTime(Date.parse(meta.lastPollAt))}`, `polled ${relativeTime(Date.parse(meta.lastPollAt))}`));
    if (!parts.length) parts.push(t('官方门铃通道实时就绪', 'Official doorbell ready'));
    return {
      tone: 'ok',
      label: t('在线 · 门铃就绪', 'Online · doorbell ready'),
      detail: parts.join(' · '),
    };
  }
  if (key === 'gemini') {
    if (!meta.online) {
      return {
        tone: 'bad',
        label: t('离线 · 信标异常', 'Offline · beacon unavailable'),
        detail: meta.lastError
          ? t(`唤醒信标最近报错：${meta.lastError}`, `Beacon error: ${meta.lastError}`)
          : t('尚未配置 Gemini 唤醒信标，请先在 Gemini 面板完成配置。', 'Gemini wake beacon is not configured.'),
      };
    }
    const parts = [];
    if (meta.providerLabel) parts.push(t(`信标 ${meta.providerLabel}`, `via ${meta.providerLabel}`));
    if (meta.lastPullAt) parts.push(t(`最近拉取 ${relativeTime(Date.parse(meta.lastPullAt))}`, `last pull ${relativeTime(Date.parse(meta.lastPullAt))}`));
    else if (meta.lastSentAt) parts.push(t(`最近唤醒 ${relativeTime(Date.parse(meta.lastSentAt))}`, `last wake ${relativeTime(Date.parse(meta.lastSentAt))}`));
    if (meta.failCount > 0) parts.push(t(`历史失败 ${meta.failCount}`, `fails ${meta.failCount}`));
    if (!parts.length) parts.push(t('唤醒信标配置就绪', 'Wake beacon ready'));
    return {
      tone: 'ok',
      label: t('在线 · 信标就绪', 'Online · beacon ready'),
      detail: parts.join(' · '),
    };
  }
  return { tone: meta.online ? 'ok' : 'bad', label: meta.online ? t('在线', 'Online') : t('离线', 'Offline'), detail: '' };
}

function setting(label, node, rightHint = '') {
  const field = el('div', undefined, 'schedule-field');
  const head = el('span');
  head.append(el('span', label));
  if (rightHint) head.append(el('small', rightHint));
  const control = node.querySelector('.sched-picker-trigger') || node;
  if (control.matches('input, textarea, select, button')) control.setAttribute('aria-label', label);
  else if (control.classList.contains('sched-segmented')) {
    control.setAttribute('role', 'group');
    control.setAttribute('aria-label', label);
  }
  field.append(head, node);
  return field;
}

function input(type, value) {
  const n = el('input');
  n.type = type;
  n.value = value;
  n.required = true;
  return n;
}

function isSheet() {
  return getComputedStyle(panel).getPropertyValue('--sheet').trim() === '1';
}

function createPicker({
  placeholder = t('请选择', 'Select…'),
  sheetTitle = '',
  searchable = true,
  searchPlaceholder = t('搜索…', 'Filter…'),
  emptyText = t('暂无可选项', 'No options'),
  onSelect,
  renderFooter = null,
} = {}) {
  const root = el('div', undefined, 'sched-picker');
  const trigger = el('button', undefined, 'sched-picker-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-label', sheetTitle || placeholder);
  trigger.setAttribute('aria-expanded', 'false');

  const valWrap = el('span', undefined, 'sched-picker-val');
  const rightWrap = el('span', undefined, 'sched-picker-right');
  const chev = svgIcon('M5 7.5 10 12.5l5-5', 'sched-chevron');
  rightWrap.append(chev);
  trigger.append(valWrap, rightWrap);

  const backdrop = el('div', undefined, 'sched-picker-backdrop');
  backdrop.hidden = true;
  backdrop.addEventListener('click', () => close());

  const menu = el('div', undefined, 'sched-picker-menu');
  menu.hidden = true;
  menu.setAttribute('aria-label', sheetTitle || placeholder);
  menu.setAttribute('role', 'group');

  const sheetHead = el('div', undefined, 'sched-picker-sheet-head');
  sheetHead.append(el('span', sheetTitle || placeholder));
  const sheetClose = el('button', '×', 'sched-picker-sheet-close');
  sheetClose.type = 'button';
  sheetClose.setAttribute('aria-label', t('关闭', 'Close'));
  sheetClose.addEventListener('click', () => close());
  sheetHead.append(sheetClose);
  menu.append(sheetHead);

  let searchInput = null;
  if (searchable) {
    const sBox = el('div', undefined, 'sched-picker-search');
    searchInput = el('input');
    searchInput.type = 'search';
    searchInput.placeholder = searchPlaceholder;
    searchInput.setAttribute('aria-label', searchPlaceholder);
    searchInput.addEventListener('input', () => { renderList(); positionMenu(); });
    sBox.append(searchInput);
    menu.append(sBox);
  }

  const listEl = el('div', undefined, 'sched-picker-list');
  listEl.setAttribute('role', 'listbox');
  listEl.setAttribute('aria-label', sheetTitle || placeholder);
  menu.append(listEl);

  let footEl = null;
  if (renderFooter) {
    footEl = el('div', undefined, 'sched-picker-foot');
    menu.append(footEl);
  }

  root.append(trigger);

  let groups = [];
  let selectedValue = '';
  let isOpen = false;

  function positionMenu() {
    if (isSheet()) {
      menu.style.top = '';
      menu.style.bottom = '';
      menu.style.left = '';
      menu.style.width = '';
      menu.style.maxHeight = '';
      return;
    }
    const r = trigger.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop || 0;
    const bottom = top + (viewport?.height || window.innerHeight);
    const margin = parseFloat(getComputedStyle(listEl).paddingTop);
    const below = bottom - r.bottom - margin * 2;
    const above = r.top - top - margin * 2;
    const openUp = above > below;
    const edge = openUp ? r.top - margin : r.bottom + margin;
    menu.style.width = r.width + 'px';
    menu.style.left = r.left + 'px';
    menu.style.maxHeight = '';
    const limit = Math.min(parseFloat(getComputedStyle(menu).maxHeight), Math.max(above, below));
    menu.style.maxHeight = Math.max(0, limit) + 'px';
    menu.style.top = (openUp ? edge - menu.offsetHeight : edge) + 'px';
  }

  function findOption(val) {
    for (const g of groups) {
      for (const opt of (g.options || [])) {
        if (opt.value === val) return { group: g, opt };
      }
    }
    return null;
  }

  function renderTrigger() {
    valWrap.replaceChildren();
    rightWrap.replaceChildren();
    trigger.value = selectedValue;
    const hit = findOption(selectedValue);
    if (!hit) {
      valWrap.append(el('span', placeholder, 'sched-picker-label'));
      rightWrap.append(chev);
      return;
    }
    const { group, opt } = hit;
    if (opt.icon || group.icon) valWrap.append(makePlatformIcon(opt.icon || group.icon));
    else if (opt.tone) {
      const d = el('span', undefined, 'sched-dot' + (opt.pulse ? ' pulse' : ''));
      d.dataset.tone = opt.tone;
      valWrap.append(d);
    }
    const copy = el('span', undefined, 'sched-picker-copy');
    copy.append(el('span', opt.label, 'sched-picker-label'));
    if (opt.sub) copy.append(el('span', opt.sub, 'sched-picker-sub'));
    valWrap.append(copy);
    if (opt.badge) rightWrap.append(badge(opt.badge, opt.badgeKind || opt.tone || '', { dot: Boolean(opt.tone), pulse: Boolean(opt.pulse) }));
    rightWrap.append(chev);
  }

  function renderList() {
    const focusedValue = listEl.contains(document.activeElement) ? document.activeElement.value : null;
    listEl.replaceChildren();
    const q = (searchInput?.value || '').trim().toLowerCase();
    let totalRendered = 0;

    for (const g of groups) {
      const matched = (g.options || []).filter((o) => {
        if (!q) return true;
        const hay = `${g.label || ''} ${o.label || ''} ${o.sub || ''} ${o.desc || ''} ${o.value || ''}`.toLowerCase();
        return hay.includes(q);
      });
      if (!matched.length) continue;

      if (g.label) {
        const gh = el('div', undefined, 'sched-picker-group');
        const gl = el('span', undefined, 'sched-picker-group-left');
        if (g.icon) gl.append(makePlatformIcon(g.icon));
        gl.append(document.createTextNode(g.label));
        gh.append(gl);
        if (g.badge) gh.append(badge(g.badge, g.tone || '', { dot: Boolean(g.tone) }));
        listEl.append(gh);
      }

      for (const opt of matched) {
        totalRendered++;
        const btn = el('button', undefined, 'sched-picker-opt' + (opt.value === selectedValue ? ' selected' : ''));
        btn.type = 'button';
        btn.value = opt.value;
        btn.setAttribute('role', 'option');
        if (opt.icon && !g.icon) btn.append(makePlatformIcon(opt.icon));
        btn.setAttribute('aria-selected', String(opt.value === selectedValue));
        const copy = el('span', undefined, 'sched-picker-opt-copy');
        copy.append(el('span', opt.label, 'sched-picker-opt-title'));
        if (opt.desc || opt.sub) copy.append(el('span', opt.desc || opt.sub, 'sched-picker-opt-desc'));
        const right = el('span', undefined, 'sched-picker-opt-right');
        if (opt.badge) right.append(badge(opt.badge, opt.badgeKind || opt.tone || '', { dot: Boolean(opt.tone), pulse: Boolean(opt.pulse) }));
        if (opt.value === selectedValue) right.append(svgIcon('M4.5 10.5 8.2 14.2 15.5 6.8', 'sched-check'));
        btn.append(copy, right);
        btn.addEventListener('click', () => {
          selectedValue = opt.value;
          renderTrigger();
          close();
          onSelect?.(opt.value, opt, g);
        });
        listEl.append(btn);
      }
    }

    if (focusedValue !== null) {
      const focused = [...listEl.querySelectorAll('[role="option"]')].find(n => n.value === focusedValue);
      (focused || searchInput || sheetClose).focus({ preventScroll: true });
    }
    if (!totalRendered) {
      listEl.append(el('div', q ? t('没有匹配项', 'No matches') : emptyText, 'sched-picker-empty'));
    }
    if (footEl && renderFooter) {
      footEl.replaceChildren();
      renderFooter(footEl, { close, setValue, setGroups });
      footEl.hidden = !footEl.childNodes.length;
    }
  }

  function onDocKeyDown(e) {
    if (e.isComposing) return;
    if (e.key === 'Tab') {
      const controls = [...menu.querySelectorAll('input, button:not(:disabled)')].filter(n => n.getClientRects().length);
      const edge = e.shiftKey ? controls[0] : controls.at(-1);
      if (e.target === edge || !menu.contains(e.target)) {
        e.preventDefault();
        (e.shiftKey ? controls.at(-1) : controls[0])?.focus();
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    const options = [...listEl.querySelectorAll('[role="option"]')];
    if (!options.length || (e.target !== searchInput && !options.includes(e.target))) return;
    if (e.key === 'Enter' && e.target === searchInput) {
      e.preventDefault();
      options[0].click();
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const index = options.indexOf(e.target);
      const next = e.key === 'ArrowDown' ? index + 1 : index - 1;
      options[next]?.focus();
      if (next < 0) (index === 0 && searchInput ? searchInput : options.at(-1)).focus();
    }
  }

  function onReposition() {
    if (isOpen) positionMenu();
  }

  function open() {
    if (trigger.disabled || isOpen) return;
    closeActivePicker();
    isOpen = true;
    root.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    panel.append(backdrop, menu);
    backdrop.hidden = false;
    menu.hidden = false;
    renderList();
    positionMenu();
    openPickerClose = close;
    document.addEventListener('keydown', onDocKeyDown, true);
    window.addEventListener('resize', onReposition);
    content.addEventListener('scroll', onReposition, { passive: true });
    window.visualViewport?.addEventListener('resize', onReposition);
    const selected = listEl.querySelector('[aria-selected="true"]');
    const first = listEl.querySelector('[role="option"]');
    const initial = isSheet() ? (selected || first || sheetClose) : (searchInput || selected || first);
    initial?.focus({ preventScroll: true });
    if (selected) listEl.scrollTop = Math.max(0, selected.offsetTop - listEl.offsetTop - listEl.clientHeight / 2);
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    root.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    backdrop.hidden = true;
    menu.hidden = true;
    backdrop.remove();
    menu.remove();
    if (searchInput) searchInput.value = '';
    document.removeEventListener('keydown', onDocKeyDown, true);
    window.removeEventListener('resize', onReposition);
    window.visualViewport?.removeEventListener('resize', onReposition);
    if (panel.open && trigger.isConnected) trigger.focus({ preventScroll: true });
    content.removeEventListener('scroll', onReposition);
    if (openPickerClose === close) openPickerClose = null;
  }

  trigger.addEventListener('click', () => (isOpen ? close() : open()));

  function setGroups(nextGroups) {
    groups = Array.isArray(nextGroups) ? nextGroups : [];
    renderTrigger();
    if (isOpen) { renderList(); positionMenu(); }
  }

  function setValue(val) {
    selectedValue = String(val || '');
    renderTrigger();
    if (isOpen) { renderList(); positionMenu(); }
  }

  function setDisabled(flag) {
    trigger.disabled = Boolean(flag);
    if (flag) close();
  }

  renderTrigger();
  return { root, trigger, getValue: () => selectedValue, setValue, setGroups, setDisabled, open, close };
}

/* ============================================================================
   API Change Helper
   ============================================================================ */
async function requestChange(path, method, body, onSuccess = list) {
  if (acting) return;
  acting = true;
  const here = revision;
  try {
    errorBox.hidden = true;
    const res = await api(path, { method, body: JSON.stringify(body) });
    if (panel.open && revision === here) await onSuccess(res);
  } catch (e) {
    if (panel.open && revision === here) error(e);
  } finally {
    acting = false;
  }
}

// List
function renderSummary(jobs, workspace) {
  const active = jobs.filter(job => job.enabled).length;
  const running = jobs.filter(job => ['running', 'starting'].includes(job.last?.status)).length;
  summary.replaceChildren();
  if (workspace) {
    const scope = el('span', t('项目集合 · ', 'Collection · ') + workspace, 'schedule-scope');
    scope.title = scope.textContent;
    summary.append(scope);
  }
  if (jobs.length) summary.append(el('span', t(`已启用 ${active} / ${jobs.length}`, `${active} of ${jobs.length} enabled`)));
  if (running) summary.append(el('span', t(`${running} 个运行中`, `${running} running`), 'sched-live-note'));
  if (!writable) summary.append(el('span', t('只读', 'Read only')));
  newButton.hidden = !writable;
  newButton.textContent = t('＋ 新建任务', '＋ New task');
}

function dotsHidden() {
  return dotsSubscriptions ? !dotsSubscriptions.bound : liveCompanions.dots?.activeSubscriptions === 0;
}

window.addEventListener('cweb:dots-binding', ({ detail }) => {
  if (detail.availabilityChanged && panel.open && screen === 'list') void refreshList(true);
});

function companionStrip() {
  const strip = el('div', undefined, 'sched-companions');
  for (const key of companionOrder) {
    const meta = liveCompanions[key];
    if (!meta?.enabled || (key === 'dots' && dotsHidden())) continue;
    const { name, avatar } = companions[key];
    const cs = companionStatusSummary(key, meta);
    const openLabel = t(`打开 ${name}`, `Open ${name}`);
    const entry = button('', () => {
      panel.close();
      const thread = COMPANION_UI[key].notifPrefix + 'main';
      window.dispatchEvent(new CustomEvent('cweb:notification-open', { detail: { thread } }));
    }, 'sched-companion');
    const remaining = meta.usage?.weeklyRemainingPercent;
    const state = !meta.online ? t('离线', 'Offline') : cs.tone === 'warn' ? t('即将到期', 'Expiring')
      : remaining != null ? t(`周余 ${remaining}%`, `${remaining}% left`) : t('在线', 'Online');
    entry.title = [openLabel, cs.detail].filter(Boolean).join('\n');
    entry.setAttribute('aria-label', `${openLabel} · ${state}`);
    const copy = el('span', undefined, 'sched-companion-copy');
    entry.dataset.focusKey = 'companion:' + key;
    const presence = el('span', undefined, 'sched-presence');
    const dot = el('span', undefined, 'sched-dot');
    dot.dataset.tone = cs.tone;
    presence.append(dot, document.createTextNode(state));
    copy.append(el('strong', name), presence);
    entry.append(makePlatformIcon(avatar), copy, svgIcon('M5 15 15 5M6 5h9v9', 'sched-open-icon'));
    strip.append(entry);
  }
  return strip;
}

function filterBar(buckets, total) {
  const bar = el('div', undefined, 'sched-filter-bar');
  if (buckets.size > 1) {
    const group = el('div', undefined, 'sched-filters');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', t('按执行引擎筛选', 'Filter by engine'));
    const all = { engine: 'all', label: t('全部', 'All'), count: total };
    for (const { engine, label, icon, count } of [all, ...buckets.values()]) {
      const filter = button('', () => {
        if (engineFilter === engine) return;
        const height = panel.offsetHeight;
        panel.style.setProperty('--list-height', height + 'px');
        engineFilter = engine;
        renderListData();
        content.scrollTop = 0;
      }, 'sched-filter-pill');
      filter.dataset.focusKey = 'engine:' + engine;
      filter.setAttribute('aria-pressed', String(engineFilter === engine));
      if (icon) filter.append(makePlatformIcon(icon));
      filter.append(el('span', label), el('span', String(count), 'sched-count'));
      group.append(filter);
    }
    bar.append(group);
  } else if (total) {
    bar.append(el('strong', t(`全部任务 · ${total}`, `All tasks · ${total}`)));
  }
  return bar;
}

function showTimeZone(commonZone) {
  if (commonZone) {
    const zone = el('span', undefined, 'sched-zone');
    zone.append(svgIcon('M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM2 10h16M10 2c-4.5 4-4.5 12 0 16 4.5-4 4.5-12 0-16Z'), document.createTextNode(commonZone));
    zone.title = t('任务时区', 'Task time zone');
    summary.append(zone);
  }
}

function lastRunSummary(last) {
  const line = el('span', undefined, 'sched-last');
  if (!last) {
    line.append(el('span', t('尚未执行', 'No runs yet')));
    return line;
  }
  const running = ['starting', 'running'].includes(last.status);
  const result = el('span', undefined, 'sched-result');
  result.dataset.kind = last.status;
  if (last.status === 'completed') result.append(svgIcon('M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM6.5 10l2.5 2.5 4.5-5'));
  if (!running) result.append(document.createTextNode(t('上次', 'Last run · ') + status(last.status)));
  if (result.childNodes.length) line.append(result);
  const duration = formatDuration(last.started, last.finished);
  if (duration) line.append(el('span', (running ? t('已运行 ', 'Elapsed ') : '') + duration));
  if (last.liveStatusText) line.append(el('span', last.liveStatusText, 'sched-live-note'));
  else if (last.finished) {
    const ago = el('span', relativeTime(last.finished), 'sched-ago');
    line.append(ago);
  }
  return line;
}

function taskRow({ job, group, model }, commonZone) {
  const kind = stateKind(job);
  const row = button('', () => {
    lastListPosition = { scroll: content.scrollTop, focus: row.dataset.focusKey };
    detail(job);
  }, 'schedule-row');
  row.dataset.job = job.id;
  row.dataset.focusKey = 'job:' + job.id;
  const icon = makePlatformIcon(group.icon, true);
  const modelName = model.shortLabel || model.label || group.label || job.model;
  icon.alt = modelName;
  icon.title = modelName;
  const meta = el('span', undefined, 'sched-row-meta');
  const cadence = el('span', undefined, 'sched-rule');
  cadence.append(svgIcon('M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM10 5.5V10l3 1.8'), document.createTextNode([rule(job), !commonZone && job.zone].filter(Boolean).join(' · ')));
  const target = el('span', undefined, 'sched-chip');
  if (!job.targetThreadId) {
    target.textContent = companionKeyForModel(job.model) === 'gemini'
      ? t('共享通道 · 每次新建话题', 'Shared rule · fresh topic') : t('每次新建会话', 'Fresh thread');
  } else if (job.targetThreadExists === false) {
    target.classList.add('is-deleted');
    target.textContent = t('绑定会话已删除 · ', 'Bound deleted · ') + conversationName(job);
  } else {
    const live = liveCompanions[companionKeyForModel(job.model)]?.threads?.find(t => t.id === job.targetThreadId);
    const prefix = live?.channelId ? (live.channelId === 'scheduled' ? t('共享 · ', 'Shared · ') : t('独立 · ', 'Independent · ')) : t('固定 · ', 'Bound · ');
    target.textContent = prefix + conversationName(live?.title ? { ...job, targetThreadTitle: live.title } : job);
  }
  target.title = target.textContent;
  meta.append(cadence);
  if (!group.companion && modelName !== group.label) meta.append(el('span', modelName, 'sched-model-name'));
  meta.append(target);
  const next = el('span', undefined, 'sched-next');
  if (job.next) {
    const time = el('time', shortDateTime(job.next, job.zone));
    time.dateTime = new Date(job.next).toISOString();
    next.append(document.createTextNode(t('下次 ', 'Next ')), time, el('span', relativeTime(job.next)));
  } else {
    next.append(el('span', t('暂无下次执行', 'No upcoming run')));
  }
  const state = badge(stateLabel(job), kind, { dot: true, pulse: kind === 'running' || kind === 'starting' });
  row.append(icon, el('strong', job.name), state, meta, lastRunSummary(job.last), next, svgIcon('M7.5 5 12.5 10l-5 5', 'sched-row-arrow'));
  return row;
}

function renderListData() {
  const { jobs, workspace } = listData;
  const buckets = new Map();
  const items = jobs.map(job => {
    const { group, model } = engineInfoForModel(job.model);
    if (!buckets.has(group.engine)) buckets.set(group.engine, { ...group, count: 0 });
    buckets.get(group.engine).count++;
    return { job, group, model };
  });
  if (buckets.size < 2 || !buckets.has(engineFilter)) engineFilter = 'all';
  const filtered = items.filter(({ group }) => engineFilter === 'all' || group.engine === engineFilter);
  const zones = new Set(filtered.map(({ job }) => job.zone));
  const commonZone = zones.size === 1 ? filtered[0].job.zone : '';
  const position = lastListPosition || { scroll: content.scrollTop, focus: document.activeElement?.dataset.focusKey };
  lastListPosition = null;
  renderSummary(jobs, workspace);
  showTimeZone(commonZone);
  const nodes = [];
  const strip = companionStrip();
  if (strip.childElementCount) nodes.push(strip);
  if (items.length) nodes.push(filterBar(buckets, items.length));
  const isPausedItem = ({ job }) => !job.enabled && !['starting', 'running'].includes(job.last?.status);
  const activeItems = filtered.filter(item => !isPausedItem(item));
  const pausedItems = filtered.filter(isPausedItem);

  const bodyNodes = [];
  if (!filtered.length) {
    const rows = el('div', undefined, 'schedule-rows');
    const empty = el('div', undefined, 'schedule-empty');
    empty.append(svgIcon('M3 5h14v12H3ZM6 3v4M14 3v4M3 9h14M7 13h2', 'sched-empty-icon'));
    empty.append(el('p', writable ? t('这里还没有定时任务。点击右上角新建任务。', 'No scheduled tasks yet. Select New task to get started.') : t('这里还没有定时任务。', 'No scheduled tasks yet.')));
    rows.append(empty);
    bodyNodes.push(rows);
  } else {
    if (activeItems.length) {
      const rows = el('div', undefined, 'schedule-rows');
      for (const item of activeItems) rows.append(taskRow(item, commonZone));
      bodyNodes.push(rows);
    }
    if (pausedItems.length) {
      const group = el('details', undefined, 'sched-paused-group');
      const showPaused = pausedExpanded || activeItems.length === 0;
      group.open = showPaused;
      const sum = el('summary', undefined, 'sched-paused-summary');
      sum.dataset.focusKey = 'paused-toggle';
      const left = el('span', undefined, 'sched-paused-left');
      left.append(
        svgIcon('M7.5 5 12.5 10l-5 5', 'sched-paused-chevron'),
        el('span', t('已暂停', 'Paused'), 'sched-paused-title'),
        el('span', String(pausedItems.length), 'sched-count'),
      );
      const hint = el('span', showPaused ? t('收起', 'Collapse') : t('展开查看', 'Show'), 'sched-paused-hint');
      sum.append(left, hint);
      group.addEventListener('toggle', () => {
        pausedExpanded = group.open;
        hint.textContent = group.open ? t('收起', 'Collapse') : t('展开查看', 'Show');
      });
      const pausedRows = el('div', undefined, 'schedule-rows sched-paused-body');
      for (const item of pausedItems) pausedRows.append(taskRow(item, commonZone));
      group.append(sum, pausedRows);
      bodyNodes.push(group);
    }
  }
  content.replaceChildren(...nodes, ...bodyNodes);
  content.scrollTop = position.scroll;
  if (position.focus) {
    const target = position.focus === 'new' ? newButton : [...content.querySelectorAll('[data-focus-key]')].find(n => n.dataset.focusKey === position.focus);
    target?.focus({ preventScroll: true });
  }
}

async function refreshList(force = false) {
  const here = revision, sequence = ++readSequence;
  try {
    const data = await api('');
    if (!panel.open || revision !== here || sequence !== readSequence || screen !== 'list') return;
    errorBox.hidden = true;
    syncCatalog(data);
    syncLiveCompanions(data);
    writable = Boolean(data.writable);
    projects = data.projects || [];
    selectedProject = data.selectedProject;
    listData = { jobs: Array.isArray(data.jobs) ? data.jobs : [], workspace: data.workspace?.trim() };
    // Update relative times even if the API payload did not change.
    const minute = Math.floor(Date.now() / 60000);
    const availability = companionOrder.map(key => {
      const meta = liveCompanions[key];
      return [meta?.enabled, meta?.online, meta?.refreshBefore, meta?.usage?.weeklyRemainingPercent];
    });
    const engines = liveCatalog.map(({ engine, label, icon, models }) => [engine, label, icon, models]);
    const key = JSON.stringify([listData, engines, availability, writable, minute]);
    const running = listData.jobs.some(job => ['starting', 'running'].includes(job.last?.status));
    if (!force && !running && key === snapshot) return;
    renderListData();
    snapshot = key;
  } catch (e) {
    if (here === revision && sequence === readSequence) {
      if (!snapshot) content.replaceChildren(button(t('重试', 'Retry'), list));
      error(e);
    }
  }
}

function list() {
  heading(t('定时任务', 'Scheduled tasks'), 'list');
  content.append(el('p', t('正在读取实时状态…', 'Loading live state…'), 'schedule-empty'));
  return refreshList(true);
}

/* ============================================================================
   Detail View — Operational Card + Run Now + Collapsible Prompt + Timeline
   ============================================================================ */
function buildHistoryPageItems(current, total) {
  if (total <= 5) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = new Set([1, total, current]);
  if (current - 1 > 1) pages.add(current - 1);
  if (current + 1 < total) pages.add(current + 1);
  if (current <= 2) pages.add(3);
  if (current >= total - 1) pages.add(total - 2);
  const sorted = [...pages].sort((a, b) => a - b);
  const items = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) items.push('…');
    items.push(sorted[i]);
  }
  return items;
}

function renderHistoryPage({ scrollToTop = false } = {}) {
  const rows = content.querySelector('.schedule-runs');
  const pager = content.querySelector('.schedule-pagination');
  const countEl = content.querySelector('.sched-history-count');
  const rangeEl = content.querySelector('.sched-history-range');
  const job = historyJob || viewedJob;
  if (!rows || !job) return;

  const total = historyRuns.length;
  const totalPages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
  if (historyPage > totalPages) historyPage = totalPages;
  if (historyPage < 1) historyPage = 1;

  if (countEl) {
    countEl.textContent = total ? t(`${total} 条`, String(total)) : '';
    countEl.hidden = total === 0;
  }

  rows.replaceChildren();
  if (!total) {
    if (rangeEl) { rangeEl.textContent = ''; rangeEl.hidden = true; }
    if (pager) { pager.replaceChildren(); pager.hidden = true; }
    const hint = writable ? t('尚未执行。可点击上方「立即运行」执行一次。', 'No runs yet. Select Run now to start a run.') : t('尚未执行', 'No runs yet');
    rows.append(el('p', hint, 'schedule-empty'));
    return;
  }

  const startIdx = (historyPage - 1) * HISTORY_PAGE_SIZE;
  const pageRuns = historyRuns.slice(startIdx, startIdx + HISTORY_PAGE_SIZE);
  const endNum = startIdx + pageRuns.length;
  if (rangeEl) {
    rangeEl.textContent = totalPages > 1
      ? t(`第 ${startIdx + 1}–${endNum} 条`, `${startIdx + 1}–${endNum} of ${total}`)
      : '';
    rangeEl.hidden = totalPages <= 1;
  }

  for (const r of pageRuns) {
    const card = el('article', undefined, 'schedule-run');
    const top = el('div', undefined, 'schedule-run-head');
    const timeWrap = el('span', undefined, 'schedule-run-time');
    const { group, model } = engineInfoForModel(r.model || job.model);
    const avatar = makePlatformIcon(group.icon);
    avatar.title = r.model || job.model;
    timeWrap.append(avatar, el('time', date(r.due, job.zone)));
    top.append(timeWrap, badge(status(r.status), r.status));

    const meta = el('div', undefined, 'schedule-run-meta');
    const dur = formatDuration(r.started, r.finished);
    const parts = [
      model.shortLabel || model.id,
      r.started ? t('开始 ', 'Started ') + shortDateTime(r.started, job.zone) : '',
      r.finished ? t('结束 ', 'Ended ') + shortDateTime(r.finished, job.zone) : '',
      dur ? t('耗时 ', 'Duration ') + dur : '',
    ].filter(Boolean);
    for (const p of parts) meta.append(el('span', p));
    card.append(top, meta);

    if (r.liveStatusText) {
      const live = el('p', `${t('实时进度：', 'Live: ')}${r.liveStatusText}`, 'schedule-run-detail');
      card.append(live);
    }
    if (r.detail) {
      const det = el('p', r.detail, 'schedule-run-detail' + (r.status === 'failed' ? ' is-error' : ''));
      card.append(det);
    }
    if (r.thread) {
      if (r.threadExists === false) {
        const deletedBadge = el('span', t('原会话已删除', 'Conversation deleted'), 'schedule-run-deleted');
        deletedBadge.title = `${t('原会话已删除', 'Conversation deleted')} · ${r.thread}`;
        card.append(deletedBadge);
      } else {
        const cKey = companionKeyForThread(r.thread);
        const openLbl = cKey ? COMPANION_UI[cKey].openReceiptLabel() : t('打开执行会话', 'Open conversation');
        const link = el('a', `${openLbl} ↗`, 'schedule-run-link');
        link.href = conversationUrl(job, r.thread);
        link.addEventListener('click', (e) => openConversationTarget(e, job, r.thread));
        card.append(link);
      }
    }
    rows.append(card);
  }

  if (pager) {
    pager.replaceChildren();
    if (totalPages <= 1) {
      pager.hidden = true;
    } else {
      pager.hidden = false;
      const goToPage = (nextPage) => {
        const clamped = Math.max(1, Math.min(totalPages, nextPage));
        if (clamped === historyPage) return;
        historyPage = clamped;
        renderHistoryPage({ scrollToTop: true });
      };

      const prevBtn = el('button', t('‹ 上一页', '‹ Prev'), 'sched-page-btn');
      prevBtn.type = 'button';
      prevBtn.disabled = historyPage <= 1;
      prevBtn.setAttribute('aria-label', t('上一页', 'Previous page'));
      prevBtn.addEventListener('click', () => goToPage(historyPage - 1));

      const numsWrap = el('div', undefined, 'sched-page-numbers');
      for (const item of buildHistoryPageItems(historyPage, totalPages)) {
        if (item === '…') {
          numsWrap.append(el('span', '…', 'sched-page-ellipsis'));
          continue;
        }
        const numBtn = el('button', String(item), 'sched-page-num' + (item === historyPage ? ' is-active' : ''));
        numBtn.type = 'button';
        if (item === historyPage) numBtn.setAttribute('aria-current', 'page');
        numBtn.setAttribute('aria-label', t(`第 ${item} 页`, `Page ${item}`));
        numBtn.addEventListener('click', () => goToPage(item));
        numsWrap.append(numBtn);
      }

      const mobileStatus = el('span', t(`第 ${historyPage} / ${totalPages} 页`, `${historyPage} / ${totalPages}`), 'sched-page-status');

      const nextBtn = el('button', t('下一页 ›', 'Next ›'), 'sched-page-btn');
      nextBtn.type = 'button';
      nextBtn.disabled = historyPage >= totalPages;
      nextBtn.setAttribute('aria-label', t('下一页', 'Next page'));
      nextBtn.addEventListener('click', () => goToPage(historyPage + 1));

      pager.append(prevBtn, numsWrap, mobileStatus, nextBtn);
    }
  }

  if (scrollToTop) {
    const headEl = content.querySelector('.schedule-history-head');
    if (headEl && typeof headEl.scrollIntoView === 'function') {
      headEl.scrollIntoView({ block: 'start' });
    }
  }
}

async function refreshHistory() {
  const here = revision, sequence = ++readSequence, job = viewedJob;
  if (!job) return;
  try {
    const { runs = [], job: current, dots, companions: metadata } = await api('/' + job.id + '/history');
    if (!panel.open || revision !== here || sequence !== readSequence || screen !== 'detail') return;
    errorBox.hidden = true;
    syncLiveCompanions({ dots, companions: metadata });
    const targetExistenceChanged = current
      && Object.prototype.hasOwnProperty.call(current, 'targetThreadExists')
      && current.targetThreadExists !== job.targetThreadExists;
    if (current && !confirmingDelete && (current.rev !== job.rev || current.next !== job.next || current.enabled !== job.enabled || targetExistenceChanged)) {
      return detail({ ...current, last: runs[0] }, { keepPage: true });
    }
    if (current && current.targetThreadId === job.targetThreadId && current.targetThreadTitle !== job.targetThreadTitle) {
      job.targetThreadTitle = current.targetThreadTitle;
      const link = content.querySelector('.sched-target-link');
      if (link) link.textContent = `${t('固定会话 · ', 'Bound · ')}${conversationName(job)} ↗`;
      const deletedTarget = content.querySelector('.sched-target-deleted');
      if (deletedTarget) deletedTarget.textContent = `${t('固定会话已删除 · ', 'Bound deleted · ')}${conversationName(job)}${t('（编辑可重选）', ' (rebind in Edit)')}`;
    }
    const latest = runs?.[0] || current?.last;
    const currentState = { ...job, last: latest };
    if (stateKind(currentState) !== stateKind(job) || stateLabel(currentState) !== stateLabel(job)) {
      summary.replaceChildren(badge(stateLabel(currentState), stateKind(currentState), { dot: true, pulse: stateKind(currentState) === 'running' }));
    }
    job.last = latest;
    const next = content.querySelector('.sched-detail-next');
    if (next && job.next) next.textContent = nextRunText(job);
    const compKey = companionKeyForModel(job.model);
    const availability = content.querySelector('.sched-availability');
    if (compKey && availability) showAvailability(availability, compKey);
    const key = JSON.stringify(runs);
    if (key === snapshot && !['starting', 'running'].includes(latest?.status)) return;
    snapshot = key;

    historyRuns = Array.isArray(runs) ? runs : [];
    historyJob = current || job;
    renderHistoryPage();
  } catch (e) {
    if (here === revision && sequence === readSequence) error(e);
  }
}

function showAvailability(banner, key, { editing = false } = {}) {
  const meta = liveCompanions[key];
  const cs = companionStatusSummary(key, meta);
  const ui = COMPANION_UI[key];
  const label = meta?.profile?.name || companions[key].name;
  const details = [cs.detail, editing && meta?.online && ui.quotaNote(meta)].filter(Boolean);
  banner.dataset.tone = cs.tone;
  const dot = el('span', undefined, 'sched-dot');
  dot.dataset.tone = cs.tone;
  const body = el('div', undefined, 'sched-feedback-body');
  if (!editing || cs.tone !== 'ok') body.append(el('strong', `${label} · ${cs.label}`));
  if (details.length) body.append(el('small', details.join(' · ')));
  banner.replaceChildren(dot, body);
  if (editing && meta && !meta.online) {
    banner.append(button(ui.openPanelLabel(), () => {
      panel.close();
      window.dispatchEvent(new CustomEvent('cweb:notification-open', { detail: { thread: ui.notifPrefix + 'main' } }));
    }, 'sched-mini-btn'));
  }
}

function nextRunText(job) {
  return `${t('下次 ', 'Next ')}${shortDateTime(job.next, job.zone)} (${relativeTime(job.next)})`;
}

function detail(job, { keepPage = false } = {}) {
  const preservedPage = keepPage && viewedJob && viewedJob.id === job?.id ? historyPage : 1;
  heading(t('任务详情', 'Task details'), 'detail');
  viewedJob = job;
  historyJob = job;
  historyPage = preservedPage;
  historyRuns = [];
  confirmingDelete = false;
  const infoMeta = engineInfoForModel(job.model);
  const compKey = companionKeyForModel(job.model);

  summary.append(badge(stateLabel(job), stateKind(job), { dot: true, pulse: stateKind(job) === 'running' }));

  const card = el('section', undefined, 'schedule-info');
  const head = el('div', undefined, 'sched-detail-head');
  const headCopy = el('div', undefined, 'sched-detail-head-copy');
  headCopy.append(el('h3', job.name));
  const chips = el('div', undefined, 'sched-meta-chips');
  chips.append(el('span', `${rule(job)} · ${job.zone}`, 'sched-chip accent'));
  const modelLabel = el('span', infoMeta.model.shortLabel || infoMeta.model.label || job.model, 'sched-chip');
  modelLabel.title = job.model;
  chips.append(modelLabel);
  const projectName = projects.find((p) => p.id === job.project)?.name;
  if (projectName) chips.append(el('span', `${t('项目 · ', 'Project · ')}${projectName}`, 'sched-chip'));
  if (job.next) chips.append(el('span', nextRunText(job), 'sched-chip sched-detail-next'));
  headCopy.append(chips);
  head.append(makePlatformIcon(infoMeta.group.icon, true), headCopy);
  card.append(head);

  if (compKey) {
    const availability = el('div', undefined, 'sched-feedback-banner sched-availability');
    showAvailability(availability, compKey);
    card.append(availability);
  }

  if (job.targetThreadId) {
    if (job.targetThreadExists === false) {
      const deletedTarget = el('span', `${t('固定会话已删除 · ', 'Bound deleted · ')}${conversationName(job)}${t('（编辑可重选）', ' (rebind in Edit)')}`, 'sched-target-deleted');
      deletedTarget.title = job.targetThreadId;
      card.append(deletedTarget);
    } else {
      const link = el('a', `${t('固定会话 · ', 'Bound · ')}${conversationName(job)} ↗`, 'sched-target-link');
      link.title = job.targetThreadId;
      link.href = conversationUrl(job, job.targetThreadId);
      link.addEventListener('click', (e) => openConversationTarget(e, job, job.targetThreadId));
      card.append(link);
    }
  } else {
    card.append(el('span', t('每次执行自动新建独立会话', 'Starts a fresh conversation each run'), 'sched-chip'));
  }

  // Collapsible prompt viewer with Copy button
  const promptCard = el('div', undefined, 'sched-prompt-card');
  const pHead = el('div', undefined, 'sched-prompt-head');
  pHead.append(el('span', t(`执行指令（${job.prompt.length} 字）`, `Instructions (${job.prompt.length} chars)`)));
  const pTools = el('div', undefined, 'sched-prompt-tools');
  const isLong = job.prompt.length > 260 || job.prompt.split('\n').length > 4;
  const pBody = el('p', job.prompt, 'schedule-prompt' + (isLong ? ' collapsed' : ''));
  if (isLong) {
    const toggleBtn = el('button', t('展开全文', 'Expand'), 'sched-mini-btn');
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.addEventListener('click', () => {
      const collapsed = pBody.classList.toggle('collapsed');
      toggleBtn.setAttribute('aria-expanded', String(!collapsed));
      toggleBtn.textContent = collapsed ? t('展开全文', 'Expand') : t('收起', 'Collapse');
    });
    pTools.append(toggleBtn);
  }
  const copyBtn = el('button', t('复制', 'Copy'), 'sched-mini-btn');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(job.prompt);
      copyBtn.textContent = t('已复制 ✓', 'Copied ✓');
      setTimeout(() => { copyBtn.textContent = t('复制', 'Copy'); }, 1500);
    } catch {
      copyBtn.textContent = t('复制失败', 'Failed');
    }
  });
  pTools.append(copyBtn);
  pHead.append(pTools);
  const pBodyWrap = el('div', undefined, 'sched-prompt-body');
  pBodyWrap.append(pBody);
  promptCard.append(pHead, pBodyWrap);
  card.append(promptCard);

  const actions = el('div', undefined, 'schedule-actions');
  const feedbackSlot = el('div');
  feedbackSlot.setAttribute('role', 'status');
  if (writable) {
    const runBtn = button(t('▶ 立即运行', '▶ Run now'), async () => {
      const here = revision;
      runBtn.disabled = true;
      runBtn.textContent = t('正在派发…', 'Dispatching…');
      try {
        errorBox.hidden = true;
        const res = await api('/' + job.id + '/run', { method: 'POST', body: JSON.stringify({ rev: job.rev }) });
        if (!panel.open || revision !== here) return;
        feedbackSlot.replaceChildren();
        const banner = el('div', undefined, 'sched-feedback-banner');
        banner.dataset.tone = 'ok';
        const d = el('span', undefined, 'sched-dot pulse');
        d.dataset.tone = 'ok';
        const b = el('div', undefined, 'sched-feedback-body');
        b.append(
          el('strong', t('已提交运行', 'Run dispatched')),
          el('small', `${t('运行编号：', 'Run ID: ')}${res.runId} · ${t('下方历史将实时更新状态', 'History below updates automatically')}`),
        );
        banner.append(d, b);
        feedbackSlot.append(banner);
        historyPage = 1;
        snapshot = '';
        await refreshHistory();
      } catch (e) {
        if (panel.open && revision === here) error(e);
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = t('▶ 立即运行', '▶ Run now');
      }
    }, 'sched-run-now');
    actions.append(runBtn);
    actions.append(button(t('编辑', 'Edit'), () => editor(job)));
    if (job.enabled || job.kind === 'cron' || job.at > Date.now()) {
      actions.append(button(
        job.enabled ? t('暂停', 'Pause') : t('启用', 'Enable'),
        () => requestChange('/' + job.id, 'PATCH', { action: job.enabled ? 'pause' : 'resume', rev: job.rev }, async () => {
          const fresh = await api('/' + job.id + '/history');
          if (fresh?.job) return detail({ ...fresh.job, last: fresh.runs?.[0] });
          return list();
        }),
      ));
    }
    actions.append(button(t('删除', 'Delete'), () => {
      confirmingDelete = true;
      const barConfirm = el('div', undefined, 'sched-confirm-bar');
      barConfirm.append(el('span', t('确认删除该计划与执行历史？已产生的会话会保留。', 'Delete this schedule and history? Existing conversations stay intact.')));
      const btns = el('div', undefined, 'sched-confirm-btns');
      btns.append(
        button(t('取消', 'Cancel'), () => detail(job)),
        button(t('确认删除', 'Delete'), () => requestChange('/' + job.id, 'DELETE', { rev: job.rev }), 'danger-button'),
      );
      barConfirm.append(btns);
      actions.replaceChildren(barConfirm);
    }, 'schedule-danger'));
  }

  const historyHead = el('div', undefined, 'schedule-history-head');
  const historyTitleWrap = el('div', undefined, 'schedule-history-title-wrap');
  const historyCount = el('span', '', 'sched-history-count');
  historyCount.hidden = true;
  historyTitleWrap.append(el('h3', t('执行记录', 'Run history'), 'schedule-subtitle'), historyCount);
  const historyRange = el('span', '', 'sched-history-range');
  historyRange.hidden = true;
  historyHead.append(historyTitleWrap, historyRange);

  const pager = el('nav', undefined, 'schedule-pagination');
  pager.setAttribute('aria-label', t('执行记录分页', 'Run history pagination'));
  pager.hidden = true;

  content.append(card, actions, feedbackSlot, historyHead, el('div', undefined, 'schedule-runs'), pager);
  return refreshHistory();
}

/* ============================================================================
   Task editor
   ============================================================================ */
function localDate(ms) {
  const d = new Date(ms);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function buildModelGroups(existingJobModel = '') {
  const groups = [];
  const seen = new Set();
  const companionOptions = [];
  const omitDots = dotsHidden() && companionKeyForModel(existingJobModel) !== 'dots';
  const includeOption = o => o.value && !o.hidden && !seen.has(o.value) && !(omitDots && companionKeyForModel(o.value) === 'dots');
  for (const g of liveCatalog) {
    if (g.engine === 'dots' && omitDots) continue;
    const isComp = Boolean(g.companion || companionOrder.includes(g.engine));
    const opts = [];
    for (const m of (g.models || [])) {
      if (!m?.id || seen.has(m.id)) continue;
      seen.add(m.id);
      const badgeText = isComp
        ? (m.ready ? t('在线', 'Online') : t('离线', 'Offline'))
        : (m.ready ? t('就绪', 'Ready') : t('未就绪', 'Not ready'));
      opts.push({
        value: m.id,
        label: m.shortLabel || m.label || m.id,
        sub: m.id,
        desc: m.description || m.id,
        icon: g.icon,
        tone: m.tone || (m.ready ? 'ok' : 'warn'),
        badge: badgeText,
        badgeKind: m.ready ? 'ok' : (isComp ? 'bad' : 'warn'),
        ready: Boolean(m.ready),
        engine: g.engine,
      });
    }
    if (!opts.length) continue;
    if (isComp) {
      companionOptions.push(...opts);
    } else {
      groups.push({ label: g.label, icon: g.icon, options: opts });
    }
  }
  if (companionOptions.length) {
    companionOptions.sort((a, b) => companionOrder.indexOf(a.engine) - companionOrder.indexOf(b.engine));
    groups.unshift({ label: t('伴侣', 'Companions'), options: companionOptions });
  }

  // Fallback to live DOM #modelSelect only if server catalog was empty
  if (!groups.length) {
    const domSelect = document.getElementById('modelSelect');
    for (const grp of Array.from(domSelect?.children || [])) {
      if (grp.tagName === 'OPTGROUP') {
        const opts = Array.from(grp.children).filter(includeOption).map((o) => {
          seen.add(o.value);
          const info = engineInfoForModel(o.value);
          return { value: o.value, label: o.textContent || o.value, sub: o.value, icon: info.group.icon };
        });
        if (opts.length) groups.push({ label: grp.label, options: opts });
      } else if (includeOption(grp)) {
        seen.add(grp.value);
        const info = engineInfoForModel(grp.value);
        groups.push({ label: info.group.label, icon: info.group.icon, options: [{ value: grp.value, label: grp.textContent || grp.value, sub: grp.value, icon: info.group.icon }] });
      }
    }
  }

  if (existingJobModel && !seen.has(existingJobModel)) {
    const info = engineInfoForModel(existingJobModel);
    groups.push({
      label: t('当前任务已配置', 'Current job model'),
      icon: info.group.icon,
      options: [{ value: existingJobModel, label: existingJobModel, sub: existingJobModel, icon: info.group.icon, tone: 'warn', badge: t('历史值', 'Saved') }],
    });
  }
  return groups;
}

function editor(job = null) {
  heading(job ? t('编辑任务', 'Edit schedule') : t('新建定时任务', 'New scheduled task'), 'editor');
  const requestId = globalThis.crypto?.randomUUID?.();
  const editorRevision = revision;
  const form = el('form', undefined, 'schedule-form');

  // --- Section 1: Identity & Instructions ---
  const secBasic = el('section', undefined, 'sched-section');
  secBasic.classList.add('sched-basic');
  const name = input('text', job?.name || '');
  name.maxLength = 100;
  name.placeholder = t('为任务命名', 'Name this task');
  const prompt = el('textarea');
  prompt.rows = 4;
  prompt.required = true;
  prompt.maxLength = 16000;
  prompt.value = job?.prompt || '';
  prompt.placeholder = t('描述每次执行的步骤和期望结果', 'What should happen on each run?');
  secBasic.append(setting(t('任务名称', 'Name'), name), setting(t('执行指令', 'Instructions'), prompt));

  // Model and target
  const secEngine = el('section', undefined, 'sched-section sched-engine');
  secEngine.append(el('h4', t('执行引擎与会话', 'Engine & conversation'), 'sched-section-title'));

  const engineFeedback = el('div', undefined, 'sched-engine-feedback');
  let chosenModel = job?.model || '';
  let lastCompanionKey = companionKeyForModel(chosenModel);

  function renderEngineFeedback() {
    engineFeedback.replaceChildren();
    if (!chosenModel) return;
    const cKey = companionKeyForModel(chosenModel);
    if (cKey) {
      const fb = el('div', undefined, 'sched-feedback-banner');
      showAvailability(fb, cKey, { editing: true });
      engineFeedback.append(fb);
      return;
    }
    const info = engineInfoForModel(chosenModel);
    if (info.model && info.model.ready === false) {
      const fb = el('div', undefined, 'sched-feedback-banner');
      fb.dataset.tone = 'warn';
      const d = el('span', undefined, 'sched-dot');
      d.dataset.tone = 'warn';
      const b = el('div', undefined, 'sched-feedback-body');
      b.append(
        el('strong', info.group.label + ' · ' + (info.model.missing ? t('当前目录未列出此模型', 'Model not listed') : t('未就绪', 'Not ready'))),
        el('small', t('请检查引擎状态或选择当前可用的模型。', 'Check the engine or select an available model.')),
      );
      fb.append(d, b);
      engineFeedback.append(fb);
    }
  }

  const modelPicker = createPicker({
    placeholder: t('选择执行引擎与模型…', 'Choose engine & model…'),
    sheetTitle: t('选择执行引擎与模型', 'Choose Engine & Model'),
    searchPlaceholder: t('搜索引擎或模型…', 'Filter engines or models…'),
    emptyText: t('正在读取实时模型列表…', 'Loading live models…'),
    onSelect: (val) => {
      chosenModel = val;
      renderEngineFeedback();
      const nowComp = companionKeyForModel(chosenModel);
      if (nowComp !== lastCompanionKey) {
        lastCompanionKey = nowComp;
        chosenTarget = '';
        targetPicker.setValue('');
        setTargetMode(nowComp === 'gemini' ? 'existing' : targetMode);
      }
    },
  });

  function syncModels() {
    const groups = buildModelGroups(chosenModel || job?.model || '');
    modelPicker.setGroups(groups);
    if (!chosenModel) {
      const preferred = document.getElementById('modelSelect')?.value;
      const options = groups.flatMap(group => group.options);
      const choice = options.find(opt => opt.value === preferred) || options.find(opt => opt.ready) || options[0];
      chosenModel = choice?.value || '';
      lastCompanionKey = companionKeyForModel(chosenModel);
    }
    modelPicker.setValue(chosenModel);
    renderEngineFeedback();
  }
  syncModels();
  modelUpdates = new AbortController();
  window.addEventListener('cweb:models-rendered', syncModels, { signal: modelUpdates.signal });
  window.addEventListener('cweb:dots-binding', syncModels, { signal: modelUpdates.signal });

  // Refresh models without replacing an in-progress edit.
  void api('').then((fresh) => {
    if (!panel.open || revision !== editorRevision) return;
    syncCatalog(fresh);
    syncLiveCompanions(fresh);
    syncModels();
  }).catch(() => {});

  secEngine.append(setting(t('执行模型', 'Model'), modelPicker.root), engineFeedback);

  // Project picker (only inside multi-project collections)
  let chosenProject = job?.project || selectedProject || (projects.length === 1 ? projects[0].id : '');
  let projectPicker = null;
  if (projects.length) {
    projectPicker = createPicker({
      placeholder: t('选择执行项目…', 'Choose a project…'),
      searchable: projects.length > 5,
      onSelect: (val) => {
        chosenProject = val;
        chosenTarget = '';
        targetPicker.setValue('');
        if (targetMode === 'existing') void loadTargets();
      },
    });
    projectPicker.setGroups([{ label: t('项目集合', 'Collection projects'), options: projects.map((p) => ({ value: p.id, label: p.name, sub: p.id })) }]);
    if (chosenProject) projectPicker.setValue(chosenProject);
    if (job) projectPicker.setDisabled(true);
    secEngine.append(setting(t('执行项目', 'Project'), projectPicker.root));
  }

  // Conversation Target Mode Segmented Control + Live Target Picker
  let targetMode = job?.targetThreadId || (!job && lastCompanionKey === 'gemini') ? 'existing' : 'new';
  let chosenTarget = job?.targetThreadId || '';
  const candidates = new Map();
  let targetCursor = null, targetLoading = false, targetSequence = 0, targetsVerified = false;
  const current = currentConversation();

  const modeSeg = el('div', undefined, 'sched-segmented');
  const btnModeNew = el('button', t('每次新建会话', 'New thread each run'), 'sched-seg-btn' + (targetMode === 'new' ? ' active' : ''));
  const btnModeExist = el('button', t('绑定固定会话', 'Bind existing thread'), 'sched-seg-btn' + (targetMode === 'existing' ? ' active' : ''));
  btnModeNew.type = 'button';
  btnModeExist.type = 'button';
  modeSeg.append(btnModeNew, btnModeExist);

  const targetWrap = el('div', undefined, 'schedule-target-picker');
  const targetFeedback = el('small');
  const targetPicker = createPicker({
    placeholder: t('选择固定会话…', 'Choose a conversation…'),
    sheetTitle: t('选择固定会话', 'Choose Bound Thread'),
    searchPlaceholder: t('按标题或会话 ID 筛选…', 'Filter by title or ID…'),
    emptyText: t('暂未找到可选会话', 'No eligible conversations yet'),
    onSelect: (val) => { chosenTarget = val; },
    renderFooter: (footEl, { close }) => {
      const cKey = companionKeyForModel(chosenModel);
      if (cKey) {
        const ui = COMPANION_UI[cKey];
        const row = el('div', undefined, 'sched-inline-create');
        const newInp = el('input');
        newInp.type = 'text';
        newInp.maxLength = 60;
        newInp.placeholder = ui.createPlaceholder();
        const createBtn = el('button', t('＋ 创建', '＋ Create'), 'sched-mini-btn');
        createBtn.type = 'button';
        const doCreate = async () => {
          const title = newInp.value.trim();
          if (!title) { newInp.focus(); return; }
          createBtn.disabled = true;
          createBtn.textContent = t('创建中…', 'Creating…');
          try {
            const resp = await window.__cwebAppBridge.api(ui.threadsApi, {
              method: 'POST',
              body: JSON.stringify({ title }),
            });
            const created = resp?.thread;
            if (created?.id && panel.open && revision === editorRevision && cKey === companionKeyForModel(chosenModel)) {
              const fullId = `${ui.prefix}${created.id}`;
              chosenTarget = fullId;
              candidates.set(fullId, { ...created, id: fullId, rawId: created.id });
              renderTargetOptions();
              targetPicker.setValue(fullId);
              close();
              void loadTargets();
            }
          } catch (e) {
            error(e);
          } finally {
            createBtn.disabled = false;
            createBtn.textContent = t('＋ 创建', '＋ Create');
          }
        };
        createBtn.addEventListener('click', doCreate);
        newInp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void doCreate(); }
        });
        row.append(newInp, createBtn);
        footEl.append(row);
      } else if (targetCursor) {
        const moreBtn = el('button', targetLoading ? t('加载中…', 'Loading…') : t('加载更多会话', 'Load more conversations'), 'sched-mini-btn');
        moreBtn.type = 'button';
        moreBtn.disabled = targetLoading;
        moreBtn.addEventListener('click', () => void loadTargets(true));
        footEl.append(moreBtn);
      }
    },
  });

  function renderTargetOptions() {
    const cKey = companionKeyForModel(chosenModel);
    const ui = cKey ? COMPANION_UI[cKey] : null;
    const opts = [];
    for (const item of candidates.values()) {
      const descParts = [];
      if (item.channel) descParts.push(laneLabel(item.channel, t));
      if (item.messageCount !== undefined) descParts.push(t(`${item.messageCount} 条消息`, `${item.messageCount} msgs`));
      if (item.updatedAt) descParts.push(relativeTime(Date.parse(item.updatedAt)));
      if (item.runStatusText) descParts.push(item.runStatusText);
      if (!descParts.length) descParts.push(item.id);
      opts.push({
        value: item.id,
        label: item.channelId === 'agent' && item.title === 'Gemini' ? 'Gemini Agent' : item.title || item.id,
        channelId: item.channelId,
        sub: item.rawId || item.id.slice(0, 14),
        desc: descParts.join(' · '),
        icon: companions[cKey]?.avatar,
        tone: item.busy ? 'warn' : (ui ? 'ok' : ''),
        pulse: Boolean(item.busy),
        badge: item.busy ? t('运行中', 'Busy') : '',
        badgeKind: item.busy ? 'warn' : '',
      });
    }
    if (chosenTarget && !candidates.has(chosenTarget)) {
      const fallbackTitle = (chosenTarget === job?.targetThreadId && job.targetThreadTitle) ? job.targetThreadTitle : chosenTarget;
      opts.unshift({
        value: chosenTarget,
        label: fallbackTitle,
        sub: chosenTarget,
        desc: targetsVerified ? t('当前范围不可用，请重新选择', 'Unavailable in this scope. Choose another chat.') : t('尚未核实此会话', 'Not yet verified'),
        icon: companions[cKey]?.avatar,
        tone: 'warn',
        badge: targetsVerified ? t('不可用', 'Unavailable') : t('待核实', 'Unverified'),
      });
    }
    targetPicker.setGroups(cKey === 'gemini' ? [
      { label: t('独立会话 · 可并行', 'Independent chats'), options: opts.filter(o => o.channelId && o.channelId !== 'scheduled') },
      { label: t('共享定时通道', 'Shared rule'), options: opts.filter(o => !o.channelId || o.channelId === 'scheduled') },
    ].filter(g => g.options.length) : [{
      label: ui ? ui.groupLabel() : t('工作区会话（实时）', 'Workspace Conversations (Live)'),
      icon: companions[cKey]?.avatar,
      options: opts,
    }]);
    targetPicker.setValue(chosenTarget);
  }

  async function loadTargets(append = false) {
    const sequence = ++targetSequence;
    const cKey = companionKeyForModel(chosenModel);
    if (!append) { candidates.clear(); targetCursor = null; targetsVerified = false; }
    if (!cKey && projects.length && !chosenProject) {
      targetFeedback.textContent = t('请先选择执行项目。', 'Choose a project first.');
      targetLoading = false;
      renderTargetOptions();
      return;
    }
    targetLoading = true;
    renderTargetOptions();
    targetFeedback.textContent = t('正在从服务器读取实时会话列表…', 'Loading live conversations…');
    const query = new URLSearchParams({ targets: '1' });
    if (chosenModel) query.set('model', chosenModel);
    if (chosenProject) query.set('project', chosenProject);
    if (append && targetCursor) query.set('cursor', targetCursor);
    try {
      const data = await api('?' + query);
      if (!panel.open || revision !== editorRevision || sequence !== targetSequence) return;
      syncLiveCompanions(data);
      if (data.companionMeta || data.dots) renderEngineFeedback();
      for (const item of data.targets || []) candidates.set(item.id, item);
      targetCursor = data.nextCursor || null;
      targetsVerified = Array.isArray(data.targets) && !targetCursor;
      if (!chosenTarget && !cKey && current && candidates.has(current.id)) {
        chosenTarget = current.id;
      }
      targetFeedback.textContent = candidates.size
        ? t(`已同步 ${candidates.size} 个实时会话。会话忙时自动跳过。`, `Loaded ${candidates.size} live thread(s). Busy targets are skipped safely.`)
        : (cKey
          ? t(`暂无已有 ${companions[cKey].name} 话题，可在下拉框底部直接新建。`, `No ${companions[cKey].name} threads yet — create one inside the dropdown.`)
          : t('此范围内暂未找到可选会话。', 'No eligible conversations found in this scope.'));
    } catch (e) {
      if (!panel.open || revision !== editorRevision || sequence !== targetSequence) return;
      targetFeedback.textContent = e.message;
    } finally {
      if (revision === editorRevision && sequence === targetSequence) {
        targetLoading = false;
        renderTargetOptions();
      }
    }
  }

  function setTargetMode(next) {
    targetMode = next;
    btnModeNew.textContent = companionKeyForModel(chosenModel) === 'gemini'
      ? t('共享通道 · 每次新建话题', 'Shared rule · fresh topic') : t('每次新建会话', 'New thread each run');
    btnModeNew.setAttribute('aria-pressed', String(next === 'new'));
    btnModeExist.setAttribute('aria-pressed', String(next === 'existing'));
    btnModeNew.classList.toggle('active', next === 'new');
    btnModeExist.classList.toggle('active', next === 'existing');
    targetWrap.hidden = next !== 'existing';
    if (next === 'existing') void loadTargets();
    else { targetSequence++; targetLoading = false; }
  }
  btnModeNew.addEventListener('click', () => setTargetMode('new'));
  btnModeExist.addEventListener('click', () => setTargetMode('existing'));
  targetWrap.append(targetPicker.root, targetFeedback);
  secEngine.append(setting(t('执行会话', 'Conversation mode'), modeSeg), targetWrap);
  renderTargetOptions();
  setTargetMode(targetMode);
  window.addEventListener('cweb:gemini-event', ({ detail }) => {
    if (targetMode !== 'existing' || companionKeyForModel(chosenModel) !== 'gemini') return;
    if (detail?.type === 'threads') void loadTargets();
    if (detail?.type === 'doorbell' && detail.doorbell?.lanes && !targetLoading) {
      for (const item of candidates.values()) item.channel = detail.doorbell.lanes[item.channelId];
      renderTargetOptions();
    }
  }, { signal: modelUpdates.signal });

  // --- Section 3: Cadence + Real-Time Server Cron Preview ---
  const secCadence = el('section', undefined, 'sched-section sched-cadence');
  secCadence.append(el('h4', t('触发时间与周期', 'Schedule & cadence'), 'sched-section-title'));

  const nextHour = new Date();
  nextHour.setHours(nextHour.getHours() + 1, 0, 0, 0);
  const parsed = /^(\d+) (\d+) \* \* (\*|[0-6])$/.exec(job?.cron || '');
  let repeatMode = !job ? 'daily' : job.kind === 'once' ? 'once' : parsed ? (parsed[3] === '*' ? 'daily' : 'weekly') : 'cron';
  let chosenWeekday = (parsed && parsed[3] !== '*') ? parsed[3] : String(nextHour.getDay());

  const repeatSeg = el('div', undefined, 'sched-segmented');
  repeatSeg.setAttribute('role', 'group');
  repeatSeg.setAttribute('aria-label', t('重复周期', 'Repeat'));
  const repeatDefs = [
    ['daily', t('每天', 'Daily')],
    ['weekly', t('每周', 'Weekly')],
    ['once', t('仅一次', 'Once')],
    ['cron', t('Cron', 'Cron')],
  ];
  const repeatBtns = new Map();
  for (const [val, lbl] of repeatDefs) {
    const b = el('button', lbl, 'sched-seg-btn' + (repeatMode === val ? ' active' : ''));
    b.type = 'button';
    b.addEventListener('click', () => {
      if (val === 'cron' && repeatMode !== 'cron' && !cron.value) cron.value = computeCronExpr();
      repeatMode = val;
      for (const [k, node] of repeatBtns) {
        node.classList.toggle('active', k === val);
        node.setAttribute('aria-pressed', String(k === val));
      }
      updateCadence();
    });
    b.setAttribute('aria-pressed', String(repeatMode === val));
    repeatBtns.set(val, b);
    repeatSeg.append(b);
  }

  const zone = input('text', job?.zone || localZone);
  zone.placeholder = localZone;
  const time = input('time', parsed ? parsed[2].padStart(2, '0') + ':' + parsed[1].padStart(2, '0') : localDate(nextHour).slice(-5));
  const at = input('datetime-local', localDate(job?.at || nextHour));
  const cron = input('text', job?.cron || '');

  const weekdayRow = el('div', undefined, 'sched-weekdays');
  const weekdayBtns = [];
  shortWeekdays().forEach((lbl, idx) => {
    const b = el('button', lbl, 'sched-weekday-btn' + (String(idx) === String(chosenWeekday) ? ' active' : ''));
    b.type = 'button';
    b.title = weekdays()[idx];
    b.setAttribute('aria-label', b.title);
    b.setAttribute('aria-pressed', String(String(idx) === chosenWeekday));
    b.addEventListener('click', () => {
      chosenWeekday = String(idx);
      weekdayBtns.forEach((n, i) => {
        n.classList.toggle('active', String(i) === chosenWeekday);
        n.setAttribute('aria-pressed', String(String(i) === chosenWeekday));
      });
      scheduleCronPreview();
    });
    weekdayBtns.push(b);
    weekdayRow.append(b);
  });

  const cadenceFields = el('div', undefined, 'schedule-grid');
  const weekdayWrap = setting(t('选择星期', 'Weekday'), weekdayRow);
  const previewBox = el('div', undefined, 'sched-cron-preview');
  previewBox.setAttribute('role', 'status');

  let previewTimer = null;
  let previewSeq = 0;

  function computeCronExpr() {
    if (repeatMode === 'cron') return cron.value.trim();
    const [h, m] = time.value.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return '';
    return [m, h, '*', '*', repeatMode === 'weekly' ? chosenWeekday : '*'].join(' ');
  }

  function scheduleCronPreview() {
    clearTimeout(previewTimer);
    const seq = ++previewSeq;
    if (repeatMode === 'once') {
      const ts = new Date(at.value).getTime();
      previewBox.replaceChildren();
      if (!Number.isFinite(ts) || ts <= Date.now()) {
        previewBox.dataset.tone = 'bad';
        previewBox.append(el('div', t('请选择一个未来的执行时间。', 'Please choose a future date and time.'), 'sched-cron-preview-head'));
      } else {
        previewBox.dataset.tone = 'ok';
        const h = el('div', undefined, 'sched-cron-preview-head');
        const d = el('span', undefined, 'sched-dot');
        d.dataset.tone = 'ok';
        h.append(d, document.createTextNode(t('将在以下时间单次执行', 'Will run once at')));
        const runs = el('div', undefined, 'sched-cron-runs');
        runs.append(el('span', `${date(ts, localZone)} (${relativeTime(ts)})`, 'sched-cron-run-pill'));
        previewBox.append(h, runs);
      }
      return;
    }

    const expr = computeCronExpr();
    const tz = zone.value.trim();
    previewBox.replaceChildren();
    previewBox.dataset.tone = '';
    if (!expr || !tz) return;
    previewTimer = setTimeout(async () => {
      if (!panel.open || revision !== editorRevision || seq !== previewSeq) return;
      try {
        const q = new URLSearchParams({ preview: '1', cron: expr, zone: tz });
        const res = await api('?' + q);
        if (!panel.open || revision !== editorRevision || seq !== previewSeq) return;
        previewBox.replaceChildren();
        if (!res.ok || !Array.isArray(res.nextRuns)) {
          previewBox.dataset.tone = 'bad';
          previewBox.append(el('div', res.error || t('Cron 无效', 'Invalid cron'), 'sched-cron-preview-head'));
          return;
        }
        previewBox.dataset.tone = 'ok';
        const h = el('div', undefined, 'sched-cron-preview-head');
        const d = el('span', undefined, 'sched-dot');
        d.dataset.tone = 'ok';
        h.append(d, document.createTextNode(t(`接下来 ${res.nextRuns.length} 次执行`, `Next ${res.nextRuns.length} runs`)));
        const runs = el('div', undefined, 'sched-cron-runs');
        for (const ts of res.nextRuns) {
          const next = el('span', undefined, 'sched-cron-run-pill');
          next.append(el('time', shortDateTime(ts, tz)), el('span', relativeTime(ts)));
          runs.append(next);
        }
        previewBox.append(h, runs);
      } catch (e) {
        if (!panel.open || revision !== editorRevision || seq !== previewSeq) return;
        previewBox.dataset.tone = 'bad';
        previewBox.textContent = e.message;
      }
    }, 180);
  }

  function updateCadence() {
    cadenceFields.replaceChildren();
    weekdayWrap.hidden = repeatMode !== 'weekly';
    if (repeatMode === 'once') {
      cadenceFields.append(setting(t('执行日期与时间', 'Date & time'), at, localZone));
    } else {
      cadenceFields.append(
        repeatMode === 'cron'
          ? setting(t('Cron 表达式', 'Cron expression'), cron, t('分 时 日 月 周', 'min hr dom mon dow'))
          : setting(t('执行时间', 'Time'), time),
        setting(t('时区 (IANA)', 'Time zone'), zone),
      );
    }
    scheduleCronPreview();
  }

  [time, zone, cron, at].forEach((elInput) => elInput.addEventListener('input', scheduleCronPreview));
  secCadence.append(repeatSeg, weekdayWrap, cadenceFields, previewBox);
  updateCadence();

  // Footer
  const submit = el('button', job ? t('保存修改', 'Save changes') : t('创建定时任务', 'Create schedule'), 'primary-button');
  submit.type = 'submit';
  const foot = el('div', undefined, 'schedule-form-foot');
  foot.append(el('small', t('离线期间错过多次执行时，只补跑最近一次。', 'After downtime, only the latest missed run executes.')), submit);

  form.append(secBasic, secEngine, secCadence, foot);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity() || acting) return;
    if (!chosenModel) return error(new Error(t('请选择执行引擎与模型。', 'Please choose a model.')));
    if (projects.length && !chosenProject) return error(new Error(t('请选择执行项目。', 'Please choose a project.')));
    if (targetMode === 'existing' && (targetLoading || !chosenTarget || (targetsVerified && !candidates.has(chosenTarget)))) {
      return error(new Error(t('请先选择一个固定会话，或切换为「每次新建会话」。', 'Choose a target thread or switch to fresh thread mode.')));
    }
    const once = repeatMode === 'once';
    const body = {
      name: name.value,
      prompt: prompt.value,
      model: chosenModel,
      targetThreadId: targetMode === 'existing' ? chosenTarget : null,
      zone: once ? localZone : zone.value,
      kind: once ? 'once' : 'cron',
      ...(once ? { at: new Date(at.value).getTime() } : { cron: computeCronExpr() }),
      ...(job ? { rev: job.rev } : { requestId, project: chosenProject }),
    };
    submit.disabled = true;
    try {
      await requestChange(job ? '/' + job.id : '', job ? 'PATCH' : 'POST', body, () => {
        const engine = engineInfoForModel(body.model).group.engine;
        if (engineFilter !== 'all' && engineFilter !== engine) engineFilter = 'all';
        return list();
      });
    } finally {
      submit.disabled = false;
    }
  });

  content.append(form);
  if (!isSheet() && !job) name.focus({ preventScroll: true });
}

openButton.addEventListener('click', () => {
  if (!panel.open) panel.showModal();
  panel.style.removeProperty('--list-height');
  engineFilter = 'all';
  pausedExpanded = false;
  lastListPosition = null;
  void list();
  clearInterval(timer);
  timer = setInterval(() => {
    if (!document.hidden && !acting) {
      if (screen === 'list') void refreshList();
      else if (screen === 'detail') void refreshHistory();
    }
  }, 5000);
});

newButton.addEventListener('click', () => {
  lastListPosition = { scroll: content.scrollTop, focus: 'new' };
  editor();
});
closeButton.addEventListener('click', () => panel.close());
panel.addEventListener('cancel', (e) => {
  if (typeof openPickerClose === 'function') {
    e.preventDefault();
    closeActivePicker();
  }
});
panel.addEventListener('click', (e) => {
  if (e.target === panel) panel.close();
});
panel.addEventListener('close', () => {
  closeActivePicker();
  modelUpdates?.abort();
  revision++;
  clearInterval(timer);
  listData = null;
  openButton.focus();
});
