import { renderCompanionTimelineRun } from './companion-run.js';
import { bindCompanionTopics } from './companion-topics.js';
import { createInteractionTray } from './companion-interactions.js';
import { bindCompanionAvatars } from './companion-identity.js';
import { acceptDotsSubscriptions, dotsSubscriptions, dotsVersion } from './dots-binding.js';
import { focusInlineReview } from './companion-inline-review.js';
import { appendCompanionUser, renderCompanionReply } from './companion-messages.js';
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

const avatarSrc = bindCompanionAvatars('dots');
const shell = document.getElementById('app');
const openBtn = document.getElementById('openDots');
const navLabelEl = document.getElementById('dotsNavLabel');
const navSubEl = document.getElementById('dotsNavSub');
const navDot = document.getElementById('dotsNavDot');
const workspace = document.getElementById('dotsWorkspace');

const isEn = () => (document.documentElement.lang || '').toLowerCase().startsWith('en');
const tr = (zh, en) => (isEn() ? en : zh);
const byId = (id) => document.getElementById(id);

let pendingDotsNotificationTid = '';
try {
  const savedThread = localStorage.getItem('cweb_last_thread') || '';
  if (savedThread.startsWith('dots:')) localStorage.removeItem('cweb_last_thread');
  const bootParams = new URLSearchParams(location.search);
  const rawNotif = bootParams.get('notificationThread') || '';
  if (window.__cwebBootNotificationThread === undefined) {
    window.__cwebBootNotificationThread = rawNotif;
  }
  const effectiveNotif = rawNotif || String(window.__cwebBootNotificationThread || '');
  if (effectiveNotif.startsWith('dots:')) {
    pendingDotsNotificationTid = effectiveNotif.slice(5) || 'main';
    if (rawNotif) {
      bootParams.delete('notificationThread');
      const qs = bootParams.toString();
      history.replaceState(history.state, '', `${location.pathname}${qs ? `?${qs}` : ''}#dots`);
    }
  }
} catch {}

function isMobileViewport() {
  return window.matchMedia?.('(pointer: coarse)')?.matches || window.innerWidth <= 760;
}

function closeMobileSidebar() {
  const sidebar = byId('sidebar');
  const scrim = byId('sidebarScrim');
  if (sidebar) sidebar.classList.remove('open');
  if (scrim) scrim.classList.add('hidden');
}

function openMobileSidebar() {
  byId('menuToggle')?.click();
}

function buildOnboardingPrompt(mcpUrl, cloudBrowserUrl) {
  return [
    '请订阅我刚刚连接的 Codex Web Companions 统一 MCP 服务器的以下两个事件（arguments 留空即可监听全部话题）：',
    '1) message.created',
    '2) interaction.responded',
    '',
    '订阅成功后，请把 Codex Web（companion: "dots", thread_id: "main"）作为我的主工作台通道，并记住这两条长期协作规则：',
    '一、收到来自 Codex Web 的事件时：',
    '- 第一时间调用 companion_update_status（带回同一个 thread_id 和 turn_id），汇报你正在做什么；若即将执行可能触发 ChatGPT / Dots 原端权限确认弹窗的外部写操作，请先调用 companion_update_status（带上 approval_hint: true）预告（Codex Web 会做 10 秒冻结校验，若平台直接放行请紧接着发下一条正常状态或最终回复，系统会自动静默取消、零误推）；',
    '- 需要查看上下文或附件时，调用 companion_read_thread；',
    '- 完成后调用 companion_post_reply（同一个 thread_id 和 turn_id，final: true），把清晰排版后的 Markdown 结果发回 Codex Web，可附带 2-3 个 followups 快捷追问建议。',
    '',
    '二、主动推送与巡检提醒统一镜像到 Codex Web：',
    '- 凡是你平时主动巡检、监控邮件或日程发现的任何重要告警、核对事项或状态更新，必须同步调用 companion_post_reply（companion: "dots", thread_id: "main", proactive: true, final: true，附带简短 source 如 "Gmail"/"Project"/"PingPong"，不要复用旧 turn_id）推一份到 Codex Web；',
    '- 若该主动提醒需要我确认或拍板，优先同时调用 companion_request_interaction（companion: "dots", thread_id: "main"）发带按钮的确认卡片。',
    '',
    `（统一 MCP 地址参考：${mcpUrl}）`,
  ].join('\n');
}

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

async function fetchDotsConfigWithRetry() {
  const delays = [400, 1000, 2000, 3000];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const res = await fetch('/api/dots/config', { credentials: 'same-origin' });
      if (res.ok) return await res.json();
      if (res.status < 500 || attempt === delays.length) return null;
    } catch {
      if (attempt === delays.length) return null;
    }
    await new Promise((r) => setTimeout(r, delays[attempt]));
  }
  return null;
}

