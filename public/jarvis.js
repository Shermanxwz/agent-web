import { renderCompanionTimelineRun, companionRunLabel } from './companion-run.js';
import { bindCompanionTopics } from './companion-topics.js';
import { createInteractionTray } from './companion-interactions.js';
import { bindCompanionAvatars } from './companion-identity.js';
import { appendWebsiteReview } from './companion-inline-review.js';
import { bindCloudBrowserLinks } from './companion-review.js';
import { appendCompanionUser, renderCompanionReply } from './companion-messages.js';
import { createOverlayFocus } from './overlay-focus.js';
import { createTimelineScrollController } from './timeline-scroll.js';
import { companionTimeline } from './companion-timeline.js';
import {
  bindSendPointerGuard,
  createCompanionDraftStore,
  createCompanionQueue,
  createCompanionUploader,
  extractClipboardFiles,
  isNativeApprovalConfirmedRun,
  acceptCompanionReply, applyCompanionStatus, applyCompanionReply, decorateDelivery,
  acceptsRun, latestCompanionMessage, mergeCompanionSnapshot,
  mergeRestoredDraftText,
  renderCompanionAttachmentTray,
  resizeCompanionTextarea,
} from './companion-queue.js';

const avatarSrc = bindCompanionAvatars('muse');
const shell = document.getElementById('app');
const openBtn = document.getElementById('openJarvis');
const labelSpan = document.getElementById('jarvisNavLabel');
const navSubEl = document.getElementById('jarvisNavSub');
const navDot = document.getElementById('jarvisNavDot');
const workspace = document.getElementById('jarvisWorkspace');

const isEn = () => (document.documentElement.lang || '').toLowerCase().startsWith('en');
const tr = (zh, en) => (isEn() ? en : zh);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return true;
    } catch {
      return false;
    }
  }
}

function initSidebarToolkit() {
  const toolkit = document.getElementById('sidebarToolkit');
  const qSearch = document.getElementById('toolkitQuickSearch');
  const qSched = document.getElementById('openSchedules');
  const qCol = document.getElementById('toolkitQuickCollections');
  const searchDot = document.getElementById('toolkitSearchDot');
  const colBadge = document.getElementById('toolkitColBadge');
  const popover = document.getElementById('toolkitPopover');
  const popoverTitle = document.getElementById('toolkitPopoverTitle');
  const popoverLive = document.getElementById('toolkitPopoverLive');
  const popoverClose = document.getElementById('toolkitPopoverClose');
  const searchPane = document.getElementById('toolkitSearchPane');
  const colPane = document.getElementById('toolkitCollectionsPane');
  const searchInput = document.getElementById('threadSearch');
  const clearBtn = document.getElementById('threadSearchClear');
  const colDetails = document.getElementById('collectionNavigation');
  if (!toolkit || !popover) return;
  // An open tab can still have the previous document when modules update.
  const collectionTools = document.getElementById('collectionTools') || document.createElement('div');
  if (!collectionTools.id) {
    collectionTools.id = 'collectionTools';
    collectionTools.hidden = true;
    popoverClose?.before(collectionTools);
  }

  const inCollection = () => {
    const state = window.__cwebAppBridge?.getState?.();
    return Boolean(state?.currentThread?.collectionId && !state.homeView);
  };
  let activePanel = null; // null | 'search' | 'collections'
  let colActivity = { kind: 'idle', runningCount: 0, waitingCount: 0, runningCollections: 0, collectionsCount: 0 };

  function syncCollectionsActivityUI() {
    const kind = colActivity.kind || 'idle';
    const running = Number(colActivity.runningCount) || 0;
    const waiting = Number(colActivity.waitingCount) || 0;
    const colsRunning = Number(colActivity.runningCollections) || 0;
    const scoped = inCollection();

    if (qCol) {
      if (kind === 'idle') delete qCol.dataset.activity;
      else qCol.dataset.activity = kind;
      qCol.classList.toggle('is-scoped', scoped);
    }

    const countVal = kind === 'waiting' ? (waiting || colsRunning || 1) : (running || colsRunning || 0);
    if (colBadge) {
      if (kind === 'idle') {
        colBadge.hidden = true;
        colBadge.replaceChildren();
        delete colBadge.dataset.kind;
      } else {
        colBadge.hidden = false;
        colBadge.dataset.kind = kind;
        const dot = document.createElement('span');
        dot.className = 'toolkit-badge-dot';
        const num = document.createElement('span');
        num.className = 'toolkit-badge-num';
        num.textContent = String(countVal > 0 ? countVal : 1);
        colBadge.replaceChildren(dot, num);
      }
    }

    if (popoverLive) {
      if (activePanel === 'collections' && kind !== 'idle') {
        popoverLive.hidden = false;
        popoverLive.dataset.kind = kind;
        popoverLive.textContent = kind === 'waiting'
          ? tr(`待确认 (${countVal || 1})`, `Needs input (${countVal || 1})`)
          : tr(`${countVal || 1} 运行中`, `${countVal || 1} running`);
      } else {
        popoverLive.hidden = true;
        popoverLive.textContent = '';
        delete popoverLive.dataset.kind;
      }
    }

    if (qCol) {
      let label = tr('项目集合', 'Project collections');
      if (kind === 'waiting') label += tr(` · ${countVal || 1} 项待确认`, ` · ${countVal || 1} waiting`);
      else if (kind === 'running') label += tr(` · ${countVal || 1} 个运行中`, ` · ${countVal || 1} running`);
      qCol.title = label;
      qCol.setAttribute('aria-label', label);
    }
  }

  function syncToolkitI18n() {
    toolkit.setAttribute('aria-label', tr('工作台工具', 'Workspace Toolkit'));
    popover.setAttribute('aria-label', tr('工作台菜单', 'Workspace menu'));
    if (popoverClose) {
      const c = tr('关闭', 'Close');
      popoverClose.title = c;
      popoverClose.setAttribute('aria-label', c);
    }
    if (qSearch) {
      const qVal = searchInput?.value.trim() || '';
      const s = qVal ? tr(`搜索会话（已筛选）`, `Search conversations (filtered)`) : tr('搜索会话', 'Search conversations');
      qSearch.title = s;
      qSearch.setAttribute('aria-label', s);
    }
    if (qSched) {
      const s = tr('定时任务', 'Scheduled tasks');
      qSched.title = s;
      qSched.setAttribute('aria-label', s);
    }
    if (clearBtn) {
      const s = tr('清空搜索', 'Clear search');
      clearBtn.title = s;
      clearBtn.setAttribute('aria-label', s);
    }
    if (popoverTitle) {
      popoverTitle.textContent = activePanel === 'collections'
        ? tr('项目集合', 'Collections')
        : tr('搜索会话', 'Search conversations');
    }
    document.querySelectorAll('#sidebarToolkit [data-ui-zh], #openJarvis [data-ui-zh]').forEach((node) => {
      node.textContent = isEn() ? (node.dataset.uiEn || node.textContent) : (node.dataset.uiZh || node.textContent);
    });
    syncCollectionsActivityUI();
  }

  function positionPopover() {
    if (!activePanel || popover.hidden) return;
    const isMobile = window.innerWidth <= 760;
    popover.classList.toggle('is-floating', !isMobile);
    if (isMobile) {
      popover.style.left = '';
      popover.style.top = '';
      popover.style.maxHeight = '';
      return;
    }
    const sidebar = document.getElementById('sidebar');
    const sbRect = sidebar?.getBoundingClientRect();
    const tkRect = toolkit.getBoundingClientRect();
    const popWidth = popover.offsetWidth;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.min(Math.max(12, (sbRect ? sbRect.right : tkRect.right) + 10), Math.max(12, vw - popWidth - 12));
    const top = Math.min(Math.max(12, tkRect.top - 4), Math.max(12, vh - (activePanel === 'collections' ? 340 : 120)));
    const maxH = Math.max(80, vh - top - 16);
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    popover.style.maxHeight = `${Math.round(Math.min(maxH, 660))}px`;
  }

  function setPanel(nextPanel) {
    const target = nextPanel === 'search' || nextPanel === 'collections' ? nextPanel : null;
    if (activePanel === 'collections' && target !== 'collections') {
      window.dispatchEvent(new CustomEvent('cweb:toolkit-collections-close'));
    }
    activePanel = target;
    collectionTools.hidden = target !== 'collections';
    const isOpen = Boolean(target);
    popover.hidden = !isOpen;
    if (isOpen) popover.dataset.panel = target;
    else delete popover.dataset.panel;

    if (searchPane) searchPane.hidden = target !== 'search';
    if (colPane) colPane.hidden = target !== 'collections';
    if (colDetails) colDetails.open = target === 'collections';

    qSearch?.classList.toggle('is-open', target === 'search');
    qSearch?.setAttribute('aria-expanded', String(target === 'search'));
    qCol?.classList.toggle('is-open', target === 'collections');
    qCol?.setAttribute('aria-expanded', String(target === 'collections'));

    syncToolkitI18n();
    if (isOpen) {
      positionPopover();
      if (target === 'search') {
        requestAnimationFrame(() => searchInput?.focus());
      } else if (target === 'collections') {
        window.dispatchEvent(new CustomEvent('cweb:toolkit-collections-open'));
      }
    }
  }

  qSearch?.addEventListener('click', () => {
    setPanel(activePanel === 'search' ? null : 'search');
  });
  qCol?.addEventListener('click', () => {
    if (searchInput?.value) {
      searchInput.value = '';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    setPanel(activePanel === 'collections' ? null : 'collections');
  });
  qSched?.addEventListener('click', () => {
    if (activePanel) setPanel(null);
  });
  popoverClose?.addEventListener('click', () => setPanel(null));

  document.addEventListener('pointerdown', (e) => {
    if (!activePanel) return;
    const t = e.target;
    if (!(t instanceof Node)) return;
    if (toolkit.contains(t) || popover.contains(t)) return;
    // Do not dismiss when interacting with a modal dialog opened from Collections.
    if (t instanceof Element && t.closest('[role="dialog"], .modal-overlay, .action-dialog, .collection-modal')) return;
    setPanel(null);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !activePanel) return;
    if (document.querySelector('.modal-overlay:not(.hidden):not([hidden]), .collection-modal:not(.hidden):not([hidden]), .action-dialog:not(.hidden):not([hidden]), dialog[open]')) return;
    e.preventDefault();
    const restoreFocus = activePanel === 'collections' ? qCol : qSearch;
    setPanel(null);
    restoreFocus?.focus();
  });
  window.addEventListener('resize', positionPopover);
  document.querySelector('#sidebar .sidebar-content')?.addEventListener('scroll', positionPopover, { passive: true });
  window.addEventListener('cweb:workspace-switch', () => { if (activePanel) setPanel(null); });
  window.addEventListener('cweb:close-toolkit-popover', () => { if (activePanel) setPanel(null); });
  window.addEventListener('cweb:open-collections-panel', () => { if (activePanel !== 'collections') setPanel('collections'); });
  window.addEventListener('cweb:thread-changed', () => {
    qCol?.classList.toggle('is-scoped', inCollection());
  });
  window.addEventListener('cweb:collections-activity', (event) => {
    const d = event?.detail || {};
    colActivity = {
      kind: d.kind === 'waiting' ? 'waiting' : (d.kind === 'running' ? 'running' : 'idle'),
      runningCount: Number(d.runningCount) || 0,
      waitingCount: Number(d.waitingCount) || 0,
      runningCollections: Number(d.runningCollections) || 0,
      collectionsCount: Number(d.collectionsCount) || 0,
    };
    syncCollectionsActivityUI();
  });

  function syncClearBtn() {
    const hasQuery = Boolean(searchInput && searchInput.value.trim());
    if (clearBtn && searchInput) clearBtn.classList.toggle('hidden', !searchInput.value);
    if (searchDot) searchDot.hidden = !hasQuery;
    qSearch?.classList.toggle('has-filter', hasQuery);
    syncToolkitI18n();
  }
  searchInput?.addEventListener('input', syncClearBtn);
  clearBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    if (!searchInput) return;
    searchInput.value = '';
    syncClearBtn();
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    searchInput.focus();
  });
  syncClearBtn();
  setPanel(null);

  new MutationObserver(() => {
    syncToolkitI18n();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
}

initSidebarToolkit();

function initCloudBrowserShortcut() {
  const topLinks = Array.from(document.querySelectorAll('#openCloudBrowserTop, [data-cloud-browser-top]'));
  const protocolTopBtn = document.getElementById('openProtocolTop');
  if (!topLinks.length) return;
  let lastData = null;
  bindCloudBrowserLinks(() => lastData?.enabled ? lastData.url : '', tr);

  function renderCloudBrowserState() {
    const href = (lastData?.enabled && lastData?.url && /^https?:\/\//i.test(String(lastData.url)))
      ? String(lastData.url)
      : '';
    if (!href) {
      for (const link of topLinks) link.hidden = true;
      if (protocolTopBtn) protocolTopBtn.hidden = false;
      return;
    }
    const awake = lastData.running === true;
    const names = { dots: 'Dots', muse: 'Muse', gemini: 'Gemini' };
    const holders = (lastData.keptAwakeBy || []).map(id => names[id]).filter(Boolean).join(' / ');
    const tip = awake && holders
      ? tr('云端浏览器 · ' + holders + ' 正在使用，保持在线', 'Cloud Browser · Kept awake by ' + holders)
      : awake
        ? tr('云端浏览器 · 在线', 'Cloud Browser · Online')
        : tr('云端浏览器 · 休眠（点击自动唤醒）', 'Cloud Browser · Idle (click to wake)');
    const labelText = tr('云端浏览器', 'Browser');
    for (const link of topLinks) {
      link.href = href;
      link.hidden = false;
      const inline = link.protocol === 'https:';
      link.title = inline ? tip + tr(' · 在此打开', ' · Open here') : tip;
      link.setAttribute('aria-label', link.title);
      if (inline) link.setAttribute('aria-haspopup', 'dialog');
      else link.removeAttribute('aria-haspopup');
      link.classList.toggle('is-awake', awake);
      const lbl = link.querySelector('.topbar-browser-label');
      if (lbl) lbl.textContent = labelText;
    }
    if (protocolTopBtn) protocolTopBtn.hidden = true;
  }

  async function refreshCloudBrowser() {
    try {
      const res = await fetch('/api/cloud-browser/config', { credentials: 'same-origin' });
      if (!res.ok) return;
      lastData = await res.json();
      renderCloudBrowserState();
    } catch {}
  }

  void refreshCloudBrowser();
  const loginModal = document.getElementById('loginModal');
  if (loginModal) {
    new MutationObserver(() => {
      if (loginModal.classList.contains('hidden')) void refreshCloudBrowser();
    }).observe(loginModal, { attributes: true, attributeFilter: ['class'] });
  }
  new MutationObserver(() => renderCloudBrowserState()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['lang'],
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') void refreshCloudBrowser();
  }, 60_000);
}

initCloudBrowserShortcut();

let pendingJarvisNotificationTid = '';
try {
  const savedThread = localStorage.getItem('cweb_last_thread') || '';
  if (savedThread.startsWith('jarvis:')) localStorage.removeItem('cweb_last_thread');
  const bootParams = new URLSearchParams(location.search);
  const rawNotif = bootParams.get('notificationThread') || '';
  if (window.__cwebBootNotificationThread === undefined) {
    window.__cwebBootNotificationThread = rawNotif;
  }
  const effectiveNotif = rawNotif || String(window.__cwebBootNotificationThread || '');
  if (effectiveNotif.startsWith('jarvis:')) {
    pendingJarvisNotificationTid = effectiveNotif.slice(7) || 'main';
    if (rawNotif) {
      bootParams.delete('notificationThread');
      const qs = bootParams.toString();
      history.replaceState(history.state, '', `${location.pathname}${qs ? `?${qs}` : ''}#jarvis`);
    }
  }
} catch {}

let jarvisInitialized = false;
let jarvisInitInFlight = null;

async function tryInitJarvis() {
  if (jarvisInitialized) return true;
  if (jarvisInitInFlight) return jarvisInitInFlight;
  jarvisInitInFlight = initJarvis()
    .then((ok) => {
      if (ok) jarvisInitialized = true;
      return ok;
    })
    .finally(() => { jarvisInitInFlight = null; });
  return jarvisInitInFlight;
}

if (shell && openBtn && workspace) {
  tryInitJarvis().catch(() => {});
  window.addEventListener('cweb:app-ready', () => { void tryInitJarvis().catch(() => {}); });
  window.addEventListener('cweb:jarvis-connected', () => { void tryInitJarvis().catch(() => {}); });
  window.addEventListener('cweb:notification-open', (e) => {
    const target = String(e.detail?.thread || '');
    const m = /^(?:jarvis|muse):(.*)$/.exec(target);
    if (!m || jarvisInitialized) return;
    pendingJarvisNotificationTid = m[1] || 'main';
    void tryInitJarvis().catch(() => {});
  });
  const loginModal = document.getElementById('loginModal');
  if (loginModal) {
    new MutationObserver(() => {
      if (loginModal.classList.contains('hidden')) tryInitJarvis().catch(() => {});
    }).observe(loginModal, { attributes: true, attributeFilter: ['class'] });
  }
}

async function fetchMuseConfigWithRetry() {
  const delays = [400, 1000, 2000, 3000];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const res = await fetch('/api/muse/config', { credentials: 'same-origin' });
      if (res.ok) return await res.json();
      if (res.status < 500 || attempt === delays.length) return null;
    } catch {
      if (attempt === delays.length) return null;
    }
    await new Promise((r) => setTimeout(r, delays[attempt]));
  }
  return null;
}

