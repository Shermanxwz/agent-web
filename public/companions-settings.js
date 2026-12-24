import { acceptDotsSubscriptions, dotsSubscriptions, dotsVersion } from './dots-binding.js';
const byId = (id) => document.getElementById(id);
const t = (zh, en) => (document.documentElement.lang.startsWith('en') ? en : zh);
const bridge = () => window.__cwebAppBridge;

let latestStatus = null;
let disconnectRevision = '';
let disconnectPending = false;

function renderDotsBinding() {
  const subs = dotsSubscriptions;
  const badge = byId('companionDotsBadge');
  if (!subs || !badge) return;
  const count = subs.activeCount;
  badge.textContent = subs.bound
    ? t(`已绑定 · ${count} 个事件订阅`, `Bound · ${count} subscription${count === 1 ? '' : 's'}`)
    : count ? t('缺少消息订阅', 'No message subscription')
      : t('未绑定', 'Unbound');
  badge.className = 'platform-auth-status ' + (subs.bound ? 'is-authed' : 'is-pending');
  byId('companionDotsOpenBtn').textContent = subs.bound ? t('进入对话', 'Open') : t('查看历史', 'History');
  if (disconnectRevision !== subs.revision) disconnectRevision = '';
  const unbind = byId('companionDotsUnbindBtn');
  unbind.textContent = t('取消绑定', 'Unbind');
  unbind.hidden = !count || !subs.revision || Boolean(disconnectRevision);
  unbind.setAttribute('aria-expanded', String(Boolean(disconnectRevision)));
  byId('dotsDisconnectConfirm').hidden = !disconnectRevision;
  byId('dotsDisconnectNote').textContent = t(
    `移除 OWeb 内的 ${count} 个 Dots 事件订阅？重新订阅前，Dots 定时任务无法投递。历史对话、任务和 ChatGPT 授权都会保留。`,
    `Remove ${count} Dots event subscription${count === 1 ? '' : 's'} from OWeb? Scheduled Dots tasks cannot deliver until you subscribe again. Chats, tasks and ChatGPT authorization are preserved.`,
  );
  const cancel = byId('dotsDisconnectCancel'), apply = byId('dotsDisconnectApply');
  cancel.textContent = t('返回', 'Back');
  apply.textContent = disconnectPending ? t('正在解绑…', 'Unbinding…') : t('确认解绑', 'Confirm unbinding');
  apply.disabled = cancel.disabled = disconnectPending;
}

async function disconnectDots() {
  if (!disconnectRevision || disconnectPending || disconnectRevision !== dotsSubscriptions?.revision) return;
  const version = dotsVersion;
  disconnectPending = true;
  renderDotsBinding();
  const feedback = byId('dotsDisconnectFeedback');
  feedback.hidden = true;
  try {
    const result = await bridge().api('/api/companions/dots/unbind', {
      method: 'POST', body: JSON.stringify({ confirm: true, revision: disconnectRevision }),
    });
    if (!result?.ok || result.subscriptions?.activeCount !== 0) throw new Error('Invalid unbind response');
    acceptDotsSubscriptions(result.subscriptions, version);
  } catch (error) {
    feedback.textContent = error.code === 'DOTS_BINDING_CHANGED'
      ? t('订阅已变更，请核对后再解绑。', 'Subscriptions changed. Check again before unbinding.')
      : t('未能确认解绑结果，请刷新通道状态。', 'Unbinding could not be confirmed. Refresh the channel status.');
    feedback.hidden = false;
  } finally {
    disconnectRevision = '';
    disconnectPending = false;
    renderDotsBinding();
    void loadStatus();
  }
}

