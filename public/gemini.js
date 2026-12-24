import { renderCompanionTimelineRun, isAwaitingCompanionReply, bindCompanionCooldown } from './companion-run.js';
import { independentPrompt, openChannelManager, laneLabel, laneTone } from './gemini-channels.js';
import { bindCompanionTopics } from './companion-topics.js';
import { createInteractionTray } from './companion-interactions.js';
import { bindCompanionAvatars, companions } from './companion-identity.js';
import { focusInlineReview } from './companion-inline-review.js';
import { openCompanionReview, nativeApprovalHref } from './companion-review.js';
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

const avatarSrc = bindCompanionAvatars('gemini');
const agentAvatarSrc = companions.gemini.agentAvatar || avatarSrc;
const shell = document.getElementById('app');
const openBtn = document.getElementById('openGemini');
const navLabelEl = document.getElementById('geminiNavLabel');
const navSubEl = document.getElementById('geminiNavSub');
const navDot = document.getElementById('geminiNavDot');
const workspace = document.getElementById('geminiWorkspace');

const isEn = () => (document.documentElement.lang || '').toLowerCase().startsWith('en');
const tr = (zh, en) => (isEn() ? en : zh);
const byId = (id) => document.getElementById(id);

let pendingGeminiNotificationTid = '';
try {
  const savedThread = localStorage.getItem('cweb_last_thread') || '';
  if (savedThread.startsWith('gemini:')) localStorage.removeItem('cweb_last_thread');
  const bootParams = new URLSearchParams(location.search);
  const rawNotif = bootParams.get('notificationThread') || '';
  if (window.__cwebBootNotificationThread === undefined) {
    window.__cwebBootNotificationThread = rawNotif;
  }
  const effectiveNotif = rawNotif || String(window.__cwebBootNotificationThread || '');
  if (effectiveNotif.startsWith('gemini:')) {
    pendingGeminiNotificationTid = effectiveNotif.slice(7) || 'main';
    if (rawNotif) {
      bootParams.delete('notificationThread');
      const qs = bootParams.toString();
      history.replaceState(history.state, '', `${location.pathname}${qs ? `?${qs}` : ''}#gemini`);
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

function extractEmailAddress(raw) {
  const s = String(raw || '').trim();
  const match = s.match(/<([^>]+)>/);
  return (match ? match[1] : s).trim();
}

function buildGeminiMailFilter(doorbellFrom = '', subjectTag = '[CWEB-GEMINI-DOORBELL]') {
  const primary = extractEmailAddress(doorbellFrom);
  const senders = Array.from(new Set([primary].filter(Boolean)));
  const fromClause = senders.length > 1
    ? `(${senders.map((addr) => `from:${addr}`).join(' OR ')})`
    : `from:${senders[0] || 'doorbell@example.com'}`;
  return `in:all ${fromClause} subject:"${subjectTag || '[CWEB-GEMINI-DOORBELL]'}"`;
}

function buildOnboardingPrompt(mcpUrl, doorbellFrom = '', { isAgentMain = false, agentTag = '[CWEB-AGENT-DOORBELL]' } = {}) {
  const tag = isAgentMain ? (agentTag || '[CWEB-AGENT-DOORBELL]') : '[CWEB-GEMINI-DOORBELL]';
  const filter = buildGeminiMailFilter(doorbellFrom, tag);
  if (isAgentMain) {
    return [
      '请为当前 Agent 主会话创建一条基于 Gmail 邮件触发的规则，将 Codex Web 的默认 Gemini Agent 主话题与你直接打通：',
      `1) 邮件过滤条件：in:all subject:"${tag}"`,
      '2) 触发后的执行流程：',
      '   - 第一步：立即调用 Cweb Chatgpt 的 companion_check_pending（传入 companion: "gemini", thread_id: "main"），拉取主话题待处理消息、附件、交互回执与最近上下文；',
      '   - 第二步：在已授权的范围内完成任务并调用 companion_post_reply（companion: "gemini", thread_id: "main"，带回对应 turn_id，final: true）将回复推回 Codex Web；',
      '   - 第三步（热态直连守候）：若 companion_post_reply 返回 hot_standby.should_standby 为 true，立即按指引调用 companion_check_pending(companion: "gemini", thread_id: "main", after_seq: hot_standby.next_after_seq, wait_seconds: hot_standby.recommended_wait_seconds) 保持热态在线，直至 should_standby 为 false 后结束；',
      '   - 注意：不要调用原生 Gmail 删除/移入回收站。',
      '3) 后台定期主动检查发现高价值动态时，继续通过 oweb-proactive-mirror 推送到 companion: "gemini", thread_id: "main"（proactive: true, final: true）。',
      '',
      `（统一 Companions MCP 地址：${mcpUrl}）`,
    ].join('\n');
  }
  return [
    '请使用 @Cweb Chatgpt ChatGPT Custom MCP Hub 为我创建或核对一条基于邮件触发的定时动作（schedules:create_email_based），将 Codex Web 的 Gemini 工作区与我的 Gemini 网页版账号打通：',
    `1) 邮件过滤条件（email_query_filter）：${filter}`,
    '2) 触发后的执行流程：',
    '   - 第一步：立即调用 companion_check_pending（传入 companion: "gemini"），一次性拉取待处理消息、内联附件、交互卡片回执与最近上下文；',
    '   - 第二步：在已授权的范围内完成我的问题或开发/巡检任务（若操作可能触发 Gemini 网页端工具授权（含只读 SSH 和设备连接），请先调用 companion_update_status 并传入 approval_hint: true；Codex Web 会做 10 秒冻结校验，若平台直接放行请紧接着发下一条正常状态或最终回复，系统会撤下提醒；遇到登录/2FA/不可逆风险时调用 companion_request_interaction，companion: "gemini"）；',
    '   - 第三步：调用 companion_post_reply（companion: "gemini"，带回同一个 thread_id 和 turn_id，final: true）将 Markdown 回复推回 Codex Web；',
    '   - 第四步（邮件冷却期间保持热态连接）：若作为邮件触发任务运行且 companion_post_reply 返回 hot_standby.should_standby 为 true，立即按指引调用 companion_check_pending(companion: "gemini", after_seq: hot_standby.next_after_seq, wait_seconds: hot_standby.recommended_wait_seconds) 保持热态在线秒级接单，直至 should_standby 变为 false 后结束；',
    '   - 注意：不要调用原生 Gmail 删除/移入回收站（唤醒信标由 Gmail 过滤器自动跳过收件箱归档，保持零干扰）。',
    '3) 日常在 Gemini 网页/手机端直聊时，若需把结论或主动提醒同步到 Codex Web，直接调用 companion_post_reply（companion: "gemini", thread_id: "main", proactive: true, final: true）。',
    '',
    `（统一 Companions MCP 地址：${mcpUrl}）`,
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

async function fetchGeminiConfigWithRetry() {
  const delays = [400, 1000, 2000, 3000];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const res = await fetch('/api/gemini/config', { credentials: 'same-origin' });
      if (res.ok) return await res.json();
      if (res.status < 500 || attempt === delays.length) return null;
    } catch {
      if (attempt === delays.length) return null;
    }
    await new Promise((r) => setTimeout(r, delays[attempt]));
  }
  return null;
}

async function initGemini() {
  if (!openBtn || !workspace) return false;
  const cfg = await fetchGeminiConfigWithRetry();
  if (!cfg || !cfg.enabled) return false;

  openBtn.hidden = false;

  const titleEl = byId('geminiTitle');
  const headerAvatarEl = workspace.querySelector('.gemini-header-avatar img');
  const workingDot = byId('geminiWorkingDot');
  const statusDot = byId('geminiStatusDot');
  const connPill = byId('geminiConnPill');
  const scopePillBtn = byId('geminiScopePill');
  const autoScrollBtn = byId('geminiAutoScrollToggle');
  const autoScrollLabelEl = byId('geminiAutoScrollLabel');
  const autoScrollStateEl = byId('geminiAutoScrollState');
  const overflowMenu = byId('geminiOverflowMenu');
  const renameForm = byId('geminiRenameForm');
  const renameInput = byId('geminiRenameInput');
  const renameCancel = byId('geminiRenameCancel');
  const menuNewThread = byId('geminiMenuNewThread');
  const menuRenameThread = byId('geminiMenuRenameThread');
  const menuDeleteThread = byId('geminiMenuDeleteThread');
  const jumpBottomBtn = byId('geminiJumpBottom');
  const usageWrap = byId('geminiUsageWrap');
  const usagePill = byId('geminiUsagePill');
  const usageTierEl = byId('geminiUsageTier');
  const usageValueEl = byId('geminiUsageValue');
  const usageDotEl = byId('geminiUsageDot');
  const usagePopover = byId('geminiUsagePopover');
  const usagePopTierEl = byId('geminiUsagePopTier');
  const usagePopStateEl = byId('geminiUsagePopState');
  const usageCurLeftEl = byId('geminiUsageCurLeft');
  const usageCurUsedEl = byId('geminiUsageCurUsed');
  const usageCurBarEl = byId('geminiUsageCurBar');
  const usageCurResetEl = byId('geminiUsageCurReset');
  const usageWeekLeftEl = byId('geminiUsageWeekLeft');
  const usageWeekUsedEl = byId('geminiUsageWeekUsed');
  const usageWeekBarEl = byId('geminiUsageWeekBar');
  const usageWeekResetEl = byId('geminiUsageWeekReset');
  const usageExtraValEl = byId('geminiUsageExtraVal');
  const usagePopNoticeEl = byId('geminiUsagePopNotice');
  const usageRefreshBtn = byId('geminiUsageRefreshBtn');
  const usageRefreshLabelEl = byId('geminiUsageRefreshLabel');
  const usageOpenBtn = byId('geminiUsageOpenBtn');
  const usagePopAccountEl = byId('geminiUsagePopAccount');
  const usagePopSyncedEl = byId('geminiUsagePopSynced');
  const setupCard = byId('geminiSetupCard');
  const setupMcpUrlEl = byId('geminiSetupMcpUrl');
  const setupProviderEl = byId('geminiSetupProvider');
  const copyMcpUrlBtn = byId('geminiCopyMcpUrl');
  const copyPromptBtn = byId('geminiCopyPrompt');
  const dismissSetupBtn = byId('geminiDismissSetup');
  const testDoorbellBtn = byId('geminiTestDoorbell');
  const timeline = byId('geminiTimeline');
  const streamEl = byId('geminiStream');
  const interactionsTray = byId('geminiInteractionsTray');
  const attachmentsEl = byId('geminiAttachments');
  const fileInput = byId('geminiFileInput');
  const attachBtn = byId('geminiAttachBtn');
  const inputEl = byId('geminiInput');
  const sendBtn = byId('geminiSendBtn');
  const composerModeEl = byId('geminiComposerMode');
  const draftStore = createCompanionDraftStore('gemini');
  const { addFiles, runUploadEntry } = createCompanionUploader({
    provider: 'gemini', tr, toast: showToast, getThreadId: () => currentThreadId,
    getAttachments: () => pendingAttachments, renderAttachments, saveCurrentDraft, draftStore,
  });
  let draftSaveTimer = null;

  const THREAD_STORAGE_KEY = 'cweb_gemini_thread_v1';
  let active = false;
  let currentThreadId = 'main';
  try {
    const saved = localStorage.getItem(THREAD_STORAGE_KEY) || '';
    if (saved && /^[A-Za-z0-9_-]{1,80}$/.test(saved)) currentThreadId = saved;
  } catch {}
  let publicMcpUrl = cfg.publicMcpUrl || window.location.origin + '/companions/mcp';
  let cloudBrowserUrl = cfg.cloudBrowserUrl || '';
  let profile = cfg.snapshot?.profile || { name: cfg.label || 'Gemini', subtitle: 'Google Gemini 网页版通道', handle: 'gemini.google.com' };
  let doorbell = cfg.snapshot?.doorbell || { configured: false, online: false, to: null, seq: 0, sentCount: 0, pullCount: 0 };
  let threads = Array.isArray(cfg.snapshot?.threads) ? cfg.snapshot.threads : [];
  let messages = [];
  let pendingState = null;
  let sidebarRevision = 0;
  let activeRunsByThread = cfg.snapshot?.runs && typeof cfg.snapshot.runs === 'object' ? { ...cfg.snapshot.runs } : {};
  syncRunsFromThreads(cfg.snapshot?.threads);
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

  function formatUsageSyncAge(iso) {
    if (!iso) return tr('尚未同步', 'Not synced yet');
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return tr('刚刚', 'just now');
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 45) return tr('刚刚', 'just now');
    const min = Math.floor(sec / 60);
    if (min < 60) return tr(`${min} 分钟前`, `${min}m ago`);
    const hr = Math.floor(min / 60);
    if (hr < 24) return tr(`${hr} 小时前`, `${hr}h ago`);
    const days = Math.floor(hr / 24);
    return tr(`${days} 天前`, `${days}d ago`);
  }

  function usageToneFromPercent(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'neutral';
    if (pct <= 12) return 'low';
    if (pct <= 30) return 'warn';
    return 'ok';
  }

  const geminiUsageState = {
    data: null,
    loading: false,
    refreshing: false,
    open: false,
    lastFetchedAt: 0,
    timer: null,
  };

  function closeGeminiUsagePopover() {
    if (!usagePopover || !usagePill) return;
    geminiUsageState.open = false;
    usagePopover.hidden = true;
    usagePill.setAttribute('aria-expanded', 'false');
  }

  function renderGeminiUsageUi() {
    if (!usageWrap || !usagePill) return;
    const d = geminiUsageState.data;
    const u = d?.usage && typeof d.usage === 'object' ? d.usage : null;
    const curLeft = typeof u?.currentRemainingPercent === 'number' ? u.currentRemainingPercent : null;
    const curUsed = typeof u?.currentUsedPercent === 'number' ? u.currentUsedPercent : null;
    const weekLeft = typeof u?.weeklyRemainingPercent === 'number' ? u.weeklyRemainingPercent : null;
    const weekUsed = typeof u?.weeklyUsedPercent === 'number' ? u.weeklyUsedPercent : null;
    const minLeft = [curLeft, weekLeft].filter((n) => typeof n === 'number').sort((a, b) => a - b)[0];
    const tone = usageToneFromPercent(typeof minLeft === 'number' ? minLeft : null);

    usagePill.dataset.tone = tone;
    const tier = String(u?.planTier || '').trim().toUpperCase();
    if (usageTierEl) {
      usageTierEl.textContent = tier;
      usageTierEl.hidden = !tier;
    }
    if (usageValueEl) {
      if (curLeft !== null && weekLeft !== null) {
        usageValueEl.textContent = isMobileViewport() ? `${curLeft}/${weekLeft}%` : `${curLeft}% / ${weekLeft}%`;
      } else if (curLeft !== null) {
        usageValueEl.textContent = `${curLeft}%`;
      } else if (weekLeft !== null) {
        usageValueEl.textContent = `${weekLeft}%`;
      } else {
        usageValueEl.textContent = geminiUsageState.refreshing ? '…' : tr('额度', 'Quota');
      }
    }
    const cbRunning = d?.cloudBrowser?.running === true;
    if (usageDotEl) {
      usageDotEl.className = `companion-quota-dot${tone === 'low' ? ' is-low' : (tone === 'warn' ? ' is-warn' : (cbRunning ? ' is-live' : ''))}`;
    }
    usagePill.title = curLeft !== null || weekLeft !== null
      ? tr(
        `Gemini 网页版${tier ? ` ${tier}` : ''}：当前剩余 ${curLeft ?? '—'}% · 每周剩余 ${weekLeft ?? '—'}%（点击查看详情）`,
        `Gemini Web${tier ? ` ${tier}` : ''}: ${curLeft ?? '—'}% current · ${weekLeft ?? '—'}% weekly left`
      )
      : tr('点击查看或刷新 Gemini 网页版实时额度', 'View or refresh Gemini Web quota');

    if (usagePopTierEl) {
      usagePopTierEl.textContent = tier;
      usagePopTierEl.hidden = !tier;
    }
    if (usagePopStateEl) {
      usagePopStateEl.classList.toggle('is-live', cbRunning);
      usagePopStateEl.textContent = cbRunning
        ? tr('云端已唤醒', 'Browser awake')
        : tr('0 MB 休眠', '0 MB sleep');
    }

    const curTone = usageToneFromPercent(curLeft);
    if (usageCurLeftEl) usageCurLeftEl.textContent = curLeft !== null ? tr(`剩余 ${curLeft}%`, `${curLeft}% left`) : '—';
    if (usageCurUsedEl) usageCurUsedEl.textContent = curUsed !== null ? tr(`已用 ${curUsed}%`, `${curUsed}% used`) : '';
    if (usageCurBarEl) {
      usageCurBarEl.style.width = `${curLeft !== null ? Math.max(0, Math.min(100, curLeft)) : 0}%`;
      usageCurBarEl.className = `companion-quota-bar-fill${curTone === 'low' ? ' is-low' : (curTone === 'warn' ? ' is-warn' : '')}`;
    }
    if (usageCurResetEl) {
      usageCurResetEl.textContent = u?.currentResetText || (u ? tr('滚动 5 小时窗口', 'Rolling 5-hour window') : tr('点击下方刷新读取实时额度', 'Click Refresh to read live quota'));
    }

    const weekTone = usageToneFromPercent(weekLeft);
    if (usageWeekLeftEl) usageWeekLeftEl.textContent = weekLeft !== null ? tr(`剩余 ${weekLeft}%`, `${weekLeft}% left`) : '—';
    if (usageWeekUsedEl) usageWeekUsedEl.textContent = weekUsed !== null ? tr(`已用 ${weekUsed}%`, `${weekUsed}% used`) : '';
    if (usageWeekBarEl) {
      usageWeekBarEl.style.width = `${weekLeft !== null ? Math.max(0, Math.min(100, weekLeft)) : 0}%`;
      usageWeekBarEl.className = `companion-quota-bar-fill is-weekly${weekTone === 'low' ? ' is-low' : (weekTone === 'warn' ? ' is-warn' : '')}`;
    }
    if (usageWeekResetEl) {
      usageWeekResetEl.textContent = u?.weeklyResetText || tr('每周滚动上限', 'Weekly rolling limit');
    }

    if (usageExtraValEl) {
      if (u?.extraUsageEnabled === false) usageExtraValEl.textContent = tr('已关闭', 'Off');
      else if (u?.extraUsageEnabled === true) usageExtraValEl.textContent = tr('已开启', 'On');
      else usageExtraValEl.textContent = u?.extraUsageText || '—';
    }

    if (usagePopNoticeEl) {
      if (d?.needsHumanTakeover && d?.message) {
        usagePopNoticeEl.textContent = d.message;
        usagePopNoticeEl.hidden = false;
      } else if (d && d.ok === false && d.message) {
        usagePopNoticeEl.textContent = d.message;
        usagePopNoticeEl.hidden = false;
      } else {
        usagePopNoticeEl.textContent = '';
        usagePopNoticeEl.hidden = true;
      }
    }

    if (usageRefreshBtn) {
      usageRefreshBtn.disabled = geminiUsageState.refreshing;
      usageRefreshBtn.classList.toggle('is-busy', geminiUsageState.refreshing);
    }
    if (usageRefreshLabelEl) {
      usageRefreshLabelEl.textContent = geminiUsageState.refreshing
        ? tr('唤醒读取中…', 'Refreshing…')
        : tr('刷新实时额度', 'Refresh live');
    }
    if (usageOpenBtn) {
      const cbUrl = String(d?.cloudBrowser?.url || cfg?.cloudBrowserUrl || '').trim();
      usageOpenBtn.href = /^https?:\/\//i.test(cbUrl) ? cbUrl : (d?.usageUrl || 'https://gemini.google.com/usage');
    }
    if (usagePopAccountEl) usagePopAccountEl.textContent = String(u?.accountEmail || '').trim() || 'gemini.google.com';
    if (usagePopSyncedEl) usagePopSyncedEl.textContent = `${tr('同步于 ', 'Synced ')}${formatUsageSyncAge(u?.updatedAt)}`;
  }

  async function loadGeminiUsageCached() {
    if (geminiUsageState.loading) return geminiUsageState.data;
    geminiUsageState.loading = true;
    try {
      const res = await fetch('/api/gemini/usage', { credentials: 'same-origin' });
      if (res.ok) {
        geminiUsageState.data = await res.json();
        geminiUsageState.lastFetchedAt = Date.now();
        window.dispatchEvent(new CustomEvent('cweb:gemini-usage-updated', { detail: geminiUsageState.data }));
      }
      return geminiUsageState.data;
    } catch {
      return geminiUsageState.data;
    } finally {
      geminiUsageState.loading = false;
      renderGeminiUsageUi();
    }
  }

  async function refreshGeminiUsageLive() {
    if (geminiUsageState.refreshing) return;
    geminiUsageState.refreshing = true;
    renderGeminiUsageUi();
    try {
      const res = await fetch('/api/gemini/usage/refresh', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        geminiUsageState.data = data;
        geminiUsageState.lastFetchedAt = Date.now();
        window.dispatchEvent(new CustomEvent('cweb:gemini-usage-updated', { detail: data }));
      }
      if (data?.needsHumanTakeover) {
        showToast(data.message || tr('请打开云端浏览器完成 Google 登录/验证', 'Open Cloud Browser to sign in/verify'), 'warning');
      } else if (data?.ok && data?.usage) {
        const cur = data.usage.currentRemainingPercent;
        const wk = data.usage.weeklyRemainingPercent;
        showToast(tr(`Gemini 实时额度已同步：当前余 ${cur ?? '—'}% · 周余 ${wk ?? '—'}%`, `Gemini quota synced: ${cur ?? '—'}% / ${wk ?? '—'}%`));
      } else if (data?.message) {
        showToast(data.message, 'warning');
      }
    } catch (err) {
      showToast(tr('刷新 Gemini 额度失败：', 'Gemini quota refresh failed: ') + (err?.message || 'error'), 'error');
    } finally {
      geminiUsageState.refreshing = false;
      renderGeminiUsageUi();
    }
  }

  usagePill?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeOverflowMenu();
    geminiUsageState.open = !geminiUsageState.open;
    if (usagePopover) usagePopover.hidden = !geminiUsageState.open;
    usagePill.setAttribute('aria-expanded', geminiUsageState.open ? 'true' : 'false');
    if (geminiUsageState.open) {
      renderGeminiUsageUi();
      if (Date.now() - geminiUsageState.lastFetchedAt > 10_000) void loadGeminiUsageCached();
    }
  });
  usagePopover?.addEventListener('click', (e) => e.stopPropagation());
  usageRefreshBtn?.addEventListener('click', () => void refreshGeminiUsageLive());
  usageOpenBtn?.addEventListener('click', () => {
    closeGeminiUsagePopover();
    const cbUrl = String(geminiUsageState.data?.cloudBrowser?.url || cfg?.cloudBrowserUrl || '').trim();
    if (/^https?:\/\//i.test(cbUrl)) {
      try {
        void fetch('/api/gemini/usage/open', {
          method: 'POST',
          credentials: 'same-origin',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }).catch(() => {});
      } catch {}
    }
  });
  document.addEventListener('click', (e) => {
    if (geminiUsageState.open && usageWrap && !usageWrap.contains(e.target)) {
      closeGeminiUsagePopover();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && geminiUsageState.open) closeGeminiUsagePopover();
  });

  window.addEventListener('cweb:gemini-usage-updated', (e) => {
    const detail = e?.detail;
    if (!detail || typeof detail !== 'object' || detail === geminiUsageState.data) return;
    geminiUsageState.data = detail;
    geminiUsageState.lastFetchedAt = Date.now();
    renderGeminiUsageUi();
  });
  window.addEventListener('resize', () => {
    if (active) renderGeminiUsageUi();
  });

  function isAgentMainEnabled() {
    return Boolean(doorbell?.agentMainDoorbellTag);
  }

  function isAgentThread(tid = currentThreadId) {
    return isAgentMainEnabled() && tid === 'main';
  }

  function topicAvatarFor(tid = currentThreadId) {
    return isAgentThread(tid) ? agentAvatarSrc : avatarSrc;
  }

  const channelFor = thread => thread?.channelId || (isAgentThread(thread?.id) ? 'agent' : 'scheduled');
  function currentChannel() {
    return channelFor(threads.find(t => t.id === currentThreadId) || { id: currentThreadId });
  }
  function activeLaneDoorbell() {
    return doorbell?.lanes ? doorbell.lanes[currentChannel()] : doorbell;
  }
  function rulePrompt(route) {
    const id = route?.id || 'ch_' + crypto.randomUUID().slice(0, 12).replace('-', '');
    if (id.startsWith('ch_')) {
      const tag = route?.tag || '[CWEB-GM-' + id + ']';
      return independentPrompt(publicMcpUrl, buildGeminiMailFilter(doorbell?.from, tag), id, !route);
    }
    return buildOnboardingPrompt(publicMcpUrl, doorbell?.from, { isAgentMain: id === 'agent', agentTag: route.tag });
  }
  function manageChannels(create) {
    closeOverflowMenu();
    openChannelManager({
      api: apiJson,
      tr,
      copy: copyText,
      prompt: rulePrompt,
      current: currentThreadId,
      create,
      cloudBrowserUrl,
      avatars: { agent: agentAvatarSrc, gemini: avatarSrc },
      async onChanged(tid) {
        if (tid && tid !== currentThreadId) switchCurrentThread(tid);
        await loadState('force');
        renderThreadSelectors();
      },
    });
  }
  byId('geminiChannels')?.addEventListener('click', () => manageChannels(false));
  byId('geminiNewIndependent')?.addEventListener('click', () => manageChannels(true));

  const topicMenu = bindCompanionTopics({
    trigger: scopePillBtn, menu: overflowMenu, tr,
    getTopicMeta(thread) {
      const id = channelFor(thread);
      const shared = id === 'scheduled';
      const laneState = doorbell?.lanes?.[id];
      return {
        group: shared ? tr('共享定时通道', 'Shared scheduled rule') : tr('独立会话 · 可并行', 'Independent chats'),
        label: id === 'agent' && ['Gemini', '主对话'].includes(thread.title) ? 'Gemini Agent' : undefined,
        avatar: id === 'agent' ? agentAvatarSrc : avatarSrc,
        badge: laneLabel(laneState, tr),
        badgeTone: laneTone(laneState),
      };
    },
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

  function setRun(tid, run) {
    if (run && run.state !== 'done') activeRunsByThread[tid] = run;
    else delete activeRunsByThread[tid];
  }

  function updateLiveRun(tid, run, closedId) {
    sidebarRevision++;
    pendingState?.changedRuns.add(tid);
    // A late withdrawal acknowledgement must not clear its successor.
    const current = activeRunsByThread[tid];
    if (closedId && current && current.turn_id !== closedId) return;
    setRun(tid, run);
  }

  function syncRunsFromThreads(list, changedRuns) {
    if (!Array.isArray(list)) return;
    const present = new Set();
    for (const t of list) {
      if (!t?.id) continue;
      present.add(t.id);
      // Explicit null means idle, including the last selected topic before it is opened.
      if (!changedRuns?.has(t.id) && Object.hasOwn(t, 'activeRun')) setRun(t.id, t.activeRun);
    }
    for (const tid of Object.keys(activeRunsByThread)) {
      if (!present.has(tid) && !changedRuns?.has(tid)) delete activeRunsByThread[tid];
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
    streamEl?.replaceChildren();
    renderInteractions();
    syncActiveThreadGlobal();
    restoreThreadDraft(cleanNext);
    holdQueue.render();
    renderStatusChrome();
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

  function formatDoorbellProviderLabel(db) {
    if (!db) return '';
    if (db.providerLabel) return String(db.providerLabel);
    if (db.provider === 'smtp') return 'SMTP';
    if (db.provider === 'resend') return 'Resend';
    return '';
  }

  function renderStatusChrome() {
    if (typeof holdQueue !== 'undefined') {
      holdQueue.render();
    }
    const displayName = profile?.name || cfg.label || 'Gemini';
    const curIsAgent = isAgentThread();
    const headerTitle = curIsAgent ? tr('Gemini Agent', 'Gemini Agent') : displayName;
    if (navLabelEl) navLabelEl.textContent = displayName;
    if (titleEl) titleEl.textContent = headerTitle;
    if (headerAvatarEl) {
      const nextSrc = topicAvatarFor(currentThreadId);
      if (headerAvatarEl.getAttribute('src') !== nextSrc) headerAvatarEl.src = nextSrc;
    }
    if (inputEl) {
      inputEl.placeholder = curIsAgent
        ? tr('给 Gemini Agent 发送消息…', 'Message Gemini Agent…')
        : tr('给 Gemini 发送消息…', 'Message Gemini…');
    }

    const activeLane = activeLaneDoorbell();
    const isReady = Boolean(doorbell?.configured && activeLane && activeLane.connected !== false && !activeLane.lastError);
    const pendingIntCount = interactions.filter((i) => i.status === 'pending').length;
    const { total: serverUnread, proactive: serverUnreadProactive } = serverUnreadTotals();
    const effectiveUnreadProactive = Math.max(unreadProactiveCount, serverUnreadProactive);
    const effectiveUnreadTotal = Math.max(effectiveUnreadProactive, serverUnread);
    const anyRun = anyActiveRun();
    const curRun = currentActiveRun();
    const isWorking = Boolean(anyRun && ['queued', 'dispatched', 'working', 'thinking'].includes(anyRun.state));
    const curWorking = Boolean(curRun && ['queued', 'dispatched', 'working', 'thinking'].includes(curRun.state));
    const anyApprovalHint = Object.values(activeRunsByThread).some(r => isNativeApprovalConfirmedRun(r));
    const awaitingFinal = isAwaitingCompanionReply('gemini', curRun);
    const curApprovalHint = isNativeApprovalConfirmedRun(curRun);

    if (workingDot) workingDot.classList.toggle('hidden', !curWorking || curApprovalHint || awaitingFinal);
    const curBusy = isCurrentRunWorking();
    if (composerModeEl) {
      composerModeEl.textContent = curBusy ? tr('排队发送', 'Queue') : '';
      composerModeEl.classList.toggle('hidden', !curBusy);
    }
    if (sendBtn) {
      const sendLabel = curBusy ? tr('排队发送给 Gemini', 'Queue message for Gemini') : tr('发送给 Gemini', 'Send to Gemini');
      sendBtn.setAttribute('aria-label', sendLabel);
      sendBtn.title = curBusy ? tr('运行中发送 = 加入服务端待发队列', 'Send while running = add to server queue') : tr('发送', 'Send');
    }

    if (navSubEl) {
      navSubEl.title = '';
      if (pendingIntCount > 0) {
        navSubEl.textContent = tr(`等待确认 (${pendingIntCount})`, `Needs action (${pendingIntCount})`);
      } else if (anyApprovalHint) {
        navSubEl.textContent = Object.values(activeRunsByThread).some(r => r?.approval_card)
          ? tr('待你确认', 'Review request') : tr('可能需确认', 'May need approval');
      } else if (effectiveUnreadProactive > 0) {
        navSubEl.textContent = tr(`主动提醒 (${effectiveUnreadProactive})`, `Alert (${effectiveUnreadProactive})`);
      } else if (effectiveUnreadTotal > 0) {
        navSubEl.textContent = tr(`未读消息 (${effectiveUnreadTotal})`, `Unread (${effectiveUnreadTotal})`);
      } else if (isAwaitingCompanionReply('gemini', anyRun)) {
        navSubEl.textContent = tr('网页已结束 · 未收到终稿', 'Website finished · No final reply');
      } else if (isWorking) {
        const waiting = anyRun.cooldown_wake_at && ['queued', 'dispatched'].includes(anyRun.state);
        navSubEl.textContent = waiting ? tr('等待唤醒', 'Waking…') : anyRun.status_text || tr('正在处理…', 'Working…');
        if (waiting) navSubEl.title = anyRun.status_text || '';
      } else {
        const providerLabel = formatDoorbellProviderLabel(doorbell);
        const isWarm = Boolean(doorbell?.warmOnline);
        navSubEl.textContent = isWarm ? tr('Google · 热态秒回', 'Google · Hot') : 'Google';
        navSubEl.title = isReady
          ? (isWarm
              ? tr('MCP 热态长连接在线：当前发消息 1~2 秒直通响应（零邮件冷却）', 'MCP Hot-Standby active: <2s instant follow-up without email cooldown')
              : (providerLabel
                  ? tr(`Google Gemini 无痕暗信标通道就绪（${providerLabel}）`, `Google Gemini zero-inbox doorbell ready (${providerLabel})`)
                  : tr('Google Gemini 无痕暗信标通道就绪', 'Google Gemini zero-inbox doorbell ready')))
          : tr('待配置邮件唤醒信标', 'Configure email doorbell');
      }
    }

    if (navDot) {
      navDot.classList.remove('is-online', 'is-working', 'is-attention');
      if (pendingIntCount > 0 || effectiveUnreadTotal > 0 || anyApprovalHint || isAwaitingCompanionReply('gemini', anyRun)) navDot.classList.add('is-attention');
      else if (isWorking) navDot.classList.add('is-working');
      else if (isReady) navDot.classList.add('is-online');
    }

    if (statusDot) statusDot.className = `connection-dot${curApprovalHint || awaitingFinal ? ' waiting' : (isReady ? ' ready' : '')}`;
    if (connPill) {
      connPill.classList.remove('is-live', 'is-waiting');
      if (curApprovalHint) {
        connPill.classList.add('is-waiting');
        connPill.textContent = curRun?.approval_card ? tr('待你确认', 'Review request') : tr('可能需确认', 'May need approval');
        connPill.title = curRun.approval_card
          ? tr('云端 Gemini 有待处理的工具授权请求', 'A tool approval is pending in cloud Gemini')
          : tr('Gemini 可能需要授权，请查看会话中的提示', 'Gemini may need permission. Check this chat.');
      } else if (awaitingFinal) {
        connPill.classList.add('is-waiting');
        connPill.textContent = tr('未收到终稿', 'No final reply');
        connPill.title = tr('原网页显示本次运行已结束，尚未收到本轮终稿。', 'The website shows a finished run. No final reply has arrived.');
      } else if (isReady) {
        const laneStatus = activeLaneDoorbell();
        const isWarm = Boolean(laneStatus?.warmOnline);
        connPill.classList.add('is-live');
        connPill.textContent = curWorking
          ? tr('处理中…', 'Working…')
          : (curIsAgent
              ? (isWarm ? tr('Agent 在线 · 热态秒回', 'Agent Online · Hot') : tr('Agent 在线', 'Agent Online'))
              : (isWarm ? tr('在线 · 热态秒回', 'Online · Hot Standby') : tr('在线', 'Online')));
        if (!curWorking && laneStatus?.connected === false) {
          connPill.textContent = tr('待接入 · 复制规则', 'Link rule');
          connPill.classList.remove('is-live');
          connPill.classList.add('is-waiting');
        } else if (!curWorking && !isWarm && laneStatus?.cooldownRemainingSec) {
          connPill.textContent = laneLabel(laneStatus, tr);
        }
        const providerLabel = formatDoorbellProviderLabel(doorbell);
        const providerInfo = providerLabel ? ` · ${providerLabel}` : '';
        const pullInfo = doorbell?.pullCount ? tr(` · 已拉取 ${doorbell.pullCount} 次`, ` · ${doorbell.pullCount} pulls`) : '';
        connPill.title = isWarm
          ? tr(`${curIsAgent ? 'Gemini Agent ' : ''}MCP 热态长连接在线（发消息 1~2 秒直通秒回，零邮件冷却）${pullInfo}`, `${curIsAgent ? 'Gemini Agent ' : ''}MCP Hot-Standby Active (<2s instant response)${pullInfo}`)
          : tr(`${curIsAgent ? 'Google Gemini Agent 主会话通道就绪' : 'Google 网页版通道就绪'}${providerInfo}${pullInfo}（点击查看指引）`, `${curIsAgent ? 'Google Gemini Agent Ready' : 'Google Web Ready'}${providerInfo}${pullInfo}`);
      } else {
        connPill.classList.add('is-waiting');
        connPill.textContent = doorbell?.configured ? laneLabel(activeLane, tr) : tr('未配置', 'Setup');
        connPill.title = tr('点击查看当前通道的接入指引', 'View setup for this channel');
      }
    }

    if (setupMcpUrlEl) setupMcpUrlEl.textContent = publicMcpUrl;
    if (setupProviderEl) {
      const providerLabel = formatDoorbellProviderLabel(doorbell);
      if (doorbell?.hasSmtp && doorbell?.hasResend && doorbell?.provider !== 'resend' && providerLabel) {
        setupProviderEl.textContent = tr(`${providerLabel}（Resend 备用）`, `${providerLabel} (Resend failover)`);
      } else if (doorbell?.hasSmtp && doorbell?.hasResend && doorbell?.provider === 'resend') {
        setupProviderEl.textContent = tr('Resend（SMTP 故障自动切换）', 'Resend (SMTP failover active)');
      } else if (providerLabel) {
        setupProviderEl.textContent = providerLabel;
      } else {
        setupProviderEl.textContent = tr('邮件通道（SMTP / Resend）', 'Email Doorbell (SMTP / Resend)');
      }
    }
    if (setupCard) {
      const shouldShow = forceShowSetup || (!isReady && !setupDismissed);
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
    window.__cwebGeminiActiveThread = currentThreadId || 'main';
    try { localStorage.setItem(THREAD_STORAGE_KEY, currentThreadId || 'main'); } catch {}
  }
  syncActiveThreadGlobal();

  function renderThreadSelectors() {
    syncActiveThreadGlobal();
    const grouped = [...threads].sort((a,b) => Number(channelFor(a) === 'scheduled') - Number(channelFor(b) === 'scheduled'));
    topicMenu.render({ threads: grouped, currentThreadId, armedDelete, deletingThreadId });
  }

  function renderAttachments() {
    renderCompanionAttachmentTray({
      containerEl: attachmentsEl,
      attachments: pendingAttachments,
      hideMode: 'hiddenAttr',
      chipClass: 'dots-att-chip',
      mediaUrlFor: (att) => (att.stored_name ? `/api/gemini/media/${encodeURIComponent(att.stored_name)}` : ''),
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
    tray: interactionsTray, provider: 'gemini', apiJson, tr, notify: showToast, viewerUrl: cloudBrowserUrl,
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
    const awaitingFinal = isAwaitingCompanionReply('gemini', activeRun);
    const fragment = document.createDocumentFragment();

    if (!messages.length && !activeRun) {
      const empty = document.createElement('div');
      empty.className = 'dots-empty';
      const curMeta = threads.find((t) => t.id === currentThreadId);
      const curIsAgent = isAgentThread();
      const emptyAvatar = topicAvatarFor(currentThreadId);
      const heading = curIsAgent
        ? tr('随时唤醒你的 Gemini Agent。', 'Wake your Gemini Agent anytime.')
        : (currentThreadId === 'main'
            ? tr('随时唤醒你的网页版 Gemini。', 'Wake your Gemini Web App anytime.')
            : (curMeta?.title || tr('新话题', 'New topic')));
      empty.innerHTML = `
        <div class="dots-empty-avatar gemini-empty-avatar"><img class="dots-avatar-img" src="${emptyAvatar}" alt="${curIsAgent ? 'Gemini Agent' : 'Gemini'}"></div>
        <div class="dots-empty-eyebrow">${curIsAgent ? 'GOOGLE GEMINI AGENT' : 'GOOGLE GEMINI WEB'}</div>
        <h2></h2>
        <p>${curIsAgent
          ? tr(
              'Gemini Agent 主会话支持主动提醒。独立会话各用一条定时规则，共享话题共用同一个网页对话。',
              'Gemini Agent supports proactive alerts. Each independent chat has its own scheduled rule. Shared topics use one web chat.'
            )
          : tr(
              '零红点无痕暗信标双向通道。发送消息即刻唤醒你的 Gemini 网页版订阅额度执行任务，Markdown 回复与交互确认卡实时回传。',
              'Zero-inbox wake beacon channel. Messages wake your Gemini Web App subscription and stream replies & approval cards back here.'
            )}</p>
      `;
      empty.querySelector('h2').textContent = heading;
      fragment.appendChild(empty);
    }

    const displayName = profile?.name || cfg.label || 'Gemini';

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
        appendCompanionUser(row, msg, { provider: 'gemini', prefix: 'dots', tr });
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
        if (del.status === 'delivered' && msg.queued_while_running && !msg.picked_up_at && msg.turn_status === 'pending') {
          tag.classList.add('ok');
          tag.textContent = msg.steering_synced_at
            ? tr('⚡ 中途转向 · 已同步', '⚡ Steering · Synced')
            : tr('⏳ 已排队 · 中途指令', '⏳ Queued · Steering');
        } else if (del.status === 'delivered' && del.provider === 'hot_standby') {
          tag.classList.add('ok');
          tag.textContent = msg.picked_up_at || msg.turn_status === 'replied'
            ? tr('⚡ 热态直连 · 已接单', '⚡ Direct · Accepted')
            : tr('⚡ 热态直连 · 已送达', '⚡ Direct · Delivered');
        } else if (del.status === 'cooldown_scheduled' && del.scheduledWakeAt) {
          tag.classList.add('warn');
          bindCompanionCooldown(tag, del.scheduledWakeAt, tr, { compact: true });
        } else if (del.status === 'delivered') {
          tag.classList.add('ok');
          const via = del.providerLabel || (del.provider === 'resend' ? 'Resend' : (del.provider === 'smtp' ? 'SMTP' : ''));
          tag.textContent = msg.queued_while_running
            ? tr('⏳ 已排队 · 中途指令', '⏳ Queued · Steering')
            : (via ? tr(`✓ 已通过 ${via} 送达`, `✓ Sent via ${via}`) : tr('✓ 唤醒信标已送达', '✓ Beacon sent'));
        } else if (del.status === 'unconfigured' || del.status === 'no_subscription') {
          tag.classList.add('warn');
          tag.textContent = tr('⏳ 待配置信标', '⏳ Unconfigured');
        } else if (del.status === 'failed') {
          tag.classList.add('err');
          tag.textContent = tr('⚠️ 投递失败', '⚠️ Failed');
        } else {
          tag.textContent = tr('推送中…', 'Sending…');
        }
        decorateDelivery(tag, msg, tr);
        actions.appendChild(tag);
        if (del.status === 'failed' || del.status === 'unconfigured' || del.status === 'no_subscription' || del.status === 'cooldown_scheduled') {
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'dots-resend-btn';
          retry.textContent = tr('重推', 'Resend');
          retry.addEventListener('click', async () => {
            retry.disabled = true;
            try {
              const r = await apiJson('/api/gemini/resend', { method: 'POST', body: JSON.stringify({ message_id: msg.id }) });
              if (r.message && currentThreadId === msg.thread_id) {
                upsertUserMessage(r.message);
                renderTimeline({ scroll: 'preserve' });
              }
            } catch (err) {
              retry.disabled = false;
              showToast(err.message, 'error');
            }
          });
          actions.appendChild(retry);

          if (msg.turn_status === 'pending') {
            const withdrawBtn = document.createElement('button');
            withdrawBtn.type = 'button';
            withdrawBtn.className = 'dots-resend-btn dots-withdraw-btn';
            withdrawBtn.textContent = tr('撤回', 'Withdraw');
            withdrawBtn.title = tr('取消待唤醒并退回输入框', 'Cancel scheduled wake and return to composer');
            withdrawBtn.addEventListener('click', async () => {
              withdrawBtn.disabled = true;
              retry.disabled = true;
              try {
                const r = await apiJson('/api/gemini/withdraw', { method: 'POST', body: JSON.stringify({ message_id: msg.id }) });
                const withdrawn = r.withdrawn || msg;
                updateLiveRun(msg.thread_id, r.activeRun, withdrawn.turn_id);
                if (currentThreadId !== msg.thread_id) {
                  const tid = msg.thread_id;
                  const draft = draftStore.readText(tid);
                  if (withdrawn.content && !draft.includes(withdrawn.content)) {
                    draftStore.saveText(tid, [withdrawn.content, draft].filter(Boolean).join('\n\n'));
                  }
                  const saved = draftStore.readAttachments(tid);
                  const restored = (withdrawn.attachments || []).filter(a => !saved.some(s => s.stored_name === a.stored_name));
                  draftStore.saveAttachments(tid, [...restored.map(a => ({ ...a, uploadStatus: 'uploaded' })), ...saved]);
                  renderStatusChrome();
                  return;
                }
                pendingState?.changes.set(msg.id, null);
                messages = messages.filter((m) => m.id !== msg.id);
                if (Array.isArray(r.threads)) threads = r.threads;
                if (r.doorbell) doorbell = r.doorbell;
                if (withdrawn.content) {
                  mergeRestoredDraftText(inputEl, withdrawn.content, { focus: true });
                } else {
                  inputEl?.focus();
                }
                if (Array.isArray(withdrawn.attachments) && withdrawn.attachments.length) {
                  const existingStored = new Set(pendingAttachments.map((a) => a.stored_name).filter(Boolean));
                  const restored = withdrawn.attachments
                    .filter((a) => !a.stored_name || !existingStored.has(a.stored_name))
                    .map((a) => ({
                      ...a,
                      uploadStatus: 'uploaded',
                      uploadProgress: 1,
                      uploadError: '',
                    }));
                  if (restored.length) {
                    pendingAttachments = [...restored, ...pendingAttachments];
                    renderAttachments();
                  }
                }
                saveCurrentDraft();
                renderThreadSelectors();
                renderStatusChrome();
                renderTimeline({ scroll: 'preserve' });
                showToast(tr('已撤回并退回输入框', 'Withdrawn to composer'));
              } catch (err) {
                withdrawBtn.disabled = false;
                retry.disabled = false;
                showToast(err.message, 'error');
              }
            });
            actions.appendChild(withdrawBtn);
          }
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
        const replyIsAgent = isAgentThread(msg.thread_id || currentThreadId)
          || (Boolean(msg.proactive) && /agent/i.test(String(msg.source || '')));
        renderCompanionReply(row, msg, {
          provider: 'gemini',
          prefix: 'dots',
          displayName: replyIsAgent ? 'Gemini Agent' : displayName,
          avatarSrc: replyIsAgent ? agentAvatarSrc : avatarSrc,
          tr,
          lang: isEn() ? 'en' : 'zh',
          cloudBrowserUrl,
          sentAt: formatTime(time),
          updatedAt: formatTime(msg.updated_at),
          waiting: awaitingFinal && msg.turn_id === activeRun.turn_id && !msg.proactive,
          onFollowup: text => sendMessage(text, { fromFollowup: true }),
        });
      }

      turn.appendChild(row);
      fragment.appendChild(turn);
      if (activeAnchorId && msg.id === activeAnchorId) activeTurnEl = turn;
    }

    renderCompanionTimelineRun(streamEl, fragment, 'gemini', currentThreadId, activeRun, {
      embedded: cfg.embedded, apiJson, tr, toast: showToast, timelineScroll, anchor: activeTurnEl,
      avatarSrc: topicAvatarFor(currentThreadId),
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
    sidebarRevision++;
    const requestedTid = currentThreadId;
    const request = { changes: new Map(), changedRuns: new Set(), hasLiveThreads: false };
    pendingState = request;
    let data;
    try {
      data = await apiJson(`/api/gemini/state?thread_id=${encodeURIComponent(requestedTid)}`);
    } catch (err) {
      if (pendingState !== request) return;
      pendingState = null;
      throw err;
    }
    // Includes overlapping refreshes and switching A -> B -> A.
    if (pendingState !== request) return;
    pendingState = null;
    if (data.profile) profile = data.profile;
    if (data.publicMcpUrl) publicMcpUrl = data.publicMcpUrl;
    if (!request.hasLiveThreads && Array.isArray(data.threads)) {
      threads = data.threads;
      syncRunsFromThreads(threads, request.changedRuns);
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
    if (!request.hasLiveThreads && !request.changedRuns.has(currentThreadId) && Object.hasOwn(data, 'activeRun')) {
      setRun(currentThreadId, data.activeRun);
    }
    if (Array.isArray(data.queue)) holdQueue.setThreadQueue(currentThreadId, data.queue);
    interactions = Array.isArray(data.interactions) ? data.interactions : [];
    if (data.doorbell) doorbell = data.doorbell;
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
    containerEl: byId('geminiQueueTray'),
    queueUrl: '/api/gemini/queue',
    apiJson,
    getThreadId: () => currentThreadId,
    isRunning: () => isCurrentRunWorking(),
    onDispatched: (res, { threadId }) => {
      if (res?.message && threadId === currentThreadId) {
        upsertUserMessage(res.message);
      }
      if (res?.run) updateLiveRun(threadId, res.run);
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
      const res = await apiJson('/api/gemini/send', {
        method: 'POST',
        body: JSON.stringify({ thread_id: targetTid, text, attachments: attachmentsPayload }),
      });
      if (currentThreadId === targetTid) {
        if (res.message) upsertUserMessage(res.message, optimisticId);
        else messages = messages.filter((m) => m.id !== optimisticId);
      }
      if (acceptsRun(messages, res.run)) {
        updateLiveRun(targetTid, res.run);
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
    shell?.classList.toggle('gemini-mode', active);
    workspace.classList.toggle('hidden', !active);
    openBtn.classList.toggle('active', active);
    closeOverflowMenu();
    closeGeminiUsagePopover();
    if (active) {
      unreadProactiveCount = 0;
      const curMeta = threads.find((t) => t.id === currentThreadId);
      const curHasAttention = Boolean(curMeta && (Number(curMeta.pendingInteractions || 0) > 0 || Number(curMeta.unreadCount || 0) > 0));
      if (!curHasAttention) {
        const unreadTarget = threads.find((t) => Number(t.pendingInteractions || 0) > 0)
          || threads.find((t) => Number(t.unreadCount || 0) > 0);
        if (unreadTarget && unreadTarget.id !== currentThreadId) {
          switchCurrentThread(unreadTarget.id);
          try { localStorage.setItem(THREAD_STORAGE_KEY, currentThreadId); } catch {}
          renderThreadSelectors();
        }
      }
      renderStatusChrome();
      void loadGeminiUsageCached();
      if (!geminiUsageState.timer) {
        geminiUsageState.timer = setInterval(() => {
          if (!active) {
            clearInterval(geminiUsageState.timer);
            geminiUsageState.timer = null;
            return;
          }
          if (document.visibilityState === 'visible' && !geminiUsageState.refreshing) {
            void loadGeminiUsageCached();
          }
        }, 30_000);
      }
      try { localStorage.setItem('cweb_last_workspace', 'gemini'); } catch {}
      window.dispatchEvent(new CustomEvent('cweb:workspace-switch', { detail: { workspace: 'gemini' } }));
      closeMobileSidebar();
      if (updateHash && location.hash !== '#gemini') history.replaceState(null, '', '#gemini');
      void loadState('force').catch(async (err) => {
        await new Promise((r) => setTimeout(r, 700));
        if (!active) return;
        try { await loadState('force'); } catch (retryErr) { showToast(retryErr?.message || err?.message || tr('加载失败', 'Load failed'), 'error'); }
      });
      if (!isMobileViewport()) setTimeout(() => { if (active && overflowMenu.hidden) inputEl?.focus({ preventScroll: true }); }, 60);
    } else if (updateHash && location.hash === '#gemini') {
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  openBtn.addEventListener('click', () => setMode(true));
  const mobileMenuBtn = byId('geminiMobileMenu');
  const expandSidebarBtn = byId('geminiExpandSidebar');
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
    if (e.detail?.workspace !== 'gemini' && active) setMode(false, false);
  });
  window.addEventListener('cweb:notification-open', (e) => {
    const target = String(e.detail?.thread || '');
    if (!target.startsWith('gemini:')) return;
    switchCurrentThread(target.slice(7) || 'main');
    setMode(true, true);
  });

  for (const id of ['homeButton', 'newThread', 'emptyNewThread', 'newSandboxThread', 'homeCreateCollection', 'openJarvis', 'openDots']) {
    byId(id)?.addEventListener('click', () => {
      if (active) setMode(false, id !== 'openJarvis' && id !== 'openDots');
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
      const res = await apiJson('/api/gemini/threads', { method: 'POST', body: JSON.stringify({ title: tr('新话题', 'New topic') }) });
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
      await apiJson(`/api/gemini/threads/${encodeURIComponent(currentThreadId)}`, {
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
      const res = await apiJson(`/api/gemini/threads/${encodeURIComponent(tid)}`, { method: 'DELETE' });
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
    const run = currentActiveRun();
    if (focusInlineReview(streamEl, run)) return;
    if (isNativeApprovalConfirmedRun(run)) {
      if (!openCompanionReview('gemini', run, tr)) {
        window.open(nativeApprovalHref('gemini', run.approval_target), '_blank', 'noopener,noreferrer');
      }
      return;
    }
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
    const ok = await copyText(rulePrompt({ id: currentChannel(), tag: activeLaneDoorbell()?.tag }));
    showToast(ok
      ? (isAgentThread() ? tr('已复制 Gemini Agent 唤醒规则指令', 'Copied Gemini Agent setup prompt') : tr('已复制 Gemini 唤醒规则指令', 'Copied Gemini setup prompt'))
      : tr('复制失败', 'Copy failed'));
  });
  testDoorbellBtn?.addEventListener('click', async () => {
    testDoorbellBtn.disabled = true;
    try {
      const res = await apiJson('/api/companions/ring-gemini-doorbell', {
        method: 'POST',
        body: JSON.stringify({ thread_id: currentThreadId }),
      });
      if (res.doorbell) doorbell = res.doorbell;
      renderStatusChrome();
      const via = res.ring?.providerLabel || formatDoorbellProviderLabel(res.doorbell);
      showToast(tr(
        `已${via ? `通过 ${via} ` : ''}发送测试唤醒信标（seq #${res.ring?.seq ?? '-'}）`,
        `Sent test beacon${via ? ` via ${via}` : ''} (seq #${res.ring?.seq ?? '-'})`,
      ));
    } catch (err) {
      showToast(err.message || tr('信标测试失败', 'Beacon test failed'), 'error');
    } finally {
      testDoorbellBtn.disabled = false;
    }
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
    if (inputEl) {
      inputEl.placeholder = isAgentThread()
        ? tr('给 Gemini Agent 发送消息…', 'Message Gemini Agent…')
        : tr('给 Gemini 发送消息…', 'Message Gemini…');
    }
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

  // A complete live list supersedes the run fields of any older /state
  // response. Its message history can still be merged when it arrives.
  function applyLiveThreads(list) {
    if (pendingState) pendingState.hasLiveThreads = true;
    threads = list;
    syncRunsFromThreads(threads);
    unreadProactiveCount = 0;
  }

  function applySidebarSnapshot(snap) {
    if (snap.profile) profile = snap.profile;
    if (snap.publicMcpUrl) publicMcpUrl = snap.publicMcpUrl;
    if (snap.doorbell) doorbell = snap.doorbell;
    // Older servers may replay a cached run alongside an explicitly idle topic.
    if (snap.runs && typeof snap.runs === 'object') activeRunsByThread = { ...snap.runs };
    if (Array.isArray(snap.threads)) applyLiveThreads(snap.threads);
    if (snap.queues && typeof snap.queues === 'object') holdQueue.setAllQueues(snap.queues);
    if (Array.isArray(snap.pendingInteractions)) interactions = snap.pendingInteractions;
    renderThreadSelectors();
    renderStatusChrome();
  }

  function receiveSnapshot(snap) {
    if (!snap) return;
    sidebarRevision++;
    applySidebarSnapshot(snap);
    if (active) void loadState('preserve').catch(() => {});
  }

  async function refreshSidebar() {
    // Do not overwrite a newer live event or topic load with a slow status response.
    const revision = ++sidebarRevision;
    const status = await apiJson('/api/gemini/status');
    if (revision === sidebarRevision) applySidebarSnapshot(status);
  }

  // Live SSE event stream from Codex Web /api/events (`geminiEvent`)
  window.addEventListener('cweb:gemini-event', (e) => {
    const ev = e.detail;
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'snapshot') return receiveSnapshot(ev.snapshot);
    if (ev.type === 'doorbell' && ev.doorbell) {
      sidebarRevision++;
      const prevAgentTag = doorbell?.agentMainDoorbellTag || '';
      doorbell = ev.doorbell;
      if (doorbell.configured && !doorbell.lastError) forceShowSetup = false;
      renderStatusChrome();
      if (!overflowMenu.hidden) renderThreadSelectors();
      if ((doorbell?.agentMainDoorbellTag || '') !== prevAgentTag) {
        renderThreadSelectors();
        if (active) renderTimeline({ scroll: 'preserve' });
      }
      return;
    }
    if (ev.type === 'profile' && ev.profile) {
      sidebarRevision++;
      profile = ev.profile;
      renderStatusChrome();
      return;
    }
    if (ev.type === 'threads' && Array.isArray(ev.threads)) {
      sidebarRevision++;
      applyLiveThreads(ev.threads);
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
      updateLiveRun(ev.thread_id, ev.run, ev.turn_id);
      if (ev.thread_id === currentThreadId && active) void loadState('preserve').catch(() => {});
      renderStatusChrome();
      return;
    }
    if (ev.type === 'queue_updated' && ev.threadId) {
      sidebarRevision++;
      holdQueue.setThreadQueue(ev.threadId, ev.queue || []);
      renderStatusChrome();
      return;
    }
    if (ev.type === 'status' && ev.run) {
      const next = ev.activeRun === undefined ? ev.run : ev.activeRun;
      if (next && next === ev.run && ev.run.thread_id === currentThreadId && !acceptsRun(messages, next) && !['done', 'error'].includes(next.state)) return;
      updateLiveRun(ev.run.thread_id, next);
      if (!ev.run.web_ended && ev.run.thread_id === currentThreadId) applyCompanionStatus(messages, ev.run, m => pendingState?.changes.set(m.id, m));
      if (ev.run.thread_id === currentThreadId && active) {
        renderTimeline({ scroll: 'auto' });
      }
      renderStatusChrome();
      return;
    }
    if (ev.type === 'message_withdrawn' && ev.threadId && ev.messageId) {
      updateLiveRun(ev.threadId, ev.run, ev.turnId);
      if (Array.isArray(ev.threads)) threads = ev.threads;
      if (ev.threadId === currentThreadId) {
        pendingState?.changes.set(ev.messageId, null);
        const before = messages.length;
        messages = messages.filter((m) => m.id !== ev.messageId);
        if (messages.length !== before && active) renderTimeline({ scroll: 'preserve' });
      }
      renderThreadSelectors();
      renderStatusChrome();
      return;
    }
    if ((ev.type === 'user_message' || ev.type === 'message_updated') && ev.message) {
      if (ev.run !== undefined) updateLiveRun(ev.message.thread_id, ev.run);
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
      if (ev.run) updateLiveRun(ev.message.thread_id, ev.run);
      else if (ev.final && ev.message.turn_id && !isProactiveEv) {
        const covered = ev.message.covered_turn_ids?.includes(run?.turn_id);
        updateLiveRun(ev.message.thread_id, null, covered ? run.turn_id : ev.message.turn_id);
      }
      if (ev.message.thread_id === currentThreadId) {
        applyCompanionReply(messages, ev, m => pendingState?.changes.set(m.id, m));
        const idx = messages.findIndex((m) => m.id === ev.message.id);
        const message = latestCompanionMessage(messages[idx], ev.message);
        pendingState?.changes.set(message.id, message);
        if (idx >= 0) messages[idx] = message;
        else messages.push(ev.message);
        if (active) renderTimeline({ scroll: 'auto' });
        if (ev.type === 'reply' && ev.final && active && document.visibilityState === 'visible') {
          const curThread = threads.find((t) => t.id === currentThreadId);
          if (curThread) {
            curThread.unreadCount = 0;
            curThread.unreadProactiveCount = 0;
          }
          void apiJson('/api/gemini/read', {
            method: 'POST',
            body: JSON.stringify({ thread_id: currentThreadId }),
          }).catch(() => {});
        }
      }
      if (ev.type === 'reply' && ev.final && isProactiveEv && (!active || ev.message.thread_id !== currentThreadId)) {
        if (!hasServerThreads) unreadProactiveCount += 1;
        const snippet = String(ev.message.content || '').replace(/\s+/g, ' ').trim().slice(0, 56);
        const srcTag = String(ev.message.source || '').trim();
        const labelPrefix = srcTag ? tr(`Gemini 主动提醒(${srcTag})`, `Gemini alert (${srcTag})`) : tr('Gemini 主动提醒', 'Gemini alert');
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
      if (ev.run !== undefined) updateLiveRun(ev.interaction.thread_id, ev.run);
      renderInteractions();
      renderStatusChrome();
      if (ev.interaction.thread_id === currentThreadId && active) renderTimeline({ scroll: 'auto' });
    }
  });

  window.addEventListener('cweb:gemini-connected', (e) => receiveSnapshot(e.detail?.snapshot));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveCurrentDraft();
    } else if (document.visibilityState === 'visible') {
      if (active) void loadState('preserve').catch(() => {});
      else void refreshSidebar().catch(() => {});
    }
  });

  void refreshSidebar().catch(() => {});

  // Support Web Push click navigation (`/?notificationThread=gemini:main` or `gemini:<tid>`)
  const bootNotif = String(window.__cwebBootNotificationThread || new URLSearchParams(location.search).get('notificationThread') || '');
  if (pendingGeminiNotificationTid) {
    switchCurrentThread(pendingGeminiNotificationTid);
    pendingGeminiNotificationTid = '';
    setMode(true, false);
  } else if (
    location.hash === '#gemini'
    || (!location.hash && !bootNotif && localStorage.getItem('cweb_last_workspace') === 'gemini')
  ) {
    setMode(true, false);
  }

  return true;
}

let geminiInitialized = false;
let geminiInitInFlight = null;
async function tryInitGemini() {
  if (geminiInitialized) return true;
  if (geminiInitInFlight) return geminiInitInFlight;
  geminiInitInFlight = initGemini()
    .then((ok) => {
      if (ok) geminiInitialized = true;
      return ok;
    })
    .finally(() => { geminiInitInFlight = null; });
  return geminiInitInFlight;
}
if (shell && openBtn && workspace) {
  tryInitGemini().catch(() => {});
  window.addEventListener('cweb:app-ready', () => { void tryInitGemini().catch(() => {}); });
  window.addEventListener('cweb:gemini-connected', () => { void tryInitGemini().catch(() => {}); });
  window.addEventListener('cweb:notification-open', (e) => {
    const target = String(e.detail?.thread || '');
    if (!target.startsWith('gemini:') || geminiInitialized) return;
    pendingGeminiNotificationTid = target.slice(7) || 'main';
    void tryInitGemini().catch(() => {});
  });
  const loginModal = document.getElementById('loginModal');
  if (loginModal) {
    new MutationObserver(() => {
      if (loginModal.classList.contains('hidden')) tryInitGemini().catch(() => {});
    }).observe(loginModal, { attributes: true, attributeFilter: ['class'] });
  }
}