async function initJarvis() {
  const cfg = await fetchMuseConfigWithRetry();
  if (!cfg?.enabled) return false;

  const label = !cfg.label || cfg.label === 'J.A.R.V.I.S' ? 'Muse' : cfg.label;
  const cloudBrowserUrl = cfg.cloudBrowserUrl || '';
  if (labelSpan) labelSpan.textContent = label;
  openBtn.hidden = false;

  const byId = (id) => document.getElementById(id);
  const titleEl = byId('jarvisTitle');
  const workingDotEl = byId('jarvisWorkingDot');
  const statusDotEl = byId('jarvisStatusDot');
  const statusLineEl = byId('jarvisStatusLine');
  const quotaWrapEl = byId('jarvisQuotaWrap');
  const quotaPillEl = byId('jarvisQuotaPill');
  const quotaTierEl = byId('jarvisQuotaTier');
  const quotaValueEl = byId('jarvisQuotaValue');
  const quotaDotEl = byId('jarvisQuotaDot');
  const quotaPopoverEl = byId('jarvisQuotaPopover');
  const quotaPopTierEl = byId('jarvisQuotaPopTier');
  const quotaPopStateEl = byId('jarvisQuotaPopState');
  const quotaWeeklyLeftEl = byId('jarvisQuotaWeeklyLeft');
  const quotaWeeklyUsedEl = byId('jarvisQuotaWeeklyUsed');
  const quotaWeeklyBarEl = byId('jarvisQuotaWeeklyBar');
  const quotaWeeklyResetEl = byId('jarvisQuotaWeeklyReset');
  const quotaExtraCardEl = byId('jarvisQuotaExtraCard');
  const quotaExtraValEl = byId('jarvisQuotaExtraVal');
  const quotaPopNoticeEl = byId('jarvisQuotaPopNotice');
  const quotaRefreshBtn = byId('jarvisQuotaRefreshBtn');
  const quotaRefreshLabelEl = byId('jarvisQuotaRefreshLabel');
  const quotaOpenBillingBtn = byId('jarvisQuotaOpenBillingBtn');
  const quotaPopAccountEl = byId('jarvisQuotaPopAccount');
  const quotaPopSyncedEl = byId('jarvisQuotaPopSynced');
  const newBtn = byId('jarvisNewThread');
  const overflowMenu = byId('jarvisOverflowMenu');
  const renameForm = byId('jarvisRenameForm');
  const renameInput = byId('jarvisRenameInput');
  const renameCancel = byId('jarvisRenameCancel');
  const menuRenameBtn = byId('jarvisMenuRenameThread');
  const menuRemoveBtn = byId('jarvisMenuRemoveThread');
  const emptyStateEl = byId('jarvisEmptyState');
  const emptySyncBtn = byId('jarvisEmptySyncBtn');
  const emptyBranchBtn = byId('jarvisEmptyBranchBtn');
  const timelineEl = byId('jarvisTimeline');
  const jumpBottomBtn = byId('jarvisJumpBottom');
  const jumpLabelEl = byId('jarvisJumpLabel');
  const autoScrollBtn = byId('jarvisAutoScrollToggle');
  const autoScrollLabelEl = byId('jarvisAutoScrollLabel');
  const autoScrollStateEl = byId('jarvisAutoScrollState');
  const formEl = byId('jarvisComposerForm');
  const inputEl = byId('jarvisInput');
  const sendBtn = byId('jarvisSendBtn');
  const composerModeEl = byId('jarvisComposerMode');
  const attachBtn = byId('jarvisAttachBtn');
  const draftStore = createCompanionDraftStore('jarvis');
  const { addFiles, runUploadEntry } = createCompanionUploader({
    provider: 'muse', tr, toast: toast, getThreadId: () => currentThreadId,
    getAttachments: () => pendingAttachments, renderAttachments, saveCurrentDraft, draftStore,
  });
  let draftSaveTimer = null;
  const scopePillBtn = byId('jarvisScopePill');
  const fileInput = byId('jarvisFileInput');
  const attListEl = byId('jarvisAttachments');
  const interactionTrayEl = byId('jarvisInteractionTray');
  const mobileMenuBtn = byId('jarvisMobileMenu');
  const expandSidebarBtn = byId('jarvisExpandSidebar');

  const mediaModal = byId('jarvisMediaModal');
  const mediaClose = byId('jarvisMediaClose');
  const mediaPreviewImg = byId('jarvisMediaPreviewImg');
  const mediaDownload = byId('jarvisMediaDownload');

  const THREAD_STORAGE_KEY = 'cweb_jarvis_thread_v1';
  const AUTO_SCROLL_KEY = 'cweb_auto_scroll_v1';

  if (titleEl) titleEl.textContent = label;

  const mediaFocus = mediaModal ? createOverlayFocus({
    document,
    panel: mediaModal,
    background: [shell],
    initialFocus: mediaClose,
    media: { matches: true },
  }) : null;

  function openMediaModal(url, name = '') {
    if (!mediaModal || !mediaPreviewImg || !url) return;
    mediaPreviewImg.src = url;
    mediaPreviewImg.alt = name || label;
    if (mediaDownload) {
      mediaDownload.href = url;
      mediaDownload.setAttribute('download', name || 'image.png');
    }
    mediaModal.classList.remove('hidden');
    mediaModal.setAttribute('aria-hidden', 'false');
    mediaFocus?.open();
  }

  function closeMediaModal() {
    if (!mediaModal) return;
    mediaModal.classList.add('hidden');
    mediaModal.setAttribute('aria-hidden', 'true');
    if (mediaPreviewImg) mediaPreviewImg.removeAttribute('src');
    mediaFocus?.close();
  }

  window.__cwebOpenMediaModal = openMediaModal;
  mediaClose?.addEventListener('click', closeMediaModal);
  mediaModal?.addEventListener('click', (e) => { if (e.target === mediaModal) closeMediaModal(); });

  for (const [srcId, dstEl] of [['menuToggle', mobileMenuBtn], ['expandSidebar', expandSidebarBtn]]) {
    const srcEl = byId(srcId);
    if (srcEl && dstEl) {
      const syncAttr = () => {
        const val = srcEl.getAttribute('data-sidebar-activity');
        if (val) dstEl.setAttribute('data-sidebar-activity', val);
        else dstEl.removeAttribute('data-sidebar-activity');
      };
      syncAttr();
      new MutationObserver(syncAttr).observe(srcEl, { attributes: true, attributeFilter: ['data-sidebar-activity'] });
    }
  }

  let active = false;
  let sending = false;
  let syncing = false;
  let creatingThread = false;
  let deletingThreadId = null;
  let armedDelete = null; // { key, tid, timer }
  let currentThreadId = 'main';
  try {
    const saved = localStorage.getItem(THREAD_STORAGE_KEY) || '';
    if (saved && /^[A-Za-z0-9_-]{1,80}$/.test(saved)) currentThreadId = saved;
  } catch {}

  let threads = [{ id: 'main', title: tr('主对话', 'Main'), is_main: true, message_count: 0, unread_count: 0, unread_proactive_count: 0, pending_interactions: 0 }];
  let messages = [];
  let pendingState = null;
  let activeRunsByThread = {};
  if (window.__cwebJarvisActiveRun?.thread_id) {
    activeRunsByThread[window.__cwebJarvisActiveRun.thread_id] = { ...window.__cwebJarvisActiveRun };
  }
  let pendingInteractions = Array.isArray(window.__cwebJarvisInteractions) ? window.__cwebJarvisInteractions.slice() : [];
  let accountOk = false;
  let hookOnline = false;
  let hookPollOnline = false;
  let mcpActive = false;
  let warmOnline = false;
  let lastHookPoll = null;
  let lastMcpActivity = null;
  let accountLabel = tr('正在连接 Muse…', 'Connecting to Muse…');
  let latestUsage = null;
  let pendingAttachments = [];
  let unreadProactiveFallback = 0;

  let autoScrollEnabled = true;
  try { autoScrollEnabled = localStorage.getItem(AUTO_SCROLL_KEY) !== '0'; } catch {}
  const timelineScroll = createTimelineScrollController(timelineEl, {
    nearThreshold: 88,
    isAutoScrollEnabled: () => autoScrollEnabled,
    onStateChange: () => updateJumpButton(),
  });

  function persistCurrentThread() {
    window.__cwebJarvisActiveThread = currentThreadId || 'main';
    try { localStorage.setItem(THREAD_STORAGE_KEY, currentThreadId || 'main'); } catch {}
  }
  persistCurrentThread();

  function toast(msg, kind = '') {
    const region = byId('toastRegion');
    if (!region || !msg) return;
    if (!kind) {
      for (const prev of region.querySelectorAll('.toast:not(.error):not(.warning)')) {
        if (!prev.querySelector('.toast-action')) prev.remove();
      }
    }
    const el = document.createElement('div');
    el.className = kind ? `toast ${kind}` : 'toast';
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const copy = document.createElement('span');
    copy.className = 'toast-copy';
    copy.textContent = msg;
    el.appendChild(copy);
    region.appendChild(el);
    setTimeout(() => el.remove(), kind === 'error' ? 4500 : 2600);
  }

  async function apiJson(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body !== undefined && !('Content-Type' in headers) && !('content-type' in headers)) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(path, {
      credentials: 'same-origin',
      ...opts,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.detail || data.message || `HTTP ${res.status}`);
    return data;
  }

  function sanitizeExternalUrl(raw) {
    const s = String(raw || '').trim();
    if (/^https?:\/\//i.test(s)) return s;
    return '';
  }

  function formatTime(tsOrIso) {
    if (!tsOrIso) return '';
    try {
      const ms = typeof tsOrIso === 'number'
        ? (tsOrIso > 1e12 ? tsOrIso : tsOrIso * 1000)
        : Date.parse(String(tsOrIso));
      if (!Number.isFinite(ms)) return '';
      return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    } catch {
      return '';
    }
  }

  function currentActiveRun() {
    return activeRunsByThread[currentThreadId] || null;
  }

  function anyActiveRun() {
    return activeRunsByThread[currentThreadId] || Object.values(activeRunsByThread)[0] || null;
  }

  function isCurrentRunBusy() {
    const r = currentActiveRun();
    return Boolean(r && r.status !== 'error');
  }

  function isApprovalHintRun(run) {
    return isNativeApprovalConfirmedRun(run);
  }

  function runIndicator(run) {
    if (!run) return '';
    if (run.status === 'error') return 'error';
    if (run.status === 'waiting_input' || run.status === 'completed') return 'is-waiting';
    if (run.status === 'waiting_hook') return 'is-waiting';
    if (isApprovalHintRun(run)) return 'is-waiting';
    return 'is-working';
  }

  function runLabel(run) {
    return companionRunLabel('muse', run, tr);
  }

  function updateHookStatus(doorbell) {
    hookOnline = Boolean(doorbell?.online);
    hookPollOnline = Boolean(doorbell?.hookPollOnline ?? doorbell?.online);
    mcpActive = Boolean(doorbell?.mcpActive);
    warmOnline = Boolean(doorbell?.warmOnline);
    lastHookPoll = doorbell?.lastPollAt || null;
    lastMcpActivity = doorbell?.lastMcpActivityAt || null;
  }

  function serverUnreadTotals() {
    let total = 0;
    let proactive = 0;
    for (const t of threads) {
      total += Number(t?.unread_count || 0);
      proactive += Number(t?.unread_proactive_count || 0);
    }
    return { total, proactive };
  }

  function cloneInteractionList(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((item) => item && typeof item === 'object' && item.id && (!item.status || item.status === 'pending'))
      .map((item) => ({
        ...item,
        kind: String(item.kind || 'approval'),
        blocking: Boolean(item.blocking || item.kind === 'approval'),
        thread_id: String(item.thread_id || 'main'),
        title: String(item.title || ''),
        description: String(item.description || ''),
        url: item.url ? sanitizeExternalUrl(item.url) : '',
        buttons: Array.isArray(item.buttons)
          ? item.buttons.filter((b) => b && typeof b === 'object' && b.label).map((b, idx) => ({
            id: String(b.id || `btn_${idx}`),
            label: String(b.label),
            tone: String(b.tone || 'default'),
          }))
          : [],
      }));
  }

  function visibleInteractionsForCurrentThread() {
    return pendingInteractions.filter((it) => !it.thread_id || it.thread_id === currentThreadId);
  }

  function getBlockingInteractionForCurrentThread() {
    return visibleInteractionsForCurrentThread().find((it) => it.blocking) || null;
  }

  function getAttentionInteraction() {
    return pendingInteractions.find((it) => it.kind === 'approval')
      || pendingInteractions.find((it) => it.kind === 'takeover')
      || pendingInteractions[0]
      || null;
  }

  let quotaPopoverOpen = false;
  let quotaRefreshing = false;

  function formatMuseSyncAge(ts) {
    const ms = typeof ts === 'number' ? ts : Date.parse(String(ts || ''));
    if (!Number.isFinite(ms)) return tr('尚未同步', 'Not synced yet');
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 45) return tr('刚刚', 'just now');
    const min = Math.floor(sec / 60);
    if (min < 60) return tr(`${min} 分钟前`, `${min}m ago`);
    const hr = Math.floor(min / 60);
    if (hr < 24) return tr(`${hr} 小时前`, `${hr}h ago`);
    const days = Math.floor(hr / 24);
    return tr(`${days} 天前`, `${days}d ago`);
  }

  function formatMuseResetTime(raw) {
    if (!raw) return '';
    const ms = Date.parse(String(raw));
    if (!Number.isFinite(ms)) return String(raw);
    try {
      const d = new Date(ms);
      const formatted = d.toLocaleString(isEn() ? 'en-US' : 'zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      return tr(`重置时间：${formatted}`, `Resets ${formatted}`);
    } catch {
      return String(raw);
    }
  }

  function closeQuotaPopover() {
    if (!quotaPopoverEl || !quotaPillEl) return;
    quotaPopoverOpen = false;
    quotaPopoverEl.hidden = true;
    quotaPillEl.setAttribute('aria-expanded', 'false');
  }

  function updateQuotaFromPlatform(museUsage) {
    if (!museUsage || typeof museUsage !== 'object') return;
    latestUsage = museUsage;
    renderQuotaPill();
    renderStatusChrome();
  }

  function renderQuotaPill() {
    if (!quotaPillEl) return;
    const u = latestUsage && typeof latestUsage === 'object' ? latestUsage : null;
    const win = Array.isArray(u?.windows) ? u.windows[0] : null;
    const rawPct = win && typeof win.remainingPercent === 'number'
      ? Math.round(Math.max(0, Math.min(100, win.remainingPercent)))
      : (typeof u?.weekly_remaining_percent === 'number'
        ? Math.round(Math.max(0, Math.min(100, u.weekly_remaining_percent)))
        : null);
    const usedPct = rawPct !== null ? Math.max(0, Math.min(100, 100 - rawPct)) : null;
    const resetPassed = Boolean(u?.resetPassed || u?.reset_passed);
    const planLabel = String(u?.plan || u?.plan_name || '').trim();
    const shortTier = planLabel ? planLabel.replace(/^Meta\s+/i, '').slice(0, 10).toUpperCase() : 'MUSE';
    const isHookLive = Boolean(hookOnline);

    const tone = resetPassed
      ? 'warn'
      : (rawPct === null ? 'neutral' : (rawPct <= 15 ? 'low' : (rawPct <= 35 ? 'warn' : 'ok')));
    quotaPillEl.dataset.tone = tone;

    if (quotaTierEl) {
      quotaTierEl.textContent = shortTier;
      quotaTierEl.hidden = !shortTier;
    }
    if (quotaValueEl) {
      if (resetPassed) {
        quotaValueEl.textContent = isMobileViewport() ? tr('已重置', 'Reset') : tr('周期已重置', 'Quota reset');
      } else if (rawPct !== null) {
        quotaValueEl.textContent = isMobileViewport() ? `${rawPct}%` : tr(`周余 ${rawPct}%`, `${rawPct}% left`);
      } else {
        quotaValueEl.textContent = quotaRefreshing ? '…' : tr('额度', 'Quota');
      }
    }
    if (quotaDotEl) {
      quotaDotEl.className = `companion-quota-dot${tone === 'low' ? ' is-low' : (tone === 'warn' ? ' is-warn' : (isHookLive ? ' is-live' : ''))}`;
    }
    const extraVal = String(u?.extraLeft || u?.additional_tokens_left || '').trim();
    quotaPillEl.title = rawPct !== null
      ? tr(`Meta Muse 每周剩余 ${rawPct}%${extraVal ? ` · 额外包 ${extraVal}` : ''}（点击查看详情）`, `Meta Muse ${rawPct}% weekly left${extraVal ? ` · ${extraVal}` : ''}`)
      : tr('点击查看 Meta Muse 额度详情', 'View Meta Muse quota details');

    if (quotaPopTierEl) {
      quotaPopTierEl.textContent = shortTier;
      quotaPopTierEl.hidden = !shortTier;
    }
    if (quotaPopStateEl) {
      quotaPopStateEl.classList.toggle('is-live', isHookLive);
      quotaPopStateEl.textContent = isHookLive
        ? tr('Hook 在线', 'Hook online')
        : tr('待机', 'Standby');
    }
    if (quotaWeeklyLeftEl) {
      quotaWeeklyLeftEl.textContent = resetPassed
        ? tr('已重置', 'Reset')
        : (rawPct !== null ? tr(`剩余 ${rawPct}%`, `${rawPct}% left`) : '—');
    }
    if (quotaWeeklyUsedEl) {
      quotaWeeklyUsedEl.textContent = (!resetPassed && usedPct !== null) ? tr(`已用 ${usedPct}%`, `${usedPct}% used`) : '';
    }
    if (quotaWeeklyBarEl) {
      const barPct = resetPassed ? 100 : (rawPct !== null ? rawPct : 0);
      quotaWeeklyBarEl.style.width = `${barPct}%`;
      quotaWeeklyBarEl.className = `companion-quota-bar-fill${tone === 'low' ? ' is-low' : (tone === 'warn' ? ' is-warn' : '')}`;
    }
    if (quotaWeeklyResetEl) {
      const resetText = formatMuseResetTime(u?.weeklyReset || u?.weekly_resets_at);
      quotaWeeklyResetEl.textContent = resetPassed
        ? tr('本周期已重置，下次 Muse 上报后将自动更新', 'Cycle reset; updates on next Muse report')
        : (resetText || tr('每周滚动额度（由 Muse 自动上报）', 'Weekly rolling quota (reported by Muse)'));
    }
    if (quotaExtraCardEl && quotaExtraValEl) {
      if (extraVal) {
        quotaExtraCardEl.hidden = false;
        quotaExtraValEl.textContent = extraVal;
      } else {
        quotaExtraCardEl.hidden = true;
      }
    }
    if (quotaPopNoticeEl) {
      if (!u || (rawPct === null && !resetPassed)) {
        quotaPopNoticeEl.textContent = tr('暂未收到 Muse 官方额度上报（对话或巡检时会自动同步）。', 'Waiting for Muse official quota report.');
        quotaPopNoticeEl.hidden = false;
      } else {
        quotaPopNoticeEl.textContent = '';
        quotaPopNoticeEl.hidden = true;
      }
    }
    if (quotaRefreshBtn) {
      quotaRefreshBtn.disabled = quotaRefreshing;
      quotaRefreshBtn.classList.toggle('is-busy', quotaRefreshing);
    }
    if (quotaRefreshLabelEl) {
      quotaRefreshLabelEl.textContent = quotaRefreshing ? tr('刷新中…', 'Refreshing…') : tr('刷新额度', 'Refresh');
    }
    if (quotaPopAccountEl) {
      quotaPopAccountEl.textContent = String(u?.accountLabel || u?.source || 'Meta Muse').trim();
    }
    if (quotaPopSyncedEl) {
      quotaPopSyncedEl.textContent = `${tr('同步于 ', 'Synced ')}${formatMuseSyncAge(u?.at || u?.measured_at || u?.reported_at)}`;
    }
  }

  async function refreshMuseQuotaLive({ silent = false } = {}) {
    if (quotaRefreshing) return;
    quotaRefreshing = true;
    renderQuotaPill();
    try {
      const res = await fetch('/api/muse/quota', { credentials: 'same-origin' });
      const data = await res.json().catch(() => null);
      if (data?.doorbell) updateHookStatus(data.doorbell);
      if (data?.usage) {
        latestUsage = data.usage;
        if (!silent) toast(tr('Meta Muse 额度状态已刷新', 'Meta Muse quota refreshed'));
      } else if (!silent) {
        toast(tr('已检查最新状态，暂未收到新的 Muse 上报', 'Checked latest status; no new Muse report yet'));
      }
    } catch (err) {
      if (!silent) toast(tr('刷新 Muse 额度失败：', 'Muse quota refresh failed: ') + (err?.message || 'error'), 'error');
    } finally {
      quotaRefreshing = false;
      renderQuotaPill();
    }
  }

  quotaPillEl?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeOverflowMenu();
    quotaPopoverOpen = !quotaPopoverOpen;
    if (quotaPopoverEl) quotaPopoverEl.hidden = !quotaPopoverOpen;
    quotaPillEl.setAttribute('aria-expanded', quotaPopoverOpen ? 'true' : 'false');
    if (quotaPopoverOpen) renderQuotaPill();
  });
  quotaPopoverEl?.addEventListener('click', (e) => e.stopPropagation());
  quotaRefreshBtn?.addEventListener('click', () => void refreshMuseQuotaLive());
  quotaOpenBillingBtn?.addEventListener('click', () => {
    closeQuotaPopover();
    const btn = byId('openAccountUsage') || byId('accountUsageTrigger');
    if (btn) btn.click();
    else window.dispatchEvent(new CustomEvent('cweb:open-usage'));
  });
  document.addEventListener('click', (e) => {
    if (quotaPopoverOpen && quotaWrapEl && !quotaWrapEl.contains(e.target)) {
      closeQuotaPopover();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && quotaPopoverOpen) closeQuotaPopover();
  });
  window.addEventListener('resize', () => {
    if (active) renderQuotaPill();
  });

  window.addEventListener('cweb:platform-usage', (e) => {
    if (e.detail?.muse) updateQuotaFromPlatform(e.detail.muse);
  });
  if (window.__cwebPlatformUsage?.muse) {
    updateQuotaFromPlatform(window.__cwebPlatformUsage.muse);
  }
  renderQuotaPill();

  function saveCurrentDraft(tid = currentThreadId) {
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    draftStore.saveText(tid, inputEl?.value || '');
    draftStore.saveAttachments(tid, pendingAttachments);
  }

  function restoreThreadDraft(tid = currentThreadId) {
    if (inputEl) {
      inputEl.value = draftStore.readText(tid);
      resizeCompanionTextarea(inputEl);
    }
    pendingAttachments = draftStore.readAttachments(tid).slice();
    renderAttachments();
  }

  function switchCurrentThread(nextTid, { clearDeletedTid = '' } = {}) {
    const cleanNext = String(nextTid || 'main');
    const prevTid = currentThreadId;
    if (clearDeletedTid) {
      draftStore.clear(clearDeletedTid);
      holdQueue.setThreadQueue(clearDeletedTid, []);
    }
    if (cleanNext === prevTid) return false;
    if (!clearDeletedTid || clearDeletedTid !== prevTid) {
      saveCurrentDraft(prevTid);
    }
    currentThreadId = cleanNext;
    pendingState = null;
    messages = [];
    persistCurrentThread();
    restoreThreadDraft(cleanNext);
    holdQueue.render();
    return true;
  }

  function upsertUserMessage(serverMsg, optimisticId = '') {
    if (!serverMsg) return;
    serverMsg = latestCompanionMessage(messages.find(m => m.id === serverMsg.id), serverMsg);
    pendingState?.changes.set(serverMsg.id, serverMsg);
    if (optimisticId) {
      const optIdx = messages.findIndex((m) => m.id === optimisticId);
      if (optIdx >= 0) {
        const existingIdx = messages.findIndex((m) => m.id === serverMsg.id);
        if (existingIdx >= 0 && existingIdx !== optIdx) {
          messages.splice(optIdx, 1);
          messages[existingIdx > optIdx ? existingIdx - 1 : existingIdx] = serverMsg;
        } else {
          messages[optIdx] = serverMsg;
        }
        return;
      }
    }
    const exactIdx = messages.findIndex((m) => m.id === serverMsg.id);
    if (exactIdx >= 0) {
      messages[exactIdx] = serverMsg;
      return;
    }
    if (serverMsg.role === 'user') {
      const optMatch = messages.findIndex((m) => m._optimistic && m.role === 'user' && String(m.content || '') === String(serverMsg.content || ''));
      if (optMatch >= 0) {
        messages[optMatch] = serverMsg;
        return;
      }
    }
    messages.push(serverMsg);
  }

  function renderStatusChrome() {
    const anyRun = anyActiveRun();
    const curRun = currentActiveRun();
    const isWorking = runIndicator(anyRun) === 'is-working';
    const curWorking = runIndicator(curRun) === 'is-working';
    if (typeof holdQueue !== 'undefined') {
      holdQueue.render();
    }
    const pendingIntCount = pendingInteractions.length;
    const attn = getAttentionInteraction();
    const { total: serverUnread, proactive: serverUnreadProactive } = serverUnreadTotals();
    const effectiveUnreadProactive = Math.max(unreadProactiveFallback, serverUnreadProactive);
    const effectiveUnreadTotal = Math.max(effectiveUnreadProactive, serverUnread);

    openBtn.classList.toggle('is-working', isWorking);
    openBtn.classList.toggle('needs-attention', Boolean(attn));
    if (workingDotEl) workingDotEl.classList.toggle('hidden', !curWorking);

    if (navSubEl) {
      // Keep the provider visible even during a run. The dot and the live
      // workspace header carry status, with the same detail on the dock button.
      const win = latestUsage?.windows?.[0];
      const pctNote = win && !latestUsage?.resetPassed && typeof win.remainingPercent === 'number'
        ? tr(`周余 ${Math.round(win.remainingPercent)}%`, `${Math.round(win.remainingPercent)}% left`)
        : '';
      let status = '';
      if (pendingIntCount > 0) status = tr(`等待确认 (${pendingIntCount})`, `Needs action (${pendingIntCount})`);
      else if (effectiveUnreadProactive > 0) status = tr(`主动提醒 (${effectiveUnreadProactive})`, `Alert (${effectiveUnreadProactive})`);
      else if (effectiveUnreadTotal > 0) status = tr(`未读消息 (${effectiveUnreadTotal})`, `Unread (${effectiveUnreadTotal})`);
      else if (anyRun) status = runLabel(anyRun);
      else if (!accountOk) status = tr('未连接', 'Offline');
      const description = [label, 'Meta', status].filter(Boolean).join(' · ');
      openBtn.setAttribute('aria-label', description);
      openBtn.title = [description, accountLabel, pctNote].filter(Boolean).join(' · ');
      navSubEl.title = openBtn.title;
    }

    if (navDot) {
      navDot.className = 'jarvis-nav-dot';
      if (pendingIntCount > 0 || effectiveUnreadTotal > 0) navDot.classList.add('is-attention');
      else if (anyRun) navDot.classList.add(runIndicator(anyRun));
      else if (accountOk && hookOnline) navDot.classList.add('ready');
      else if (accountOk) navDot.classList.add('is-waiting');
      else navDot.classList.add('error');
    }

    const needMuseCheck = isApprovalHintRun(curRun);
    if (statusDotEl) {
      const dotMode = !accountOk
        ? 'error'
        : (needMuseCheck ? 'waiting' : ((hookOnline || curWorking || mcpActive) ? 'ready' : 'waiting'));
      statusDotEl.className = `connection-dot ${dotMode}`;
    }

    if (statusLineEl) {
      statusLineEl.removeAttribute('data-ui-zh');
      statusLineEl.removeAttribute('data-ui-en');
      statusLineEl.textContent = accountOk
        ? (needMuseCheck
          ? tr('可能需确认', 'May need approval')
          : (curWorking
            ? tr('处理中…', 'Working…')
            : (hookPollOnline
              ? (warmOnline ? tr('在线 · 热待命', 'Online · Warm') : tr('在线', 'Online'))
              : (mcpActive ? tr('执行中', 'Active') : tr('等待唤醒', 'Idle')))))
        : tr('离线', 'Offline');
      const time = formatTime(lastHookPoll);
      const mcpTime = formatTime(lastMcpActivity);
      statusLineEl.title = accountOk
        ? (needMuseCheck
          ? tr('Muse 可能需要授权，请查看会话中的提示', 'Muse may need permission. Check this chat.')
          : (hookPollOnline
            ? (warmOnline
                ? tr(`官方 MCP · 热会话待命中（追问免冷启动秒回）${time ? ` · ${time}` : ''}`, `Official MCP · Warm session ready (instant follow-up)${time ? ` · ${time}` : ''}`)
                : tr(`官方 MCP · 最近 Hook 轮询${time ? ` · ${time}` : ''}`, `Official MCP · Recent Hook poll${time ? ` · ${time}` : ''}`))
            : (mcpActive
              ? tr(`官方 MCP · 正在执行任务（最近 MCP 活动${mcpTime ? ` ${mcpTime}` : ''}）`, `Official MCP · Actively working${mcpTime ? ` (last MCP ${mcpTime})` : ''}`)
              : tr('官方 MCP · 暂无 Hook 轮询', 'Official MCP · No recent Hook poll'))))
        : tr('Muse MCP 未连接', 'Muse MCP disconnected');
    }

    const blocking = Boolean(getBlockingInteractionForCurrentThread());
    const curBusy = isCurrentRunBusy();
    if (composerModeEl) {
      composerModeEl.textContent = curBusy && !blocking ? tr('排队发送', 'Queue') : '';
      composerModeEl.classList.toggle('hidden', !curBusy || blocking);
    }
    if (sendBtn) {
      sendBtn.disabled = sending || blocking;
      const sendLabel = blocking
        ? tr('请先处理审批确认卡片', 'Resolve approval card first')
        : (curBusy ? tr(`排队发送给 ${label}`, `Queue message for ${label}`) : tr('发送', 'Send'));
      sendBtn.setAttribute('aria-label', sendLabel);
      sendBtn.title = blocking
        ? tr('请先处理上方的交互确认卡片', 'Resolve the pending approval card above first')
        : (curBusy ? tr('运行中发送 = 加入服务端待发队列', 'Send while running = add to server queue') : tr('发送', 'Send'));
    }
    if (inputEl) inputEl.disabled = false;
    if (attachBtn) attachBtn.disabled = sending;
    renderQuotaPill();
  }

  function closeRenameForm() {
    if (renameForm) renameForm.hidden = true;
  }

  function clearDeleteArm() {
    if (armedDelete?.timer) clearTimeout(armedDelete.timer);
    armedDelete = null;
  }

  const topicMenu = bindCompanionTopics({
    trigger: scopePillBtn, menu: overflowMenu, tr,
    onSelect(id) {
      switchCurrentThread(id);
      renderThreadSelectors();
      void loadState('force').catch(async (err) => {
        await new Promise((resolve) => setTimeout(resolve, 700));
        if (!active || currentThreadId !== id) return;
        try { await loadState('force'); } catch (retryErr) { toast(retryErr?.message || err?.message || '加载失败', 'error'); }
      });
    },
    onOpen: renderThreadSelectors,
    onDelete: requestDeleteThread,
    onClose() {
      closeRenameForm();
      clearDeleteArm();
    },
  });
  const closeOverflowMenu = topicMenu.close;

  function threadNeedsConfirm(tid) {
    if (!tid || tid === 'main') return false;
    const meta = threads.find((t) => t.id === tid);
    const count = tid === currentThreadId
      ? Math.max(Number(meta?.message_count || 0), messages.length)
      : Number(meta?.message_count || 0);
    return count > 0;
  }

  function renderThreadSelectors() {
    persistCurrentThread();
    topicMenu.render({ threads, currentThreadId, armedDelete, deletingThreadId });
  }

  function syncPlaceholderLang() {
    if (inputEl) inputEl.placeholder = tr(`给 ${label} 发送消息…`, `Message ${label}…`);
    if (renameInput) renameInput.placeholder = tr('输入新的话题名称…', 'Enter new topic name…');
    if (attachBtn) attachBtn.title = tr('点击添加或按 Ctrl+V 粘贴图片与文件', 'Attach or paste images & files');
    document.querySelectorAll('#jarvisWorkspace [data-ui-zh], #jarvisMediaModal [data-ui-zh]').forEach((node) => {
      node.textContent = isEn() ? (node.dataset.uiEn || node.textContent) : (node.dataset.uiZh || node.textContent);
    });
  }

  function renderAutoScrollUi() {
    if (jumpLabelEl) jumpLabelEl.textContent = tr('回到底部', 'Jump to latest');
    if (jumpBottomBtn) {
      const jt = tr('回到底部 ↓', 'Jump to latest ↓');
      jumpBottomBtn.title = jt;
      jumpBottomBtn.setAttribute('aria-label', jt);
    }
    if (!autoScrollBtn) return;
    autoScrollBtn.classList.toggle('active', autoScrollEnabled);
    autoScrollBtn.classList.toggle('inactive', !autoScrollEnabled);
    autoScrollBtn.setAttribute('aria-pressed', String(autoScrollEnabled));
    const hint = autoScrollEnabled
      ? tr('自动滚动：开 · 新内容会跟随到底部', 'Auto-scroll: on · new content follows the bottom')
      : tr('自动滚动：关 · 保留当前阅读位置', 'Auto-scroll: off · keep the current reading position');
    autoScrollBtn.title = hint;
    autoScrollBtn.setAttribute('aria-label', hint);
    if (autoScrollLabelEl) autoScrollLabelEl.textContent = tr('自动滚动', 'Auto-scroll');
    if (autoScrollStateEl) autoScrollStateEl.textContent = autoScrollEnabled ? tr('开', 'On') : tr('关', 'Off');
  }

  function setJarvisAutoScroll(next, syncPeer = true) {
    autoScrollEnabled = Boolean(next);
    try { localStorage.setItem(AUTO_SCROLL_KEY, autoScrollEnabled ? '1' : '0'); } catch {}
    renderAutoScrollUi();
    if (syncPeer) {
      const mainBtn = byId('autoScrollToggle');
      if (mainBtn && (mainBtn.getAttribute('aria-pressed') === 'true') !== autoScrollEnabled) {
        mainBtn.click();
      }
    }
    if (autoScrollEnabled && timelineEl) {
      timelineScroll.scrollToBottom({ force: true, immediate: true, respectTouch: false });
    }
  }

  autoScrollBtn?.addEventListener('click', () => setJarvisAutoScroll(!autoScrollEnabled, true));
  window.addEventListener('cweb:auto-scroll-changed', (e) => {
    const next = Boolean(e.detail?.enabled);
    if (next !== autoScrollEnabled) {
      autoScrollEnabled = next;
      renderAutoScrollUi();
    }
  });
  window.addEventListener('storage', (e) => {
    if (e.key === AUTO_SCROLL_KEY) {
      autoScrollEnabled = e.newValue !== '0';
      renderAutoScrollUi();
    }
  });
  renderAutoScrollUi();

  new MutationObserver(() => {
    syncPlaceholderLang();
    renderStatusChrome();
    renderThreadSelectors();
    renderAutoScrollUi();
    renderInteractions();
    if (active) renderTimeline({ scroll: 'preserve' });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });

  function updateJumpButton() {
    if (!timelineEl || !jumpBottomBtn) return;
    const hasTurns = !timelineEl.classList.contains('hidden') && timelineEl.childElementCount > 0;
    jumpBottomBtn.classList.toggle('hidden', !hasTurns || !timelineScroll.shouldShowJumpBottom());
  }

  jumpBottomBtn?.addEventListener('click', () => {
    if (!timelineEl) return;
    timelineScroll.scrollToBottom({ force: true, immediate: true, respectTouch: false });
  });

  function renderAttachments() {
    renderCompanionAttachmentTray({
      containerEl: attListEl,
      attachments: pendingAttachments,
      hideMode: 'hiddenClass',
      chipClass: 'jarvis-att-chip',
      mediaUrlFor: (att) => att.url || (att.stored_name ? `/api/muse/media/${encodeURIComponent(att.stored_name)}` : ''),
      onRemove: (idx) => {
        pendingAttachments.splice(idx, 1);
        renderAttachments();
        saveCurrentDraft();
      },
      onRetry: (att) => {
        void runUploadEntry(att);
      },
      tr,
    });
  }


  attachBtn?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = '';
  });
  inputEl?.addEventListener('paste', (e) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    if (addFiles(files) > 0) toast(tr('已粘贴附件', 'Attachment pasted'));
  });
  formEl?.addEventListener('dragover', (e) => {
    e.preventDefault();
    formEl.classList.add('drag-over');
  });
  formEl?.addEventListener('dragleave', () => formEl.classList.remove('drag-over'));
  formEl?.addEventListener('drop', (e) => {
    e.preventDefault();
    formEl.classList.remove('drag-over');
    addFiles(e.dataTransfer?.files);
  });

  const showInteractions = createInteractionTray({
    tray: interactionTrayEl, provider: 'muse', apiJson, tr, notify: toast, viewerUrl: cloudBrowserUrl,
    onResolved(data, choice) {
      pendingInteractions = Array.isArray(data.pending_interactions)
        ? cloneInteractionList(data.pending_interactions)
        : pendingInteractions.filter(item => item.id !== choice.interaction_id);
      window.__cwebJarvisInteractions = pendingInteractions;
      if (Array.isArray(data.messages) && choice.thread_id === currentThreadId &&
          (!data.active_thread_id || data.active_thread_id === currentThreadId)) {
        messages = data.messages;
      }
      renderInteractions();
      renderStatusChrome();
      renderTimeline({ scroll: 'auto' });
    },
  });
  function renderInteractions() {
    showInteractions(pendingInteractions, currentThreadId);
  }

  function buildMediaGrid(items) {
    if (!Array.isArray(items) || !items.length) return null;
    const grid = document.createElement('div');
    grid.className = 'jarvis-media-grid';
    for (const item of items) {
      if (!item?.url) continue;
      if (item.kind === 'file') continue;
      const card = document.createElement('div');
      card.className = 'jarvis-media-card';
      if (item.kind === 'video') {
        const v = document.createElement('video');
        v.controls = true;
        v.playsInline = true;
        v.preload = 'metadata';
        v.src = item.url;
        card.appendChild(v);
      } else {
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = item.url;
        img.alt = item.name || label;
        img.setAttribute('data-jarvis-zoom', item.url);
        img.setAttribute('data-jarvis-name', item.name || 'muse-image.png');
        card.appendChild(img);
      }
      grid.appendChild(card);
    }
    return grid.childElementCount ? grid : null;
  }

  function renderTimeline({ scroll = 'auto' } = {}) {
    if (!timelineEl || !emptyStateEl) return;
    const prevTop = timelineEl.scrollTop;
    const curRun = currentActiveRun();
    const hasMessages = messages.length > 0;
    const showEmpty = !hasMessages && !curRun;
    emptyStateEl.classList.toggle('hidden', !showEmpty);
    timelineEl.classList.toggle('hidden', showEmpty);

    emptyStateEl.querySelector('.companion-website-request')?.remove();
    if (showEmpty) {
      if (cfg.embedded) appendWebsiteReview(emptyStateEl, 'muse', tr, null);
      timelineEl.replaceChildren();
      updateJumpButton();
      return;
    }

    const frag = document.createDocumentFragment();
    const { entries, activeAnchorId } = companionTimeline(messages, currentThreadId, curRun);
    let activeTurnEl = null;
    for (const { message: m, time } of entries) {
      const turn = document.createElement('div');
      turn.className = 'turn-block jarvis-turn';
      const isUser = m.role === 'user';
      const row = document.createElement('article');
      row.className = isUser ? 'message user jarvis-msg' : 'message agent jarvis-msg assistant';
      if (m._optimistic) row.classList.add('pending');
      row.dataset.messageId = m.id || '';

      if (isUser) {
        appendCompanionUser(row, m, { provider: 'muse', prefix: 'jarvis', tr });
        const actions = document.createElement('div');
        actions.className = 'message-actions';
        const tStr = formatTime(time);
        if (tStr) {
          const tm = document.createElement('span');
          tm.className = 'jarvis-time';
          tm.textContent = tStr;
          actions.appendChild(tm);
        }
        if (m.turn_status) {
          const tag = document.createElement('span');
          tag.className = 'jarvis-delivery-tag';
          if (m.turn_status === 'replied') {
            tag.classList.add('ok');
            tag.textContent = tr('✓ 已回复', '✓ Replied');
          } else if (m.turn_status === 'working') {
            tag.classList.add('working');
            const time = formatTime(m.picked_up_at);
            tag.textContent = time ? tr(`Muse 已接单 · ${time}`, `Picked up · ${time}`) : tr('Muse 已接单', 'Picked up');
          } else if (m.turn_status === 'expired') {
            tag.classList.add('warn');
            tag.textContent = tr('已接单 · 结果未确认', 'Picked up · Outcome unconfirmed');
          } else if (m.turn_status === 'failed') {
            tag.classList.add('warn');
            tag.textContent = tr('Muse 报告执行失败', 'Muse reported an execution error');
          } else if (m.turn_status === 'sending') {
            tag.textContent = tr('发送中…', 'Sending…');
          } else if (m.turn_status === 'awaiting_reply') {
            tag.textContent = tr('Muse 已报告完成 · 等待最终回复', 'Completion reported · Awaiting final reply');
          } else {
            tag.classList.add('warn');
            tag.textContent = hookOnline
              ? (warmOnline
                ? tr('⚡ 热待命秒接中', '⚡ Waking warm session')
                : tr('⏳ 等待 Hook 唤醒', '⏳ Waking Hook'))
              : tr('⏳ 等待 Hook 轮询', '⏳ Waiting for a Hook poll');
          }
          if (m.queued_while_running && m.turn_status === 'pending') {
            tag.classList.remove('ok');
            tag.classList.add('warn');
            tag.textContent = tr('⏳ 已排队 · 中途指令', '⏳ Queued · Steering');
          }
          decorateDelivery(tag, m, tr);
          actions.appendChild(tag);
          if ((m.turn_status === 'pending' || m.turn_status === 'expired') && m.id) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'jarvis-resend-btn';
            retry.textContent = tr('重响门铃', 'Re-ring');
            retry.addEventListener('click', async () => {
              retry.disabled = true;
              try {
                const r = await apiJson('/api/muse/resend', {
                  method: 'POST',
                  body: JSON.stringify({ message_id: m.id }),
                });
                if (r.run) activeRunsByThread[currentThreadId] = r.run;
                toast(tr('已重新触发门铃通知 Muse', 'Re-rang Muse doorbell'));
                renderStatusChrome();
                renderTimeline({ scroll: 'preserve' });
              } catch (err) {
                retry.disabled = false;
                toast(err.message || tr('重推失败', 'Retry failed'), 'error');
              }
            });
            actions.appendChild(retry);
          }
        }
        if (m.content) {
          const cp = document.createElement('button');
          cp.type = 'button';
          cp.className = 'message-copy';
          cp.setAttribute('data-jarvis-copy', m.content);
          cp.textContent = tr('复制', 'Copy');
          actions.appendChild(cp);
        }
        row.appendChild(actions);
      } else {
        renderCompanionReply(row, m, {
          provider: 'muse', prefix: 'jarvis', displayName: label, tr, lang: isEn() ? 'en' : 'zh', cloudBrowserUrl,
          sentAt: formatTime(time), updatedAt: formatTime(m.updated_at),
          mediaGrid: buildMediaGrid,
          onFollowup: text => sendMessage(text, { fromFollowup: true }),
        });
      }

      turn.appendChild(row);
      frag.appendChild(turn);
      if (activeAnchorId && m.id === activeAnchorId) activeTurnEl = turn;
    }

    renderCompanionTimelineRun(timelineEl, frag, 'muse', currentThreadId, curRun, {
      embedded: cfg.embedded, apiJson, tr, toast, timelineScroll, anchor: activeTurnEl,
      refresh: () => currentThreadId === curRun.thread_id ? loadState('preserve') : Promise.resolve(),
    });
    if (scroll === 'force' || (scroll === 'auto' && timelineScroll.canAutoFollow())) {
      timelineScroll.scrollToBottom({ force: scroll === 'force', immediate: scroll === 'force' });
    } else {
      const maxTop = Math.max(0, timelineEl.scrollHeight - timelineEl.clientHeight);
      if (!timelineScroll.isTouching()) timelineScroll.syncScrollPosition(Math.min(prevTop, maxTop));
      else updateJumpButton();
    }
  }

  timelineEl?.addEventListener('click', async (e) => {
    const imgEl = e.target.closest?.('[data-jarvis-zoom]');
    if (imgEl) {
      openMediaModal(imgEl.getAttribute('data-jarvis-zoom'), imgEl.getAttribute('data-jarvis-name') || '');
      return;
    }
    const codeBtn = e.target.closest?.('[data-copy-code]');
    if (codeBtn) {
      const text = codeBtn.closest('.code-block')?.querySelector('code')?.textContent || '';
      if (text) {
        const ok = await copyText(text);
        if (ok) {
          const prev = codeBtn.textContent;
          codeBtn.textContent = tr('已复制', 'Copied');
          setTimeout(() => { codeBtn.textContent = prev; }, 1400);
        } else {
          toast(tr('复制失败', 'Copy failed'), 'error');
        }
      }
      return;
    }
    const msgBtn = e.target.closest?.('[data-jarvis-copy]');
    if (msgBtn) {
      const raw = msgBtn.getAttribute('data-jarvis-copy') || '';
      const ok = await copyText(raw);
      toast(ok ? tr('已复制消息', 'Message copied') : tr('复制失败', 'Copy failed'), ok ? '' : 'error');
    }
  });

  function syncRunsFromThreads(list, skipThreadId = '') {
    if (!Array.isArray(list)) return;
    for (const t of list) {
      if (skipThreadId && t.id === skipThreadId) continue;
      if (t?.active_run) activeRunsByThread[t.id] = t.active_run;
      else if (t?.id && activeRunsByThread[t.id] && t.id !== currentThreadId) delete activeRunsByThread[t.id];
    }
  }

  async function loadState(scroll = 'force') {
    const requestedTid = currentThreadId;
    const request = { changes: new Map(), runChanged: false };
    pendingState = request;
    let data;
    try {
      data = await apiJson(`/api/muse/state?thread_id=${encodeURIComponent(requestedTid)}`);
    } catch (err) {
      if (pendingState !== request) return;
      pendingState = null;
      throw err;
    }
    if (pendingState !== request) return;
    pendingState = null;
    if (requestedTid !== currentThreadId) return;
    accountOk = Boolean(data.account_ok);
    updateHookStatus(data.doorbell);
    accountLabel = data.account_label || accountLabel;
    if (data.usage) latestUsage = data.usage;
    if (Array.isArray(data.threads)) {
      threads = data.threads;
      unreadProactiveFallback = 0;
      syncRunsFromThreads(threads, request.runChanged ? currentThreadId : '');
      if (currentThreadId !== 'main' && !threads.some((t) => t.id === currentThreadId)) {
        switchCurrentThread('main', { clearDeletedTid: currentThreadId });
        return loadState(scroll);
      }
    }
    if (Array.isArray(data.messages)) {
      const liveOptimistic = sending ? messages.filter((m) => m._optimistic && m.thread_id === currentThreadId) : [];
      messages = mergeCompanionSnapshot(data.messages, request.changes);
      for (const opt of liveOptimistic) {
        if (!messages.some((m) => m.role === 'user' && String(m.content || '') === String(opt.content || ''))) {
          messages.push(opt);
        }
      }
    }
    if (!request.runChanged) {
      if (data.active_run) activeRunsByThread[currentThreadId] = data.active_run;
      else delete activeRunsByThread[currentThreadId];
    }
    if (Array.isArray(data.queue)) holdQueue.setThreadQueue(currentThreadId, data.queue);
    if (Array.isArray(data.pending_interactions)) {
      pendingInteractions = cloneInteractionList(data.pending_interactions);
      window.__cwebJarvisInteractions = pendingInteractions;
    }
    syncPlaceholderLang();
    renderStatusChrome();
    renderThreadSelectors();
    renderInteractions();
    if (scroll !== 'none') renderTimeline({ scroll });
  }

  const holdQueue = createCompanionQueue({
    containerEl: byId('jarvisQueueTray'),
    queueUrl: '/api/muse/queue',
    apiJson,
    getThreadId: () => currentThreadId,
    isRunning: () => isCurrentRunBusy(),
    isBlocked: () => Boolean(getBlockingInteractionForCurrentThread()),
    onDispatched: (res, { threadId }) => {
      if (res?.message && threadId === currentThreadId) {
        upsertUserMessage(res.message);
      }
      if (res?.run) activeRunsByThread[threadId] = res.run;
      renderStatusChrome();
      if (threadId === currentThreadId) renderTimeline({ scroll: 'force' });
    },
    onRestoreDraft: (item) => {
      mergeRestoredDraftText(inputEl, item.text || '', { focus: true });
      if (item.attachments?.length) {
        const restored = item.attachments.map((a) => ({
          ...a,
          url: a.url || (a.stored_name ? `/api/muse/media/${encodeURIComponent(a.stored_name)}` : ''),
          uploadStatus: 'uploaded',
          uploadProgress: 1,
          uploadError: '',
        }));
        pendingAttachments = [...restored, ...pendingAttachments];
        renderAttachments();
      }
      saveCurrentDraft();
    },
    onToast: (msg, kind) => toast(msg, kind),
    tr,
  });

  async function waitForPendingUploads(list, expectedTid) {
    const inflight = list.filter((a) => (a.uploadStatus === 'queued' || a.uploadStatus === 'uploading') && a._uploadPromise);
    if (!inflight.length) return true;
    await Promise.allSettled(inflight.map((a) => a._uploadPromise));
    return currentThreadId === expectedTid;
  }

  async function sendMessage(overrideText = null, opts = {}) {
    if (sending) return;
    if (getBlockingInteractionForCurrentThread()) {
      toast(tr('请先处理上方的审批确认卡片，再发送消息', 'Resolve the pending approval card above first'), 'error');
      return;
    }
    const fromFollowup = Boolean(opts.fromFollowup);
    const targetTid = currentThreadId;
    const rawAttachments = fromFollowup
      ? []
      : (Array.isArray(opts.attachmentsOverride) ? [...opts.attachmentsOverride] : [...pendingAttachments]);

    const hasInflight = rawAttachments.some((a) => a.uploadStatus === 'queued' || a.uploadStatus === 'uploading');
    if (hasInflight) {
      sending = true;
      renderStatusChrome();
      try {
        const stillSameThread = await waitForPendingUploads(rawAttachments, targetTid);
        if (!stillSameThread) return;
      } finally {
        sending = false;
        renderStatusChrome();
      }
    }

    const effectiveAtts = fromFollowup
      ? []
      : (Array.isArray(opts.attachmentsOverride)
        ? opts.attachmentsOverride.filter((a) => !a._cancelled)
        : pendingAttachments.filter((a) => !a._cancelled));
    if (effectiveAtts.some((a) => a.uploadStatus === 'uploading' || a.uploadStatus === 'queued')) {
      toast(tr('请等待附件上传完成后再发送', 'Please wait for attachments to finish uploading'), 'warning');
      return;
    }
    if (effectiveAtts.some((a) => a.uploadStatus === 'error')) {
      toast(tr('有附件上传失败，请先重试或移除', 'Some attachments failed to upload; retry or remove them first'), 'error');
      return;
    }

    const text = String(overrideText !== null ? overrideText : (inputEl?.value || '')).trim();
    if (!text && !effectiveAtts.length) return;

    const attachmentsPayload = effectiveAtts
      .filter((a) => a.stored_name)
      .map((a) => ({
        name: a.name,
        stored_name: a.stored_name,
        mime: a.mime,
        size: a.size,
        is_image: Boolean(a.is_image || String(a.mime || '').toLowerCase().startsWith('image/')),
        url: a.url || `/api/muse/media/${encodeURIComponent(a.stored_name)}`,
      }));

    const prevText = (!fromFollowup && overrideText === null) ? (inputEl?.value || '') : null;
    const shouldClearComposer = !fromFollowup && overrideText === null;
    const shouldClearAttachments = !fromFollowup && !Array.isArray(opts.attachmentsOverride);

    if (!opts.forceSend && isCurrentRunBusy()) {
      sending = true;
      renderStatusChrome();
      if (shouldClearComposer && inputEl) {
        inputEl.value = '';
        resizeCompanionTextarea(inputEl);
      }
      if (shouldClearAttachments) {
        pendingAttachments = [];
        renderAttachments();
      }
      if (shouldClearComposer || shouldClearAttachments) draftStore.clear(targetTid);
      try {
        await holdQueue.enqueue({ threadId: targetTid, text, attachments: attachmentsPayload });
      } catch (err) {
        if (currentThreadId === targetTid) {
          if (prevText !== null) mergeRestoredDraftText(inputEl, prevText, { focus: false });
          if (shouldClearAttachments && effectiveAtts.length) {
            pendingAttachments = [...effectiveAtts, ...pendingAttachments];
            renderAttachments();
          }
          saveCurrentDraft(targetTid);
        }
        toast(err.message || tr('加入排队失败', 'Failed to queue message'), 'error');
      } finally {
        sending = false;
        renderStatusChrome();
      }
      return;
    }

    const optimisticId = `local_opt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const optimisticMsg = {
      id: optimisticId,
      thread_id: targetTid,
      role: 'user',
      content: text,
      attachments: attachmentsPayload,
      created_at: new Date().toISOString(),
      turn_status: 'sending',
      _optimistic: true,
    };

    sending = true;
    renderStatusChrome();
    if (shouldClearComposer && inputEl) {
      inputEl.value = '';
      resizeCompanionTextarea(inputEl);
    }
    if (shouldClearAttachments) {
      pendingAttachments = [];
      renderAttachments();
    }
    if (shouldClearComposer || shouldClearAttachments) draftStore.clear(targetTid);
    if (currentThreadId === targetTid) {
      messages.push(optimisticMsg);
      renderTimeline({ scroll: 'force' });
    }

    try {
      const res = await apiJson('/api/muse/send', {
        method: 'POST',
        body: JSON.stringify({
          thread_id: targetTid,
          text,
          attachments: attachmentsPayload.map((a) => ({
            name: a.name,
            stored_name: a.stored_name,
            mime: a.mime,
            size: a.size,
          })),
        }),
      });
      if (currentThreadId === targetTid) {
        if (res.message) upsertUserMessage(res.message, optimisticId);
        else messages = messages.filter((m) => m.id !== optimisticId);
      }
      if (acceptsRun(messages, res.run)) {
        activeRunsByThread[targetTid] = res.run;
        if (pendingState && currentThreadId === targetTid) pendingState.runChanged = true;
      }
      renderStatusChrome();
      if (currentThreadId === targetTid) renderTimeline({ scroll: 'auto' });
    } catch (err) {
      messages = messages.filter((m) => m.id !== optimisticId);
      if (currentThreadId === targetTid) {
        if (prevText !== null) mergeRestoredDraftText(inputEl, prevText, { focus: false });
        if (shouldClearAttachments && effectiveAtts.length) {
          pendingAttachments = [...effectiveAtts, ...pendingAttachments];
          renderAttachments();
        }
        saveCurrentDraft(targetTid);
        renderTimeline({ scroll: 'preserve' });
      }
      toast(err.message || tr('发送失败', 'Send failed'), 'error');
    } finally {
      sending = false;
      renderStatusChrome();
    }
  }

  formEl?.addEventListener('submit', (e) => {
    e.preventDefault();
    void sendMessage();
  });
  bindSendPointerGuard(sendBtn);
  inputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void sendMessage();
    }
  });
  inputEl?.addEventListener('input', () => {
    resizeCompanionTextarea(inputEl);
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => saveCurrentDraft(), 200);
  });
  window.addEventListener('pagehide', () => saveCurrentDraft());
  restoreThreadDraft(currentThreadId);

  function isMobileViewport() {
    return window.matchMedia?.('(pointer: coarse)')?.matches || window.innerWidth <= 760;
  }

  function closeMobileSidebar() {
    const sb = byId('sidebar');
    const scrim = byId('sidebarScrim');
    if (sb) sb.classList.remove('open');
    if (scrim) scrim.classList.add('hidden');
  }

  function setMode(on, updateHash = true) {
    active = Boolean(on);
    shell.classList.toggle('jarvis-mode', active);
    workspace.classList.toggle('hidden', !active);
    openBtn.classList.toggle('active', active);
    closeOverflowMenu();
    closeQuotaPopover();
    if (active) {
      renderQuotaPill();
      if (!latestUsage) void refreshMuseQuotaLive({ silent: true });
      unreadProactiveFallback = 0;
      openBtn.classList.remove('has-unread');
      const curMeta = threads.find((t) => t.id === currentThreadId);
      const curHasAttention = Boolean(curMeta && (Number(curMeta.pending_interactions || 0) > 0 || Number(curMeta.unread_count || 0) > 0));
      if (!curHasAttention) {
        const unreadTarget = threads.find((t) => Number(t.pending_interactions || 0) > 0)
          || threads.find((t) => Number(t.unread_count || 0) > 0);
        if (unreadTarget && unreadTarget.id !== currentThreadId) {
          currentThreadId = unreadTarget.id;
          persistCurrentThread();
          renderThreadSelectors();
        }
      }
      try { localStorage.setItem('cweb_last_workspace', 'jarvis'); } catch {}
      window.dispatchEvent(new CustomEvent('cweb:workspace-switch', { detail: { workspace: 'jarvis' } }));
      closeMobileSidebar();
      if (updateHash && location.hash !== '#jarvis') {
        history.replaceState(null, '', `${location.pathname}${location.search}#jarvis`);
      }
      void loadState('force').catch(async (err) => {
        await new Promise((r) => setTimeout(r, 700));
        if (!active) return;
        try { await loadState('force'); } catch (retryErr) { toast(retryErr?.message || err?.message || '加载失败', 'error'); }
      });
      if (!isMobileViewport()) setTimeout(() => { if (active && overflowMenu.hidden) inputEl?.focus({ preventScroll: true }); }, 60);
    } else if (updateHash && location.hash === '#jarvis') {
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    }
  }

  openBtn.addEventListener('click', () => setMode(true));
  mobileMenuBtn?.addEventListener('click', () => byId('menuToggle')?.click());
  expandSidebarBtn?.addEventListener('click', () => byId('expandSidebar')?.click());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (mediaModal && !mediaModal.classList.contains('hidden')) closeMediaModal();
      else if (renameForm && !renameForm.hidden) closeRenameForm();
      else if (overflowMenu && !overflowMenu.hidden) closeOverflowMenu();
    }
  });

  window.addEventListener('cweb:workspace-switch', (e) => {
    if (e.detail?.workspace !== 'jarvis' && active) setMode(false, false);
  });
  window.addEventListener('cweb:notification-open', (e) => {
    const target = String(e.detail?.thread || '');
    const m = /^(?:jarvis|muse):(.*)$/.exec(target);
    if (!m) return;
    switchCurrentThread(m[1] || 'main');
    setMode(true, true);
  });
  for (const id of ['homeButton', 'newThread', 'emptyNewThread', 'newSandboxThread', 'homeCreateCollection', 'openDots', 'openGemini']) {
    byId(id)?.addEventListener('click', () => {
      if (active) setMode(false, id !== 'openDots' && id !== 'openGemini');
    });
  }
  byId('threadList')?.addEventListener('click', (e) => {
    if (active && e.target.closest('.thread')) setMode(false);
  });
  byId('collectionsSection')?.addEventListener('click', (e) => {
    if (active && e.target.closest('.collection-thread-open, .collection-new-thread')) setMode(false);
  });

  async function manualRefresh() {
    if (syncing) return;
    syncing = true;
    try {
      await loadState('preserve');
    } catch (err) {
      toast(err.message || tr('同步失败', 'Sync failed'), 'error');
    } finally {
      syncing = false;
    }
  }
  emptySyncBtn?.addEventListener('click', () => { void manualRefresh(); });

  async function handleNewThread() {
    if (creatingThread) return;
    creatingThread = true;
    if (newBtn) newBtn.disabled = true;
    closeOverflowMenu();
    try {
      const res = await apiJson('/api/muse/threads', {
        method: 'POST',
        body: JSON.stringify({ title: tr('新话题', 'New topic') }),
      });
      if (res.thread) {
        switchCurrentThread(res.thread.id);
        await loadState('force');
        toast(tr('已新建话题', 'New topic created'));
        if (!isMobileViewport()) setTimeout(() => { if (active && overflowMenu.hidden) inputEl?.focus({ preventScroll: true }); }, 40);
      }
    } catch (err) {
      toast(err.message || tr('新建话题失败', 'Failed to create topic'), 'error');
    } finally {
      creatingThread = false;
      if (newBtn) newBtn.disabled = false;
    }
  }
  newBtn?.addEventListener('click', () => { void handleNewThread(); });
  emptyBranchBtn?.addEventListener('click', () => { void handleNewThread(); });

  menuRenameBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!renameForm || !renameInput) return;
    const cur = threads.find((t) => t.id === currentThreadId);
    renameInput.value = cur?.title || '';
    renameForm.hidden = false;
    setTimeout(() => { renameInput.focus(); renameInput.select(); }, 20);
  });
  renameCancel?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeRenameForm();
  });
  renameForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = (renameInput?.value || '').trim();
    if (!next) return;
    try {
      await apiJson(`/api/muse/thread/${encodeURIComponent(currentThreadId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: next }),
      });
      closeOverflowMenu();
      await loadState('preserve');
      toast(tr(`已重命名为「${next}」`, `Renamed to "${next}"`));
    } catch (err) {
      toast(err.message || tr('重命名失败', 'Rename failed'), 'error');
    }
  });

  async function requestDeleteThread(tid, sourceKey) {
    if (!tid || tid === 'main' || deletingThreadId) return;
    const needsConfirm = threadNeedsConfirm(tid);
    const alreadyArmed = armedDelete?.key === sourceKey && armedDelete?.tid === tid;
    if (needsConfirm && !alreadyArmed) {
      clearDeleteArm();
      armedDelete = {
        key: sourceKey,
        tid,
        timer: setTimeout(() => {
          armedDelete = null;
          renderThreadSelectors();
        }, 4500),
      };
      renderThreadSelectors();
      return;
    }

    clearDeleteArm();
    deletingThreadId = tid;
    renderThreadSelectors();
    const deletedTitle = threads.find((t) => t.id === tid)?.title || tid;
    const wasCurrent = tid === currentThreadId;
    try {
      const res = await apiJson(`/api/muse/thread/${encodeURIComponent(tid)}`, { method: 'DELETE' });
      if (Array.isArray(res.threads)) threads = res.threads;
      delete activeRunsByThread[tid];
      if (wasCurrent) {
        switchCurrentThread('main', { clearDeletedTid: tid });
        closeOverflowMenu();
        await loadState('force');
      } else {
        draftStore.clear(tid);
        holdQueue.setThreadQueue(tid, []);
        renderThreadSelectors();
      }
      toast(tr(`已删除话题「${deletedTitle}」`, `Deleted topic "${deletedTitle}"`));
    } catch (err) {
      toast(err.message || tr('删除话题失败', 'Failed to delete topic'), 'error');
    } finally {
      deletingThreadId = null;
      renderThreadSelectors();
    }
  }

  menuRemoveBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    void requestDeleteThread(currentThreadId, 'menu');
  });

  // Live multi-device & F5/reconnect sync via global /api/events SSE
  window.addEventListener('cweb:jarvis-connected', (e) => {
    const detail = e.detail || {};
    if (Array.isArray(detail.interactions)) {
      pendingInteractions = cloneInteractionList(detail.interactions);
      window.__cwebJarvisInteractions = pendingInteractions;
    }
    if (detail.activeRun?.thread_id) {
      activeRunsByThread[detail.activeRun.thread_id] = detail.activeRun;
    }
    renderInteractions();
    renderStatusChrome();
    if (active) {
      void loadState('preserve').catch(() => {});
    } else if (detail.reconnecting) {
      void loadState('none').catch(() => {});
    }
  });

  window.addEventListener('cweb:jarvis-event', (e) => {
    const ev = e.detail;
    if (!ev || typeof ev !== 'object') return;
    const eventThread = ev.thread_id || ev.threadId || ev.message?.thread_id || ev.run?.thread_id;
    if (pendingState && eventThread === currentThreadId && (ev.run !== undefined || ev.final || ev.type === 'done')) {
      pendingState.runChanged = true;
    }

    if (ev.type === 'snapshot') {
      if (ev.doorbell) {
        accountOk = true;
        updateHookStatus(ev.doorbell);
      }
      if (ev.usage) latestUsage = ev.usage;
      if (Array.isArray(ev.threads)) {
        threads = ev.threads;
        unreadProactiveFallback = 0;
      }
      if (ev.runs && typeof ev.runs === 'object') activeRunsByThread = { ...ev.runs };
      if (ev.queues && typeof ev.queues === 'object') holdQueue.setAllQueues(ev.queues);
      if (Array.isArray(ev.interactions)) {
        pendingInteractions = cloneInteractionList(ev.interactions);
        window.__cwebJarvisInteractions = pendingInteractions;
      }
      renderInteractions();
      renderThreadSelectors();
      renderStatusChrome();
      if (active) void loadState('preserve').catch(() => {});
      return;
    }

    if (ev.type === 'hook_status' && ev.hook) {
      accountOk = true;
      updateHookStatus(ev.hook);
      if (ev.account_label) accountLabel = ev.account_label;
      renderStatusChrome();
      if (active) renderTimeline({ scroll: 'preserve' });
      return;
    }

    if (ev.type === 'usage' && ev.usage) {
      updateQuotaFromPlatform(ev.usage);
      return;
    }

    if (ev.type === 'threads' && Array.isArray(ev.threads)) {
      threads = ev.threads;
      unreadProactiveFallback = 0;
      if (currentThreadId !== 'main' && !threads.some((t) => t.id === currentThreadId)) {
        switchCurrentThread('main', { clearDeletedTid: currentThreadId });
        clearDeleteArm();
        if (active) void loadState('force').catch(() => {});
        else {
          renderThreadSelectors();
          renderStatusChrome();
        }
        return;
      }
      renderThreadSelectors();
      renderStatusChrome();
      return;
    }

    if (ev.type === 'turn_stopped' || ev.type === 'turn_expired') {
      if (ev.run) activeRunsByThread[ev.thread_id] = ev.run;
      else if (activeRunsByThread[ev.thread_id]?.turn_id === ev.turn_id) delete activeRunsByThread[ev.thread_id];
      if (ev.thread_id === currentThreadId && active) void loadState('preserve').catch(() => {});
      renderStatusChrome();
      return;
    }
    if (ev.type === 'queue_updated' && (ev.thread_id || ev.threadId)) {
      holdQueue.setThreadQueue(ev.thread_id || ev.threadId, ev.queue || []);
      renderStatusChrome();
      return;
    }

    if ((ev.type === 'user_message' || ev.type === 'message_updated') && ev.message) {
      if (ev.doorbell) updateHookStatus(ev.doorbell);
      const tid = ev.message.thread_id || ev.thread_id || 'main';
      if (ev.run) activeRunsByThread[tid] = ev.run;
      if (tid === currentThreadId) {
        upsertUserMessage(ev.message);
        if (active) renderTimeline({ scroll: 'auto' });
      }
      renderStatusChrome();
      return;
    }

    if (ev.type === 'status' || ev.type === 'started') {
      const tid = String(ev.thread_id || ev.run?.thread_id || 'main');
      if (ev.run) {
        activeRunsByThread[tid] = ev.run;
      } else if (activeRunsByThread[tid]) {
        activeRunsByThread[tid] = {
          ...activeRunsByThread[tid],
          step_detail: ev.detail || activeRunsByThread[tid].step_detail,
          steps: Array.isArray(ev.steps) ? ev.steps : activeRunsByThread[tid].steps,
        };
      }
      if (ev.activeRun !== undefined) {
        if (ev.activeRun) activeRunsByThread[tid] = ev.activeRun;
        else delete activeRunsByThread[tid];
      }
      if (tid === currentThreadId) {
        applyCompanionStatus(messages, ev.run, m => pendingState?.changes.set(m.id, m));
        if (active) renderTimeline({ scroll: 'auto' });
      }
      renderStatusChrome();
      return;
    }

    if (['reply_chunk', 'done'].includes(ev.type) && !acceptCompanionReply(messages, ev)) return;
    if (ev.type === 'reply_chunk' && ev.message) {
      const tid = ev.message.thread_id || ev.thread_id || 'main';
      if (ev.run) activeRunsByThread[tid] = ev.run;
      if (tid === currentThreadId) {
        applyCompanionReply(messages, ev, m => pendingState?.changes.set(m.id, m));
        pendingState?.changes.set(ev.message.id, ev.message);
        upsertUserMessage(ev.message);
        if (active) renderTimeline({ scroll: 'auto' });
      }
      renderStatusChrome();
      return;
    }

    if (ev.type === 'done') {
      const tid = String(ev.thread_id || ev.message?.thread_id || 'main');
      const isProactiveEv = Boolean(ev.proactive || ev.message?.proactive);
      if (Array.isArray(ev.threads)) {
        threads = ev.threads;
        unreadProactiveFallback = 0;
      }
      if (ev.run) activeRunsByThread[tid] = ev.run;
      else if (activeRunsByThread[tid]?.run_id === ev.run_id) {
        delete activeRunsByThread[tid];
      }
      if (ev.message && tid === currentThreadId) {
        const idx = messages.findIndex((m) => m.id === ev.message.id);
        if (idx >= 0) messages[idx] = ev.message;
        else messages.push(ev.message);
        applyCompanionReply(messages, ev, m => pendingState?.changes.set(m.id, m));
        pendingState?.changes.set(ev.message.id, ev.message);
        if (active) {
          renderTimeline({ scroll: 'auto' });
          if (document.visibilityState === 'visible') {
            const curT = threads.find((t) => t.id === currentThreadId);
            if (curT) {
              curT.unread_count = 0;
              curT.unread_proactive_count = 0;
            }
            void apiJson('/api/muse/read', {
              method: 'POST',
              body: JSON.stringify({ thread_id: currentThreadId }),
            }).catch(() => {});
          }
        }
      } else if (active && tid === currentThreadId) {
        renderTimeline({ scroll: 'preserve' });
        void loadState('preserve').catch(() => {});
      }
      if (ev.message && isProactiveEv && (!active || tid !== currentThreadId)) {
        if (!Array.isArray(ev.threads)) unreadProactiveFallback += 1;
        const snippet = String(ev.message.content || '').replace(/\s+/g, ' ').trim().slice(0, 56);
        const srcTag = String(ev.message.source_label || '').trim();
        const prefix = srcTag ? tr(`${label} 主动提醒(${srcTag})`, `${label} alert (${srcTag})`) : tr(`${label} 主动提醒`, `${label} alert`);
        toast(`${prefix}：${snippet || tr('收到新通知', 'New notification')}`);
      }
      renderThreadSelectors();
      renderStatusChrome();
      return;
    }

    if (ev.type === 'interactions' && Array.isArray(ev.interactions)) {
      const hadAttn = Boolean(getAttentionInteraction());
      pendingInteractions = cloneInteractionList(ev.interactions);
      window.__cwebJarvisInteractions = pendingInteractions;
      if (ev.run && ev.thread_id) activeRunsByThread[ev.thread_id] = ev.run;
      if (!active && !hadAttn && getAttentionInteraction()) {
        openBtn.classList.add('has-unread');
      }
      renderInteractions();
      renderStatusChrome();
      if (active) renderTimeline({ scroll: 'auto' });
    }
  });

  window.addEventListener('cweb:jarvis-proactive', () => {
    if (!active) openBtn.classList.add('has-unread');
    void loadState(active ? 'auto' : 'none').catch(() => {});
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveCurrentDraft();
      return;
    }
    if (document.visibilityState === 'visible' && !syncing) {
      void loadState(active ? 'preserve' : 'none').catch(() => {});
    }
  });

  // Initial background status fetch so sidebar dot, unread badges, and quota pill hydrate immediately on F5
  void apiJson('/api/muse/status').then((st) => {
    accountOk = Boolean(st.ok);
    updateHookStatus(st.doorbell);
    accountLabel = st.account_label || (hookPollOnline ? '官方 MCP · Hook 在线' : (mcpActive ? '官方 MCP · 任务执行中' : '官方 MCP · 等待 Hook'));
    if (st.usage) latestUsage = st.usage;
    if (Array.isArray(st.threads)) {
      threads = st.threads;
      syncRunsFromThreads(threads);
    }
    if (st.queues && typeof st.queues === 'object') holdQueue.setAllQueues(st.queues);
    if (Array.isArray(st.pending_interactions)) {
      pendingInteractions = cloneInteractionList(st.pending_interactions);
      window.__cwebJarvisInteractions = pendingInteractions;
    }
    syncPlaceholderLang();
    renderThreadSelectors();
    renderInteractions();
    renderStatusChrome();
  }).catch(() => {});

  // Support Web Push click navigation (`/?notificationThread=jarvis:main` or `jarvis:<tid>`)
  const bootNotif = String(window.__cwebBootNotificationThread || new URLSearchParams(location.search).get('notificationThread') || '');
  if (pendingJarvisNotificationTid) {
    switchCurrentThread(pendingJarvisNotificationTid);
    pendingJarvisNotificationTid = '';
    setMode(true, false);
  } else if (
    location.hash === '#jarvis'
    || (!location.hash && !bootNotif && localStorage.getItem('cweb_last_workspace') === 'jarvis')
  ) {
    setMode(true, false);
  }

  return true;
}