async function initDots() {
  if (!openBtn || !workspace) return false;
  const configVersion = dotsVersion;
  const cfg = await fetchDotsConfigWithRetry();
  if (!cfg || !cfg.enabled) return false;

  acceptDotsSubscriptions(cfg.snapshot?.subscriptions, configVersion);

  const titleEl = byId('dotsTitle');
  const workingDot = byId('dotsWorkingDot');
  const statusDot = byId('dotsStatusDot');
  const connPill = byId('dotsConnPill');
  const scopePillBtn = byId('dotsScopePill');
  const autoScrollBtn = byId('dotsAutoScrollToggle');
  const autoScrollLabelEl = byId('dotsAutoScrollLabel');
  const autoScrollStateEl = byId('dotsAutoScrollState');
  const overflowMenu = byId('dotsOverflowMenu');
  const renameForm = byId('dotsRenameForm');
  const renameInput = byId('dotsRenameInput');
  const renameCancel = byId('dotsRenameCancel');
  const menuNewThread = byId('dotsMenuNewThread');
  const menuRenameThread = byId('dotsMenuRenameThread');
  const menuDeleteThread = byId('dotsMenuDeleteThread');
  const jumpBottomBtn = byId('dotsJumpBottom');
  const setupCard = byId('dotsSetupCard');
  const setupMcpUrlEl = byId('dotsSetupMcpUrl');
  const copyMcpUrlBtn = byId('dotsCopyMcpUrl');
  const copyPromptBtn = byId('dotsCopyPrompt');
  const dismissSetupBtn = byId('dotsDismissSetup');
  const timeline = byId('dotsTimeline');
  const streamEl = byId('dotsStream');
  const interactionsTray = byId('dotsInteractionsTray');
  const attachmentsEl = byId('dotsAttachments');
  const fileInput = byId('dotsFileInput');
  const attachBtn = byId('dotsAttachBtn');
  const inputEl = byId('dotsInput');
  const sendBtn = byId('dotsSendBtn');
  const composerModeEl = byId('dotsComposerMode');
  const draftStore = createCompanionDraftStore('dots');
  const { addFiles, runUploadEntry } = createCompanionUploader({
    provider: 'dots', tr, toast: showToast, getThreadId: () => currentThreadId,
    getAttachments: () => pendingAttachments, renderAttachments, saveCurrentDraft, draftStore,
  });
  let draftSaveTimer = null;

  const THREAD_STORAGE_KEY = 'cweb_dots_thread_v1';
  let active = false;
  let currentThreadId = 'main';
  try {
    const saved = localStorage.getItem(THREAD_STORAGE_KEY) || '';
    if (saved && /^[A-Za-z0-9_-]{1,80}$/.test(saved)) currentThreadId = saved;
  } catch {}
  let publicMcpUrl = cfg.publicMcpUrl || window.location.origin + '/companions/mcp';
  let cloudBrowserUrl = cfg.cloudBrowserUrl || '';
  let profile = cfg.snapshot?.profile || { name: cfg.label || 'Dots', subtitle: 'OpenAI 云端智能体', handle: '' };
  let threads = Array.isArray(cfg.snapshot?.threads) ? cfg.snapshot.threads : [];
  let messages = [];
  let pendingState = null;
  let activeRunsByThread = cfg.snapshot?.runs && typeof cfg.snapshot.runs === 'object' ? { ...cfg.snapshot.runs } : {};
  let interactions = Array.isArray(cfg.snapshot?.pendingInteractions) ? cfg.snapshot.pendingInteractions : [];
  let unreadProactiveCount = 0;
  let pendingAttachments = [];
  let setupDismissed = false;
  let forceShowSetup = false;
  let sending = false;
  let creatingThread = false;
  let deletingThreadId = null;
  let armedDelete = null; // { key, tid, timer }
  const AUTO_SCROLL_KEY = 'cweb_auto_scroll_v1';
  let autoScrollEnabled = true;
  try { autoScrollEnabled = localStorage.getItem(AUTO_SCROLL_KEY) !== '0'; } catch {}
  const timelineScroll = createTimelineScrollController(timeline, {
    nearThreshold: 80,
    isAutoScrollEnabled: () => autoScrollEnabled,
    onStateChange: () => updateJumpButton(),
  });

  function showToast(msg, kind = '') {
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
    if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
    return data;
  }

  function clearDeleteArm() {
    if (armedDelete?.timer) clearTimeout(armedDelete.timer);
    armedDelete = null;
  }

  function closeRenameForm() {
    if (renameForm) renameForm.hidden = true;
  }

  const topicMenu = bindCompanionTopics({
    trigger: scopePillBtn, menu: overflowMenu, tr,
    onSelect(id) {
      switchCurrentThread(id);
      renderThreadSelectors();
      void loadState('force').catch((err) => showToast(err.message, 'error'));
    },
    onOpen: renderThreadSelectors,
    onDelete: requestDeleteThread,
    onClose() {
      closeRenameForm();
      clearDeleteArm();
    },
  });
  const closeOverflowMenu = topicMenu.close;

  function renderAutoScrollUi() {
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

  function setDotsAutoScroll(next, syncPeer = true) {
    autoScrollEnabled = Boolean(next);
    try { localStorage.setItem(AUTO_SCROLL_KEY, autoScrollEnabled ? '1' : '0'); } catch {}
    renderAutoScrollUi();
    if (syncPeer) {
      const mainBtn = byId('autoScrollToggle');
      if (mainBtn && (mainBtn.getAttribute('aria-pressed') === 'true') !== autoScrollEnabled) {
        mainBtn.click();
      }
    }
    if (autoScrollEnabled && timeline) {
      timelineScroll.scrollToBottom({ force: true, immediate: true, respectTouch: false });
    }
  }
  autoScrollBtn?.addEventListener('click', () => setDotsAutoScroll(!autoScrollEnabled, true));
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

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function serverUnreadTotals() {
    let total = 0;
    let proactive = 0;
    for (const t of threads) {
      total += Number(t?.unreadCount || 0);
      proactive += Number(t?.unreadProactiveCount || 0);
    }
    return { total, proactive };
  }

  function currentActiveRun() {
    const r = activeRunsByThread[currentThreadId];
    return r && r.state !== 'done' ? r : null;
  }

  function anyActiveRun() {
    const cur = currentActiveRun();
    if (cur) return cur;
    return Object.values(activeRunsByThread).find((r) => r && r.state !== 'done') || null;
  }

  function syncRunsFromThreads(list, skipThreadId = '') {
    if (!Array.isArray(list)) return;
    for (const t of list) {
      if (skipThreadId && t.id === skipThreadId) continue;
      if (t?.activeRun && t.activeRun.state !== 'done') activeRunsByThread[t.id] = t.activeRun;
      else if (t?.id && t.id !== currentThreadId) delete activeRunsByThread[t.id];
    }
  }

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
    syncActiveThreadGlobal();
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
    if (typeof holdQueue !== 'undefined') {
      holdQueue.render();
    }
    const displayName = profile?.name || cfg.label || 'Dots';
    if (navLabelEl) navLabelEl.textContent = displayName;
    if (titleEl) titleEl.textContent = profile?.handle ? `${displayName} (${profile.handle})` : displayName;

    const subCount = dotsSubscriptions?.bound ? dotsSubscriptions.activeCount : 0;
    // Configuration exposes setup immediately. Sending still requires an event subscription.
    openBtn.hidden = false;
    openBtn.dataset.bound = subCount > 0 ? 'true' : 'false';
    const pendingIntCount = interactions.filter((i) => i.status === 'pending').length;
    const { total: serverUnread, proactive: serverUnreadProactive } = serverUnreadTotals();
    const effectiveUnreadProactive = Math.max(unreadProactiveCount, serverUnreadProactive);
    const effectiveUnreadTotal = Math.max(effectiveUnreadProactive, serverUnread);
    const anyRun = anyActiveRun();
    const curRun = currentActiveRun();
    const isWorking = Boolean(anyRun && ['queued', 'dispatched', 'working', 'thinking'].includes(anyRun.state));
    const curWorking = Boolean(curRun && ['queued', 'dispatched', 'working', 'thinking'].includes(curRun.state));
    const anyApprovalHint = isNativeApprovalConfirmedRun(anyRun);
    const curApprovalHint = isNativeApprovalConfirmedRun(curRun);

    if (workingDot) workingDot.classList.toggle('hidden', !curWorking);
    const curBusy = isCurrentRunWorking();
    if (composerModeEl) {
      composerModeEl.textContent = curBusy ? tr('排队发送', 'Queue') : '';
      composerModeEl.classList.toggle('hidden', !curBusy);
    }
    if (sendBtn) {
      const sendLabel = curBusy ? tr('排队发送给 Dots', 'Queue message for Dots') : tr('发送给 Dots', 'Send to Dots');
      sendBtn.setAttribute('aria-label', sendLabel);
      sendBtn.title = curBusy ? tr('运行中发送 = 加入服务端待发队列', 'Send while running = add to server queue') : tr('发送', 'Send');
    }

    if (navSubEl) {
      if (pendingIntCount > 0) {
        navSubEl.textContent = tr(`等待确认 (${pendingIntCount})`, `Needs action (${pendingIntCount})`);
      } else if (anyApprovalHint) {
        navSubEl.textContent = tr('可能需确认', 'May need approval');
      } else if (effectiveUnreadProactive > 0) {
        navSubEl.textContent = tr(`主动提醒 (${effectiveUnreadProactive})`, `Alert (${effectiveUnreadProactive})`);
      } else if (effectiveUnreadTotal > 0) {
        navSubEl.textContent = tr(`未读消息 (${effectiveUnreadTotal})`, `Unread (${effectiveUnreadTotal})`);
      } else if (isWorking) {
        navSubEl.textContent = anyRun.status_text || tr('正在处理…', 'Working…');
      } else if (subCount > 0) {
        navSubEl.textContent = 'OpenAI';
        navSubEl.title = tr(`OpenAI MCP Events 在线 · ${subCount} 订阅`, `OpenAI MCP Events live · ${subCount} sub`);
      } else {
        navSubEl.textContent = tr('待绑定', 'Unbound');
        navSubEl.title = tr('待绑定 OpenAI MCP 订阅', 'Awaiting MCP subscription');
      }
    }

    if (navDot) {
      navDot.classList.remove('is-online', 'is-working', 'is-attention');
      if (pendingIntCount > 0 || effectiveUnreadTotal > 0 || anyApprovalHint) navDot.classList.add('is-attention');
      else if (isWorking) navDot.classList.add('is-working');
      else if (subCount > 0) navDot.classList.add('is-online');
    }

    if (statusDot) {
      statusDot.className = `connection-dot${curApprovalHint ? ' waiting' : (subCount > 0 ? ' ready' : '')}`;
    }
    if (connPill) {
      connPill.classList.remove('is-live', 'is-waiting');
      if (curApprovalHint) {
        connPill.classList.add('is-waiting');
        connPill.textContent = tr('可能需确认', 'May need approval');
        connPill.title = tr('Dots 可能需要授权，请查看会话中的提示', 'Dots may need permission. Check this chat.');
      } else if (subCount > 0) {
        connPill.classList.add('is-live');
        connPill.textContent = isWorking ? tr('处理中…', 'Working…') : tr('在线', 'Online');
        connPill.title = tr(`MCP Events 在线 · ${subCount} 订阅（点击查看指引）`, `MCP Events Live · ${subCount} sub`);
      } else {
        connPill.classList.add('is-waiting');
        connPill.textContent = tr('待绑定', 'Unbound');
        connPill.title = tr('待绑定 Dots 订阅（点击查看指引）', 'Connect OpenAI Dots');
      }
    }

    if (setupMcpUrlEl) setupMcpUrlEl.textContent = publicMcpUrl;
    if (setupCard) {
      const shouldShow = forceShowSetup || (subCount === 0 && !setupDismissed);
      setupCard.hidden = !shouldShow;
    }
  }

  function threadNeedsConfirm(tid) {
    const meta = threads.find((t) => t.id === tid);
    const count = tid === currentThreadId
      ? Math.max(Number(meta?.messageCount || 0), messages.length)
      : Number(meta?.messageCount || 0);
    return count > 0;
  }

  function syncActiveThreadGlobal() {
    window.__cwebDotsActiveThread = currentThreadId || 'main';
    try { localStorage.setItem(THREAD_STORAGE_KEY, currentThreadId || 'main'); } catch {}
  }
  syncActiveThreadGlobal();

  function renderThreadSelectors() {
    syncActiveThreadGlobal();
    topicMenu.render({ threads, currentThreadId, armedDelete, deletingThreadId });
  }

  function renderAttachments() {
    renderCompanionAttachmentTray({
      containerEl: attachmentsEl,
      attachments: pendingAttachments,
      hideMode: 'hiddenAttr',
      chipClass: 'dots-att-chip',
      mediaUrlFor: (att) => (att.stored_name ? `/api/dots/media/${encodeURIComponent(att.stored_name)}` : ''),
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

  const showInteractions = createInteractionTray({
    tray: interactionsTray, provider: 'dots', apiJson, tr, notify: showToast, viewerUrl: cloudBrowserUrl,
    onResolved() {
      renderInteractions();
      renderStatusChrome();
    },
  });
  function renderInteractions() {
    showInteractions(interactions, currentThreadId);
  }

  function renderTimeline({ scroll = 'auto' } = {}) {
    if (!streamEl) return;
    const prevTop = timeline?.scrollTop || 0;
    const activeRun = currentActiveRun();
    const fragment = document.createDocumentFragment();

    if (!messages.length && !activeRun) {
      const empty = document.createElement('div');
      empty.className = 'dots-empty';
      const curMeta = threads.find((t) => t.id === currentThreadId);
      const heading = currentThreadId === 'main'
        ? tr('随时唤醒你的云端 Dots。', 'Wake your cloud Dot anytime.')
        : (curMeta?.title || tr('新话题', 'New topic'));
      empty.innerHTML = `
        <div class="dots-empty-avatar"><img class="dots-avatar-img" src="${avatarSrc}" alt="Dots"></div>
        <div class="dots-empty-eyebrow">OPENAI MCP EVENTS</div>
        <h2></h2>
        <p>${tr(
          '双向官方 MCP Events 实时通道。消息发出即唤醒云端 Dots，实时进度、审批交互卡片与 Markdown 回复同步直达。',
          'Official bidirectional MCP Events channel. Messages wake your cloud Dot in real time with progress, interactive cards, and Markdown replies.'
        )}</p>
      `;
      empty.querySelector('h2').textContent = heading;
      fragment.appendChild(empty);
    }

    const displayName = profile?.name || cfg.label || 'Dots';

    const { entries, activeAnchorId } = companionTimeline(messages, currentThreadId, activeRun);
    let activeTurnEl = null;
    for (const { message: msg, time } of entries) {
      const turn = document.createElement('div');
      turn.className = 'turn-block dots-turn';

      const isUser = msg.role === 'user';
      const row = document.createElement('article');
      row.className = isUser ? 'message user dots-msg' : 'message agent dots-msg assistant';
      if (msg._optimistic) row.classList.add('pending');
      row.dataset.messageId = msg.id;

      if (isUser) {
        appendCompanionUser(row, msg, { provider: 'dots', prefix: 'dots', tr });
        const actions = document.createElement('div');
        actions.className = 'message-actions';
        const tStr = formatTime(time);
        if (tStr) {
          const tm = document.createElement('span');
          tm.className = 'dots-time';
          tm.textContent = tStr;
          actions.appendChild(tm);
        }
        const del = msg.delivery || {};
        const tag = document.createElement('span');
        tag.className = 'dots-delivery-tag';
        if (del.status === 'delivered') {
          tag.classList.add('ok');
          tag.textContent = msg.queued_while_running && !msg.picked_up_at && msg.turn_status === 'pending'
            ? (msg.steering_synced_at ? tr('⚡ 中途转向 · 已同步', '⚡ Steering · Synced') : tr('⏳ 已排队 · 中途指令', '⏳ Queued · Steering'))
            : tr('✓ 已推送至 Dots', '✓ Delivered');
        } else if (del.status === 'no_subscription') {
          tag.classList.add('warn');
          tag.textContent = tr('⏳ 待绑定订阅', '⏳ No sub');
        } else if (del.status === 'failed') {
          tag.classList.add('err');
          tag.textContent = tr('⚠️ 投递失败', '⚠️ Failed');
        } else {
          tag.textContent = tr('推送中…', 'Sending…');
        }
        decorateDelivery(tag, msg, tr);
        actions.appendChild(tag);
        if (del.status === 'failed' || del.status === 'no_subscription') {
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'dots-resend-btn';
          retry.textContent = tr('重推', 'Resend');
          retry.addEventListener('click', async () => {
            retry.disabled = true;
            try {
              const r = await apiJson('/api/dots/resend', { method: 'POST', body: JSON.stringify({ message_id: msg.id }) });
              if (r.message) {
                const i = messages.findIndex((m) => m.id === msg.id);
                if (i >= 0) messages[i] = r.message;
                renderTimeline({ scroll: 'preserve' });
              }
            } catch (err) {
              retry.disabled = false;
              showToast(err.message, 'error');
            }
          });
          actions.appendChild(retry);
        }
        if (msg.content) {
          const cp = document.createElement('button');
          cp.type = 'button';
          cp.className = 'message-copy';
          cp.setAttribute('data-dots-copy', msg.content);
          cp.textContent = tr('复制', 'Copy');
          actions.appendChild(cp);
        }
        row.appendChild(actions);
      } else {
        renderCompanionReply(row, msg, {
          provider: 'dots', prefix: 'dots', displayName, tr, lang: isEn() ? 'en' : 'zh', cloudBrowserUrl,
          sentAt: formatTime(time), updatedAt: formatTime(msg.updated_at),
          onFollowup: text => sendMessage(text, { fromFollowup: true }),
        });
      }

      turn.appendChild(row);
      fragment.appendChild(turn);
      if (activeAnchorId && msg.id === activeAnchorId) activeTurnEl = turn;
    }

    renderCompanionTimelineRun(streamEl, fragment, 'dots', currentThreadId, activeRun, {
      embedded: cfg.embedded, apiJson, tr, toast: showToast, timelineScroll, anchor: activeTurnEl,
      refresh: () => currentThreadId === activeRun.thread_id ? loadState('preserve') : Promise.resolve(),
    });
    if (timeline && (scroll === 'force' || (scroll === 'auto' && timelineScroll.canAutoFollow()))) {
      timelineScroll.scrollToBottom({ force: scroll === 'force', immediate: scroll === 'force' });
    } else if (timeline) {
      const maxTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      if (!timelineScroll.isTouching()) timelineScroll.syncScrollPosition(Math.min(prevTop, maxTop));
      else updateJumpButton();
    }
  }

  function updateJumpButton() {
    if (!timeline || !jumpBottomBtn) return;
    jumpBottomBtn.classList.toggle('hidden', !timelineScroll.shouldShowJumpBottom());
  }

  async function loadState(scroll = 'force') {
    const version = dotsVersion;
    const requestedTid = currentThreadId;
    const request = { changes: new Map(), runChanged: false };
    pendingState = request;
    let data;
    try {
      data = await apiJson(`/api/dots/state?thread_id=${encodeURIComponent(requestedTid)}`);
    } catch (err) {
      if (pendingState !== request) return;
      pendingState = null;
      throw err;
    }
    if (pendingState !== request) return;
    pendingState = null;
    if (requestedTid !== currentThreadId) return;
    if (data.profile) profile = data.profile;
    if (data.publicMcpUrl) publicMcpUrl = data.publicMcpUrl;
    if (Array.isArray(data.threads)) {
      threads = data.threads;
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
      if (data.activeRun && data.activeRun.state !== 'done') activeRunsByThread[currentThreadId] = data.activeRun;
      else delete activeRunsByThread[currentThreadId];
    }
    if (Array.isArray(data.queue)) holdQueue.setThreadQueue(currentThreadId, data.queue);
    interactions = Array.isArray(data.interactions) ? data.interactions : [];
    acceptDotsSubscriptions(data.subscriptions, version);
    renderStatusChrome();
    renderThreadSelectors();
    renderInteractions();
    if (scroll !== 'none') renderTimeline({ scroll });
  }

  function isCurrentRunWorking() {
    const r = activeRunsByThread[currentThreadId];
    return Boolean(r && r.state !== 'done' && r.state !== 'error');
  }

  const holdQueue = createCompanionQueue({
    containerEl: byId('dotsQueueTray'),
    queueUrl: '/api/dots/queue',
    apiJson,
    getThreadId: () => currentThreadId,
    isRunning: () => isCurrentRunWorking(),
    onDispatched: (res, { threadId }) => {
      if (res?.message && threadId === currentThreadId) {
        upsertUserMessage(res.message);
      }
      if (res?.run && res.run.state !== 'done') activeRunsByThread[threadId] = res.run;
      renderStatusChrome();
      if (threadId === currentThreadId) renderTimeline({ scroll: 'force' });
    },
    onRestoreDraft: (item) => {
      mergeRestoredDraftText(inputEl, item.text || '', { focus: true });
      if (item.attachments?.length) {
        const restored = item.attachments.map((a) => ({
          ...a,
          uploadStatus: 'uploaded',
          uploadProgress: 1,
          uploadError: '',
        }));
        pendingAttachments = [...restored, ...pendingAttachments];
        renderAttachments();
      }
      saveCurrentDraft();
    },
    onToast: (msg, kind) => showToast(msg, kind),
    tr,
  });
  if (cfg.snapshot?.queues) holdQueue.setAllQueues(cfg.snapshot.queues);

  async function waitForPendingUploads(list, expectedTid) {
    const inflight = list.filter((a) => (a.uploadStatus === 'queued' || a.uploadStatus === 'uploading') && a._uploadPromise);
    if (!inflight.length) return true;
    await Promise.allSettled(inflight.map((a) => a._uploadPromise));
    return currentThreadId === expectedTid;
  }

  async function sendMessage(overrideText = null, opts = {}) {
    if (sending) return;
    if (dotsSubscriptions?.bound === false) {
      showToast(tr('Dots 未绑定，请先在云端通道中重新绑定。', 'Reconnect Dots in Cloud channels before sending.'), 'error');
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
      if (sendBtn) sendBtn.disabled = true;
      try {
        const stillSameThread = await waitForPendingUploads(rawAttachments, targetTid);
        if (!stillSameThread) return;
      } finally {
        sending = false;
        if (sendBtn) sendBtn.disabled = false;
      }
    }

    const activeAttachments = fromFollowup
      ? []
      : (Array.isArray(opts.attachmentsOverride)
        ? opts.attachmentsOverride.filter((a) => !a._cancelled)
        : pendingAttachments.filter((a) => !a._cancelled));
    if (activeAttachments.some((a) => a.uploadStatus === 'uploading' || a.uploadStatus === 'queued')) {
      showToast(tr('请等待附件上传完成后再发送', 'Please wait for attachments to finish uploading'));
      return;
    }
    if (activeAttachments.some((a) => a.uploadStatus === 'error')) {
      showToast(tr('有附件上传失败，请先重试或移除', 'Some attachments failed to upload; retry or remove them first'), 'error');
      return;
    }

    const text = String(overrideText !== null ? overrideText : (inputEl?.value || '')).trim();
    if (!text && !activeAttachments.length) return;

    const attachmentsPayload = activeAttachments
      .filter((a) => a.stored_name)
      .map((a) => ({ name: a.name, stored_name: a.stored_name, mime: a.mime, size: a.size, is_image: Boolean(a.is_image) }));

    const prevText = (!fromFollowup && overrideText === null) ? (inputEl?.value || '') : null;
    const shouldClearComposer = !fromFollowup && overrideText === null;
    const shouldClearAttachments = !fromFollowup && !Array.isArray(opts.attachmentsOverride);

    if (!opts.forceSend && isCurrentRunWorking()) {
      sending = true;
      if (sendBtn) sendBtn.disabled = true;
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
          if (shouldClearAttachments && activeAttachments.length) {
            pendingAttachments = [...activeAttachments, ...pendingAttachments];
            renderAttachments();
          }
          saveCurrentDraft(targetTid);
        }
        showToast(err.message || tr('加入排队失败', 'Failed to queue message'), 'error');
      } finally {
        sending = false;
        if (sendBtn) sendBtn.disabled = false;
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
      delivery: { status: 'sending' },
      _optimistic: true,
    };

    sending = true;
    if (sendBtn) sendBtn.disabled = true;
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
      const res = await apiJson('/api/dots/send', {
        method: 'POST',
        body: JSON.stringify({ thread_id: targetTid, text, attachments: attachmentsPayload }),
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
        if (shouldClearAttachments && activeAttachments.length) {
          pendingAttachments = [...activeAttachments, ...pendingAttachments];
          renderAttachments();
        }
        saveCurrentDraft(targetTid);
        renderTimeline({ scroll: 'preserve' });
      }
      showToast(err.message || tr('发送失败', 'Send failed'), 'error');
    } finally {
      sending = false;
      if (sendBtn) sendBtn.disabled = false;
    }
  }


  function setMode(on, updateHash = true) {
    active = Boolean(on);
    shell?.classList.toggle('dots-mode', active);
    workspace.classList.toggle('hidden', !active);
    openBtn.classList.toggle('active', active);
    closeOverflowMenu();
    if (active) {
      unreadProactiveCount = 0;
      const curMeta = threads.find((t) => t.id === currentThreadId);
      const curHasAttention = Boolean(curMeta && (Number(curMeta.pendingInteractions || 0) > 0 || Number(curMeta.unreadCount || 0) > 0));
      if (!curHasAttention) {
        const unreadTarget = threads.find((t) => Number(t.pendingInteractions || 0) > 0)
          || threads.find((t) => Number(t.unreadCount || 0) > 0);
        if (unreadTarget && unreadTarget.id !== currentThreadId) {
          currentThreadId = unreadTarget.id;
          try { localStorage.setItem(THREAD_STORAGE_KEY, currentThreadId); } catch {}
          renderThreadSelectors();
        }
      }
      renderStatusChrome();
      if (dotsSubscriptions?.bound) {
        try { localStorage.setItem('cweb_last_workspace', 'dots'); } catch {}
      }
      window.dispatchEvent(new CustomEvent('cweb:workspace-switch', { detail: { workspace: 'dots' } }));
      closeMobileSidebar();
      if (updateHash && dotsSubscriptions?.bound && location.hash !== '#dots') history.replaceState(null, '', '#dots');
      void loadState('force').catch(async (err) => {
        await new Promise((r) => setTimeout(r, 700));
        if (!active) return;
        try { await loadState('force'); } catch (retryErr) { showToast(retryErr?.message || err?.message || tr('加载失败', 'Load failed'), 'error'); }
      });
      if (!isMobileViewport()) setTimeout(() => { if (active && overflowMenu.hidden) inputEl?.focus({ preventScroll: true }); }, 60);
    } else if (updateHash && location.hash === '#dots') {
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  openBtn.addEventListener('click', () => setMode(true));
  const mobileMenuBtn = byId('dotsMobileMenu');
  const expandSidebarBtn = byId('dotsExpandSidebar');
  mobileMenuBtn?.addEventListener('click', openMobileSidebar);
  expandSidebarBtn?.addEventListener('click', () => byId('expandSidebar')?.click());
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

  window.addEventListener('cweb:workspace-switch', (e) => {
    if (e.detail?.workspace !== 'dots' && active) setMode(false, false);
  });
  window.addEventListener('cweb:notification-open', (e) => {
    const target = String(e.detail?.thread || '');
    if (!target.startsWith('dots:')) return;
    switchCurrentThread(target.slice(5) || 'main');
    setMode(true, true);
  });

  for (const id of ['homeButton', 'newThread', 'emptyNewThread', 'newSandboxThread', 'homeCreateCollection', 'openJarvis', 'openGemini']) {
    byId(id)?.addEventListener('click', () => {
      if (active) setMode(false, id !== 'openJarvis' && id !== 'openGemini');
    });
  }
  byId('threadList')?.addEventListener('click', (e) => {
    if (active && e.target.closest('.thread')) setMode(false);
  });
  byId('collectionsSection')?.addEventListener('click', (e) => {
    if (active && e.target.closest('.collection-thread-open, .collection-new-thread')) setMode(false);
  });

  async function handleNewThread() {
    if (creatingThread) return;
    creatingThread = true;
    if (menuNewThread) menuNewThread.disabled = true;
    closeOverflowMenu();
    try {
      const res = await apiJson('/api/dots/threads', { method: 'POST', body: JSON.stringify({ title: tr('新话题', 'New topic') }) });
      if (res.thread) {
        switchCurrentThread(res.thread.id);
        await loadState('force');
        showToast(tr('已新建话题', 'New topic created'));
        if (!isMobileViewport()) setTimeout(() => { if (active && overflowMenu.hidden) inputEl?.focus({ preventScroll: true }); }, 40);
      }
    } catch (err) {
      showToast(err.message || tr('新建话题失败', 'Failed to create topic'), 'error');
    } finally {
      creatingThread = false;
      if (menuNewThread) menuNewThread.disabled = false;
    }
  }
  menuNewThread?.addEventListener('click', () => { void handleNewThread(); });

  menuRenameThread?.addEventListener('click', (e) => {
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
      await apiJson(`/api/dots/threads/${encodeURIComponent(currentThreadId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: next }),
      });
      closeOverflowMenu();
      await loadState('preserve');
      showToast(tr(`已重命名为「${next}」`, `Renamed to "${next}"`));
    } catch (err) {
      showToast(err.message || tr('重命名失败', 'Rename failed'), 'error');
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
      const res = await apiJson(`/api/dots/threads/${encodeURIComponent(tid)}`, { method: 'DELETE' });
      if (Array.isArray(res.threads)) threads = res.threads;
      if (wasCurrent) {
        switchCurrentThread('main', { clearDeletedTid: tid });
        closeOverflowMenu();
        await loadState('force');
      } else {
        draftStore.clear(tid);
        holdQueue.setThreadQueue(tid, []);
        renderThreadSelectors();
      }
      showToast(tr(`已删除话题「${deletedTitle}」`, `Deleted topic "${deletedTitle}"`));
    } catch (err) {
      showToast(err.message || tr('删除话题失败', 'Failed to delete topic'), 'error');
    } finally {
      deletingThreadId = null;
      renderThreadSelectors();
    }
  }

  menuDeleteThread?.addEventListener('click', (e) => {
    e.stopPropagation();
    void requestDeleteThread(currentThreadId, 'menu');
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (renameForm && !renameForm.hidden) {
        closeRenameForm();
      } else if (overflowMenu && !overflowMenu.hidden) {
        closeOverflowMenu();
      }
    }
  });

  connPill?.addEventListener('click', () => {
    if (focusInlineReview(streamEl, currentActiveRun())) return;
    forceShowSetup = !forceShowSetup;
    setupDismissed = false;
    renderStatusChrome();
  });
  dismissSetupBtn?.addEventListener('click', () => {
    forceShowSetup = false;
    setupDismissed = true;
    renderStatusChrome();
  });
  copyMcpUrlBtn?.addEventListener('click', async () => {
    const ok = await copyText(publicMcpUrl);
    showToast(ok ? tr('已复制 MCP 地址', 'Copied MCP URL') : tr('复制失败', 'Copy failed'));
  });
  copyPromptBtn?.addEventListener('click', async () => {
    const ok = await copyText(buildOnboardingPrompt(publicMcpUrl, cloudBrowserUrl));
    showToast(ok ? tr('已复制 Dots 绑定指令，发给你的 Dot 即可完成双向连接', 'Copied Dots setup prompt') : tr('复制失败', 'Copy failed'));
  });

  timeline?.addEventListener('click', async (e) => {
    const zoomImg = e.target.closest?.('[data-dots-zoom]');
    if (zoomImg && typeof window.__cwebOpenMediaModal === 'function') {
      window.__cwebOpenMediaModal(zoomImg.getAttribute('data-dots-zoom'), zoomImg.getAttribute('data-dots-name') || 'image.png');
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
          showToast(tr('复制失败', 'Copy failed'), 'error');
        }
      }
      return;
    }
    const msgBtn = e.target.closest?.('[data-dots-copy]');
    if (msgBtn) {
      const raw = msgBtn.getAttribute('data-dots-copy') || '';
      const ok = await copyText(raw);
      showToast(ok ? tr('已复制消息', 'Message copied') : tr('复制失败', 'Copy failed'), ok ? '' : 'error');
    }
  });
  jumpBottomBtn?.addEventListener('click', () => {
    if (timeline) {
      timelineScroll.scrollToBottom({ force: true, immediate: true, respectTouch: false });
    }
  });

  attachBtn?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = '';
  });
  inputEl?.addEventListener('paste', (e) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    if (addFiles(files) > 0) showToast(tr('已粘贴附件', 'Attachment pasted'));
  });
  const composerCard = workspace.querySelector('.dots-composer-card');
  composerCard?.addEventListener('dragover', (e) => {
    e.preventDefault();
    composerCard.classList.add('drag-over');
  });
  composerCard?.addEventListener('dragleave', () => composerCard.classList.remove('drag-over'));
  composerCard?.addEventListener('drop', (e) => {
    e.preventDefault();
    composerCard.classList.remove('drag-over');
    addFiles(e.dataTransfer?.files);
  });
  inputEl?.addEventListener('input', () => {
    resizeCompanionTextarea(inputEl);
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => saveCurrentDraft(), 200);
  });
  inputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void sendMessage();
    }
  });
  bindSendPointerGuard(sendBtn);
  sendBtn?.addEventListener('click', () => { void sendMessage(); });
  window.addEventListener('pagehide', () => saveCurrentDraft());
  restoreThreadDraft(currentThreadId);

  function syncDotsI18n() {
    if (inputEl) inputEl.placeholder = tr('给 Dots 发送消息…', 'Message Dots…');
    if (renameInput) renameInput.placeholder = tr('输入新的话题名称…', 'Enter new topic name…');
    workspace.querySelectorAll('[data-ui-zh]').forEach((node) => {
      node.textContent = isEn() ? (node.dataset.uiEn || node.textContent) : (node.dataset.uiZh || node.textContent);
    });
  }
  syncDotsI18n();
  new MutationObserver(() => {
    syncDotsI18n();
    renderAutoScrollUi();
    renderStatusChrome();
    renderThreadSelectors();
    renderInteractions();
    if (active) renderTimeline({ scroll: 'preserve' });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });

  // Live SSE event stream from Codex Web /api/events (`dotsEvent`)
  window.addEventListener('cweb:dots-event', (e) => {
    const ev = e.detail;
    if (!ev || typeof ev !== 'object') return;
    const eventThread = ev.thread_id || ev.threadId || ev.message?.thread_id || ev.run?.thread_id;
    if (pendingState && eventThread === currentThreadId && (ev.run !== undefined || ev.final || ev.type === 'done')) {
      pendingState.runChanged = true;
    }
    if (ev.type === 'snapshot' && ev.snapshot) {
      profile = ev.snapshot.profile || profile;
      if (Array.isArray(ev.snapshot.threads)) {
        threads = ev.snapshot.threads;
        unreadProactiveCount = 0;
      }
      if (ev.snapshot.runs && typeof ev.snapshot.runs === 'object') {
        activeRunsByThread = { ...ev.snapshot.runs };
      }
      if (ev.snapshot.queues && typeof ev.snapshot.queues === 'object') {
        holdQueue.setAllQueues(ev.snapshot.queues);
      }
      if (Array.isArray(ev.snapshot.pendingInteractions)) interactions = ev.snapshot.pendingInteractions;
      if (active) void loadState('preserve').catch(() => {});
      else {
        renderThreadSelectors();
        renderStatusChrome();
      }
      return;
    }
    if (ev.type === 'profile' && ev.profile) {
      profile = ev.profile;
      renderStatusChrome();
      return;
    }
    if (ev.type === 'threads' && Array.isArray(ev.threads)) {
      threads = ev.threads;
      unreadProactiveCount = 0;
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
    if (ev.type === 'queue_updated' && ev.threadId) {
      holdQueue.setThreadQueue(ev.threadId, ev.queue || []);
      renderStatusChrome();
      return;
    }
    if (ev.type === 'status' && ev.run) {
      const next = ev.activeRun === undefined ? ev.run : ev.activeRun;
      if (next && next === ev.run && ev.run.thread_id === currentThreadId && !acceptsRun(messages, next) && !['done', 'error'].includes(next.state)) return;
      if (!next || next.state === 'done') delete activeRunsByThread[ev.run.thread_id];
      else activeRunsByThread[ev.run.thread_id] = next;
      if (ev.run.thread_id === currentThreadId) applyCompanionStatus(messages, ev.run, m => pendingState?.changes.set(m.id, m));
      if (ev.run.thread_id === currentThreadId && active) {
        renderTimeline({ scroll: 'auto' });
      }
      renderStatusChrome();
      return;
    }
    if ((ev.type === 'user_message' || ev.type === 'message_updated') && ev.message) {
      if (ev.run !== undefined) {
        if (ev.run && ev.run.state !== 'done') activeRunsByThread[ev.message.thread_id] = ev.run;
        else delete activeRunsByThread[ev.message.thread_id];
      }
      if (ev.message.thread_id === currentThreadId) {
        upsertUserMessage(ev.message);
        if (active) renderTimeline({ scroll: 'auto' });
      }
      renderStatusChrome();
      return;
    }
    if ((ev.type === 'reply' || ev.type === 'reply_chunk') && ev.message) {
      if (!acceptCompanionReply(messages, ev)) return;
      const isProactiveEv = Boolean(ev.proactive || ev.message.proactive || String(ev.message.turn_id || '').startsWith('proactive_'));
      const hasServerThreads = Array.isArray(ev.threads);
      if (hasServerThreads) {
        threads = ev.threads;
        unreadProactiveCount = 0;
      }
      const run = activeRunsByThread[ev.message.thread_id];
      if (ev.run) activeRunsByThread[ev.message.thread_id] = ev.run;
      else if (ev.final && (run?.turn_id === ev.message.turn_id || ev.message.covered_turn_ids?.includes(run?.turn_id))) {
        delete activeRunsByThread[ev.message.thread_id];
      }
      if (ev.message.thread_id === currentThreadId) {
        applyCompanionReply(messages, ev, m => pendingState?.changes.set(m.id, m));
        pendingState?.changes.set(ev.message.id, ev.message);
        const idx = messages.findIndex((m) => m.id === ev.message.id);
        if (idx >= 0) messages[idx] = ev.message;
        else messages.push(ev.message);
        if (active) renderTimeline({ scroll: 'auto' });
        if (ev.type === 'reply' && ev.final && active && document.visibilityState === 'visible') {
          const curThread = threads.find((t) => t.id === currentThreadId);
          if (curThread) {
            curThread.unreadCount = 0;
            curThread.unreadProactiveCount = 0;
          }
          void apiJson('/api/dots/read', {
            method: 'POST',
            body: JSON.stringify({ thread_id: currentThreadId }),
          }).catch(() => {});
        }
      }
      if (ev.type === 'reply' && ev.final && isProactiveEv && (!active || ev.message.thread_id !== currentThreadId)) {
        if (!hasServerThreads) unreadProactiveCount += 1;
        const snippet = String(ev.message.content || '').replace(/\s+/g, ' ').trim().slice(0, 56);
        const srcTag = String(ev.message.source || '').trim();
        const labelPrefix = srcTag ? tr(`Dots 主动提醒(${srcTag})`, `Dots alert (${srcTag})`) : tr('Dots 主动提醒', 'Dots alert');
        showToast(`${labelPrefix}：${snippet || tr('收到新通知', 'New notification')}`);
      }
      if (hasServerThreads) renderThreadSelectors();
      renderStatusChrome();
      return;
    }
    if ((ev.type === 'interaction' || ev.type === 'interaction_resolved') && ev.interaction) {
      const idx = interactions.findIndex((i) => i.id === ev.interaction.id);
      if (idx >= 0) interactions[idx] = ev.interaction;
      else interactions.push(ev.interaction);
      if (ev.run !== undefined) {
        if (ev.run && ev.run.state !== 'done') activeRunsByThread[ev.interaction.thread_id] = ev.run;
        else delete activeRunsByThread[ev.interaction.thread_id];
      }
      renderInteractions();
      renderStatusChrome();
      if (ev.interaction.thread_id === currentThreadId && active) renderTimeline({ scroll: 'auto' });
    }
  });

  window.addEventListener('cweb:dots-connected', (e) => {
    const snap = e.detail?.snapshot;
    if (snap) {
      profile = snap.profile || profile;
      if (Array.isArray(snap.threads)) {
        threads = snap.threads;
        syncRunsFromThreads(threads);
      }
      if (snap.runs && typeof snap.runs === 'object') activeRunsByThread = { ...snap.runs };
      if (snap.queues && typeof snap.queues === 'object') holdQueue.setAllQueues(snap.queues);
      interactions = Array.isArray(snap.pendingInteractions) ? snap.pendingInteractions : interactions;
      renderThreadSelectors();
      renderStatusChrome();
      if (active) void loadState('preserve').catch(() => {});
    }
  });

  function syncBinding() {
    if (dotsSubscriptions?.bound) {
      forceShowSetup = false;
    } else if (dotsSubscriptions) {
      setupDismissed = false;
      try {
        if (localStorage.getItem('cweb_last_workspace') === 'dots') localStorage.removeItem('cweb_last_workspace');
      } catch {}
      if (location.hash === '#dots') history.replaceState(history.state, '', location.pathname + location.search);
    }
    renderStatusChrome();
  }
  window.addEventListener('cweb:dots-binding', syncBinding);
  syncBinding();

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveCurrentDraft();
      return;
    }
    if (document.visibilityState === 'visible') {
      if (active) {
        void loadState('preserve').catch(() => {});
      } else void refreshStatus().catch(() => {});
    }
  });

  async function refreshStatus() {
    const version = dotsVersion;
    const st = await apiJson('/api/dots/status');
    if (st.profile) profile = st.profile;
    if (st.publicMcpUrl) publicMcpUrl = st.publicMcpUrl;
    acceptDotsSubscriptions(st.subscriptions, version);
    if (Array.isArray(st.threads)) {
      threads = st.threads;
      syncRunsFromThreads(threads);
    }
    if (st.queues && typeof st.queues === 'object') holdQueue.setAllQueues(st.queues);
    if (Array.isArray(st.pendingInteractions)) interactions = st.pendingInteractions;
    renderThreadSelectors();
    renderStatusChrome();
  }
  const initialStatus = refreshStatus().catch(() => {});

  // Support Web Push click navigation (`/?notificationThread=dots:main` or `dots:<tid>`)
  const bootNotif = String(window.__cwebBootNotificationThread || new URLSearchParams(location.search).get('notificationThread') || '');
  if (pendingDotsNotificationTid) {
    switchCurrentThread(pendingDotsNotificationTid);
    pendingDotsNotificationTid = '';
    setMode(true, false);
  } else if (
    location.hash === '#dots'
    || (!location.hash && !bootNotif && localStorage.getItem('cweb_last_workspace') === 'dots')
  ) {
    const initialHash = location.hash;
    if (!dotsSubscriptions) await initialStatus;
    if (dotsSubscriptions?.bound !== false && location.hash === initialHash) setMode(true, false);
  }
  return true;
}

let dotsInitialized = false;
let dotsInitInFlight = null;
async function tryInitDots() {
  if (dotsInitialized) return true;
  if (dotsInitInFlight) return dotsInitInFlight;
  dotsInitInFlight = initDots()
    .then((ok) => {
      if (ok) dotsInitialized = true;
      return ok;
    })
    .finally(() => { dotsInitInFlight = null; });
  return dotsInitInFlight;
}
if (shell && openBtn && workspace) {
  tryInitDots().catch(() => {});
  window.addEventListener('cweb:app-ready', () => { void tryInitDots().catch(() => {}); });
  window.addEventListener('cweb:dots-connected', () => { void tryInitDots().catch(() => {}); });
  window.addEventListener('cweb:notification-open', (e) => {
    const target = String(e.detail?.thread || '');
    if (!target.startsWith('dots:') || dotsInitialized) return;
    pendingDotsNotificationTid = target.slice(5) || 'main';
    void tryInitDots().catch(() => {});
  });
  const loginModal = document.getElementById('loginModal');
  if (loginModal) {
    new MutationObserver(() => {
      if (loginModal.classList.contains('hidden')) tryInitDots().catch(() => {});
    }).observe(loginModal, { attributes: true, attributeFilter: ['class'] });
  }
}