function setFeedback(text, isError = false) {
  const el = byId('companionsFeedback');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-error', Boolean(isError && text));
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

function fallbackMcpUrl() {
  try { return `${window.location.origin}/companions/mcp`; } catch { return ''; }
}

function resolveMcpUrl(data = latestStatus) {
  return String(data?.publicMcpUrl || '').trim() || fallbackMcpUrl();
}

function buildDotsOnboardingPrompt(mcpUrl, cloudBrowserUrl = '') {
  const browserNote = cloudBrowserUrl ? `（接管云端浏览器时 url 带 ${cloudBrowserUrl}）` : '';
  return [
    '请订阅我刚刚连接的 Codex Web Companions 统一 MCP 服务器的以下两个事件（arguments 留空即可监听全部话题）：',
    '1) message.created',
    '2) interaction.responded',
    '',
    '订阅成功后，请把 Codex Web（companion: "dots", thread_id: "main"）作为我的主工作台通道，并记住长期协作规则：',
    '一、收到来自 Codex Web 的事件时（极速优先）：',
    '- 简单闲聊/直接回答且无附件（has_attachments: false）：跳过 companion_update_status 和 companion_read_thread，直接一步调用 companion_post_reply（同一个 thread_id 和 turn_id，final: true），保持最低回复延迟；',
    '- 复杂多步任务（>8 秒）或存在附件/缺历史上下文时：先调用 companion_update_status 汇报关键阶段，按需调用 companion_read_thread / companion_read_attachment，最后用 companion_post_reply（final: true）返回清晰 Markdown 结果（可附 2-3 个 followups 快捷追问）；',
    '',
    '二、主动推送与巡检提醒统一镜像到 Codex Web：',
    '- 凡是你平时主动巡检、监控邮件或日程发现的重要告警或状态更新，必须同步调用 companion_post_reply（companion: "dots", thread_id: "main", proactive: true, final: true，附带简短 source 如 "Gmail"/"Project"/"PingPong"，不要复用旧 turn_id）；',
    '- 若需我确认或拍板，同时调用 companion_request_interaction（companion: "dots", thread_id: "main"）。',
    '',
    `（统一 MCP 地址：${mcpUrl}）`,
  ].join('\n');
}

function buildMuseOnboardingPrompt(mcpUrl, cloudBrowserUrl = '') {
  const browserNote = cloudBrowserUrl ? `（云端浏览器接管 url 带 ${cloudBrowserUrl}）` : '';
  return [
    '我已经把 Codex Web 的两个旧 MCP 合并升级为唯一一个官方统一 MCP（Codex Web Companions，地址：' + mcpUrl + '），旧工具名 muse_* 已精简升级为 companion_*。请一次性帮我完成以下两件事并确认：',
    '',
    '1）把本地 connector 客户端白名单和 Doorbell Hook 流程切换到极速快路径（工具名 companion_*）：',
    '- 门铃唤醒后先调一次 companion_check_pending（一次返回待办消息、内联附件和最近 6 条上下文 recent_context，且服务端已自动更新接单状态为处理中）；',
    '- 极速快路径（普通对话/单步直接回答）：紧接着下一步直接调用 companion_post_reply（带同一个 thread_id 和 turn_id，final: true）完结，严禁额外多跑 companion_read_thread 或 companion_update_status；',
    '- 耗时多步任务（>10 秒）才按需调 companion_update_status 报关键节点，附件过大再调 companion_read_attachment；',
    '- 主动推送：companion_post_reply（companion: "muse", thread_id: "main", proactive: true, final: true, source）；',
    `- 人工接管/确认：companion_request_interaction${browserNote}；`,
    '- 额度上报：companion_report_usage（替换旧 muse_report_usage）。',
    '（注：Doorbell 门铃地址保持完全兼容，建议长轮询参数 wait=50 且唤醒返回后立即重连、零额外 sleep。）',
    '',
    '2）更新定时任务 muse-usage-report（每 6 小时执行 `subscription-status status` → 改用 `companion_report_usage` 上报，仅当周剩余 < 10% 时提醒我），并立刻实跑一次 `subscription-status status` + `companion_report_usage` 验证上报成功。',
  ].join('\n');
}

function extractEmailAddress(raw) {
  const s = String(raw || '').trim();
  const match = s.match(/<([^>]+)>/);
  return (match ? match[1] : s).trim();
}

function buildGeminiOnboardingPrompt(mcpUrl, doorbellFrom = '') {
  const primary = extractEmailAddress(doorbellFrom);
  const senders = Array.from(new Set([primary].filter(Boolean)));
  const fromClause = senders.length > 1
    ? `(${senders.map((addr) => `from:${addr}`).join(' OR ')})`
    : `from:${senders[0] || 'doorbell@example.com'}`;
  return [
    '请使用 @Cweb Chatgpt ChatGPT Custom MCP Hub 为我核对或创建一条邮件触发定时规则（schedules:create_email_based），将 Codex Web 的 Gemini 工作区与我的 Gemini 网页版订阅额度打通：',
    `1) 过滤条件：in:all ${fromClause} subject:"[CWEB-GEMINI-DOORBELL]"`,
    '2) 触发执行：调用 companion_check_pending(companion: "gemini") 拉取待办消息与附件 → 自主完成任务 → 调用 companion_post_reply(companion: "gemini", final: true) 回传 Markdown 回复 → 若返回 hot_standby.should_standby 为 true，按指引循环调用 companion_check_pending 保持热态连接，直至 should_standby 为 false 后退出（不要调用 Gmail 删信/移入回收站，由 Gmail 过滤器自动归档）。',
    `（统一 MCP 地址：${mcpUrl}）`,
  ].join('\n');
}

function formatJoinNames(names, isEn) {
  if (!names.length) return '';
  if (names.length === 1) return names[0];
  if (isEn) return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${names.slice(0, -1).join('、')}与${names.at(-1)}`;
}

function syncCompanionsSubtitle(data = latestStatus) {
  const subtitle = byId('companionsSubtitle');
  if (!subtitle) return;
  const active = [
    data?.dots?.enabled && 'OpenAI Dots',
    data?.muse?.enabled && 'Meta Muse',
    data?.gemini?.enabled && 'Google Gemini',
  ].filter(Boolean);
  const isEn = document.documentElement.lang.startsWith('en');
  if (!active.length) {
    subtitle.textContent = t('内置统一 OAuth 2.0 MCP 网关，自动分流已启用的云端伴侣通道。', 'Built-in unified OAuth 2.0 MCP gateway routing enabled cloud companion channels.');
    return;
  }
  const names = formatJoinNames(active, isEn);
  subtitle.textContent = t(
    `内置统一 OAuth 2.0 MCP 网关，${names} 共用同一个官方 MCP 地址并自动无感分流。`,
    `Built-in unified OAuth 2.0 MCP gateway shared by ${names} with automatic routing.`,
  );
}

function renderStatus(data) {
  const section = byId('companionsChannelsSection');
  const navBtn = byId('settingsNavCompanions');
  const navDot = byId('settingsNavCompanionsDot');
  if (!section) return;
  if (!data || !data.enabled) {
    section.hidden = true;
    if (navBtn) navBtn.hidden = true;
    window.dispatchEvent(new CustomEvent('cweb:settings-nav-sync'));
    return;
  }
  section.hidden = false;
  if (navBtn) navBtn.hidden = false;
  window.dispatchEvent(new CustomEvent('cweb:settings-nav-sync'));
  syncCompanionsSubtitle(data);

  const mcpUrl = resolveMcpUrl(data);
  const urlEl = byId('companionsMcpUrlText');
  if (urlEl) urlEl.textContent = mcpUrl || '—';

  let museOnline = false;
  let geminiOnline = false;

  const dotsCard = byId('companionCardDots');
  if (dotsCard) dotsCard.hidden = !data.dots?.enabled;
  if (data.dots?.enabled) renderDotsBinding();

  const museCard = byId('companionCardMuse');
  const museBadge = byId('companionMuseBadge');
  if (museCard) museCard.hidden = !data.muse?.enabled;
  if (museBadge && data.muse?.enabled) {
    museOnline = Boolean(data.muse.online);
    const rem = typeof data.muse.usage?.weekly_remaining_percent === 'number'
      ? Math.round(data.muse.usage.weekly_remaining_percent)
      : null;
    const quotaText = rem !== null ? t(` · 周余 ${rem}%`, ` · ${rem}% wk left`) : '';
    if (museOnline) {
      museBadge.textContent = t(`门铃 Hook 在线${quotaText}`, `Doorbell Hook online${quotaText}`);
      museBadge.className = 'platform-auth-status is-authed';
    } else {
      museBadge.textContent = t(`网关就绪 · 等待 Muse Hook 上线${quotaText}`, `Ready · Waiting for Muse Hook${quotaText}`);
      museBadge.className = 'platform-auth-status is-pending';
    }
  }

  const geminiCard = byId('companionCardGemini');
  const geminiBadge = byId('companionGeminiBadge');
  if (geminiCard) geminiCard.hidden = !data.gemini?.enabled;
  if (geminiBadge && data.gemini?.enabled) {
    geminiOnline = Boolean(data.gemini.online);
    const pulls = Number(data.gemini.doorbell?.pullCount || 0);
    const pullSuffix = pulls > 0 ? t(` · 已拉取 ${pulls} 次`, ` · ${pulls} pull(s)`) : '';
    if (geminiOnline) {
      geminiBadge.textContent = t(`无痕信标就绪${pullSuffix}`, `Zero-inbox beacon ready${pullSuffix}`);
      geminiBadge.className = 'platform-auth-status is-authed';
    } else {
      geminiBadge.textContent = data.gemini.doorbell?.configured
        ? t('唤醒通道未就绪，请检查信标状态', 'Wake channel unavailable. Check beacon status.')
        : t('待配置 SMTP/Resend 信标', 'Configure SMTP/Resend beacon');
      geminiBadge.className = 'platform-auth-status is-pending';
    }
  }

  if (navDot) {
    const enabledStates = [
      data.dots?.enabled && dotsSubscriptions?.bound ? true : null,
      data.muse?.enabled ? museOnline : null,
      data.gemini?.enabled ? geminiOnline : null,
    ].filter((v) => v !== null);
    const allOnline = enabledStates.length > 0 && enabledStates.every(Boolean);
    const anyOnline = enabledStates.some(Boolean);
    navDot.className = `st-nav-dot${allOnline ? ' is-ok' : (anyOnline ? ' is-warn' : '')}`;
  }
}

async function loadStatus() {
  const api = bridge()?.api;
  if (!api) return;
  try {
    const version = dotsVersion;
    const data = await api('/api/companions/status');
    acceptDotsSubscriptions(data?.dots?.subscriptions, version);
    latestStatus = data;
    renderStatus(data);
  } catch (err) {
    setFeedback(err?.message || t('读取通道状态失败', 'Failed to load companion status'), true);
  }
}

function wireEvents() {
  window.addEventListener('cweb:dots-binding', () => {
    if (latestStatus) renderStatus(latestStatus);
  });
  byId('companionDotsUnbindBtn')?.addEventListener('click', () => {
    disconnectRevision = dotsSubscriptions?.revision || '';
    byId('dotsDisconnectFeedback').hidden = true;
    renderDotsBinding();
    byId('dotsDisconnectCancel').focus({ preventScroll: true });
    byId('dotsDisconnectConfirm').scrollIntoView({ block: 'nearest' });
  });
  byId('dotsDisconnectCancel')?.addEventListener('click', () => {
    disconnectRevision = '';
    renderDotsBinding();
    byId('companionDotsUnbindBtn').focus({ preventScroll: true });
  });
  byId('dotsDisconnectApply')?.addEventListener('click', () => void disconnectDots());
  byId('refreshCompanionsBtn')?.addEventListener('click', () => {
    setFeedback('');
    void loadStatus();
  });
  byId('refreshPlatformAuth')?.addEventListener('click', () => void loadStatus());

  byId('copyCompanionsMcpUrlBtn')?.addEventListener('click', async () => {
    const url = resolveMcpUrl();
    const ok = await copyText(url);
    setFeedback(ok ? t(`已复制统一 MCP 地址：${url}`, `Copied unified MCP URL: ${url}`) : t('复制失败，请手动选中复制', 'Copy failed'), !ok);
  });

  byId('companionDotsPromptBtn')?.addEventListener('click', async () => {
    const url = resolveMcpUrl();
    const ok = await copyText(buildDotsOnboardingPrompt(url, latestStatus?.cloudBrowserUrl || ''));
    setFeedback(ok ? t('已复制 OpenAI Dots 统一引导词，请粘贴发给 Dots', 'Copied OpenAI Dots onboarding prompt') : t('复制失败', 'Copy failed'), !ok);
  });

  byId('companionMusePromptBtn')?.addEventListener('click', async () => {
    const url = resolveMcpUrl();
    const ok = await copyText(buildMuseOnboardingPrompt(url, latestStatus?.cloudBrowserUrl || ''));
    setFeedback(ok ? t('已复制 Meta Muse 统一升级引导词，请粘贴发给 Muse', 'Copied Meta Muse upgrade prompt') : t('复制失败', 'Copy failed'), !ok);
  });

  byId('companionMuseRingBtn')?.addEventListener('click', async () => {
    const api = bridge()?.api;
    if (!api) return;
    try {
      const res = await api('/api/companions/ring-doorbell', { method: 'POST', body: '{}' });
      const woken = Number(res?.ring?.woken || 0);
      setFeedback(
        woken > 0
          ? t(`已响铃（seq #${res.ring.seq}），立即唤醒 ${woken} 个在线 Muse Hook 连接`, `Doorbell rang (seq #${res.ring.seq}), woke ${woken} active Hook waiter(s)`)
          : t(`已响铃（seq #${res?.ring?.seq ?? '-'}），当前暂无在线 Hook 等待连接`, `Doorbell rang (seq #${res?.ring?.seq ?? '-'}), no active Hook waiter`),
      );
      void loadStatus();
    } catch (err) {
      setFeedback(err?.message || t('响铃测试失败', 'Doorbell ping failed'), true);
    }
  });

  byId('companionDotsOpenBtn')?.addEventListener('click', () => {
    byId('closeAppSettings')?.click();
    byId('openDots')?.click();
  });

  byId('companionMuseOpenBtn')?.addEventListener('click', () => {
    byId('closeAppSettings')?.click();
    byId('openJarvis')?.click();
  });

  byId('companionGeminiPromptBtn')?.addEventListener('click', async () => {
    const url = resolveMcpUrl();
    const ok = await copyText(buildGeminiOnboardingPrompt(url, latestStatus?.gemini?.doorbell?.from || ''));
    setFeedback(ok ? t('已复制 Gemini 共享通道规则', 'Copied Google Gemini setup prompt') : t('复制失败', 'Copy failed'), !ok);
  });

  byId('companionGeminiRingBtn')?.addEventListener('click', async () => {
    const api = bridge()?.api;
    if (!api) return;
    try {
      const res = await api('/api/companions/ring-gemini-doorbell', { method: 'POST', body: JSON.stringify({ channel_id: 'scheduled' }) });
      setFeedback(t(`已投递无痕唤醒信标（seq #${res?.ring?.seq ?? '-'}）`, `Delivered zero-inbox beacon (seq #${res?.ring?.seq ?? '-'})`));
      void loadStatus();
    } catch (err) {
      setFeedback(err?.message || t('唤醒信标测试失败', 'Beacon test failed'), true);
    }
  });

  byId('companionGeminiOpenBtn')?.addEventListener('click', () => {
    byId('closeAppSettings')?.click();
    byId('openGemini')?.click();
  });

  const modal = byId('appSettingsModal');
  if (modal) {
    const obs = new MutationObserver(() => {
      if (!modal.classList.contains('hidden')) void loadStatus();
      else if (!disconnectPending) {
        disconnectRevision = '';
        byId('dotsDisconnectFeedback').hidden = true;
        renderDotsBinding();
      }
    });
    obs.observe(modal, { attributes: true, attributeFilter: ['class'] });
  }
  new MutationObserver(() => {
    if (latestStatus) renderStatus(latestStatus);
    else syncCompanionsSubtitle();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
}

wireEvents();
setTimeout(() => void loadStatus(), 600);
