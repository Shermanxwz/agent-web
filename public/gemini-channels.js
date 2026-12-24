import { bindCompanionReview } from './companion-review.js';

export function laneTone(lane) {
  if (!lane || lane.configured === false) return 'pending';
  if (lane.warmOnline) return 'hot';
  if (lane.connected === false) return 'pending';
  if (lane.lastError) return 'error';
  const left = lane.cooldownEndsAt ? (Date.parse(lane.cooldownEndsAt) - Date.now()) / 1000 : lane.cooldownRemainingSec;
  if (left > 0) return 'cooling';
  return 'ready';
}

export function laneLabel(lane, tr) {
  if (!lane) return tr('状态未知', 'Unknown');
  if (lane.configured === false) return tr('未配置', 'Not configured');
  if (lane.warmOnline) return tr('热态在线', 'Hot');
  if (lane.connected === false) return tr('待接入', 'Not linked');
  if (lane.lastError) return tr('投递异常', 'Delivery error');
  const left = lane.cooldownEndsAt ? (Date.parse(lane.cooldownEndsAt) - Date.now()) / 1000 : lane.cooldownRemainingSec;
  if (left > 0) return tr('冷却 ', 'Cooling ') + Math.ceil(left / 60) + 'm';
  return tr('就绪', 'Ready');
}

export function independentPrompt(mcpUrl, filter, channelId, register = false) {
  const args = { companion: 'gemini', channel_id: channelId };
  const poll = 'companion_check_pending(' + JSON.stringify(args) + ')';
  return [
    '在当前独立的 Gemini 对话中创建一条 Gmail 邮件触发的定时规则。只处理本规则的会话。',
    '邮件过滤条件为 ' + filter,
    '使用 Cweb Chatgpt 的 Companions MCP（' + mcpUrl + '）。',
    register
      ? '首次先调用 companion_check_pending(' + JSON.stringify({ ...args, channel_name: '新独立会话', wait_seconds: 0 }) + ') 登记，channel_name 可替换成会话标题。'
      : '设置好规则后先调用 ' + poll + ' 完成接入。',
    '每次触发都调用 ' + poll + '。保留 channel_id，禁止无参数拉取或改用其他通道。',
    '按返回的 thread_id 和 turn_id 处理消息、附件及交互回执。可能需要工具授权时先发 companion_update_status 并设置 approval_hint 为 true。需要本人处理的步骤使用 companion_request_interaction。',
    '通过 companion_post_reply 回传结果，携带 companion="gemini"、原 thread_id、turn_id 和 final=true。只要 hot_standby.should_standby 为 true，就用相同 channel_id、返回的 next_after_seq 和 recommended_wait_seconds 作为 after_seq 和 wait_seconds 继续拉取。无需删除邮件。',
  ].join('\n');
}

export function openChannelManager({
  api, tr, copy, prompt, current, onChanged, create = false, cloudBrowserUrl = '', avatars = {},
}) {
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const safeBrowserUrl = /^https?:\/\//i.test(String(cloudBrowserUrl || '').trim())
    ? String(cloudBrowserUrl).trim()
    : '';
  const dialog = el('dialog', '', 'gemini-channels');
  const heading = tr('Gemini 定时会话', 'Gemini Scheduled Chats');
  dialog.setAttribute('aria-label', heading);

  const head = el('header', '', 'gm-head');
  const headCopy = el('div', '', 'gm-head-copy');
  headCopy.append(
    el('h2', heading, 'gm-title'),
    el('p', tr('每个独立会话绑定 1 条专属定时规则，真隔离、不串话、可并行提问', 'Each independent chat binds its own scheduled rule for isolated parallel runs'), 'gm-subtitle'),
  );
  const close = el('button', '×', 'gm-close');
  close.type = 'button';
  close.setAttribute('aria-label', tr('关闭', 'Close'));
  close.addEventListener('click', () => dialog.close());
  head.append(headCopy, close);

  const tabBar = el('div', '', 'gm-tabs');
  tabBar.setAttribute('role', 'tablist');
  const body = el('div', '', 'gm-body');
  const notice = el('div', '', 'gm-notice');
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');

  let pending = false;
  let activeTab = 'chats';
  let highlightId = '';
  let lastData = null;

  const errors = {
    STATE_WRITE_FAILED: tr('保存失败，请检查网关存储。', 'Could not save. Check gateway storage.'),
    CHANNEL_BUSY: tr('当前会话或队列仍在处理中，请稍后再切换。', 'Wait for this conversation and its queue to finish.'),
    TAB_CHANGED: tr('标签页已变化，请重新读取标签页列表。', 'The tab changed. Reload open tabs and try again.'),
    BROWSER_UNAVAILABLE: tr('云端浏览器正在休眠或不可用，打开后再绑定标签页。', 'Open Cloud Browser before linking a tab.'),
    DUPLICATE_CONVERSATION: tr('这个 Gemini 网页对话已绑定到其它通道。', 'This Gemini page is already linked to another channel.'),
    SCHEDULE_NOT_FOUND: tr('没有找到信标唯一匹配的已启用规则。请核对邮件筛选条件，或打开对应的对话页手动绑定。', 'No unique active rule matches this beacon. Check the mail filter or link an open tab.'),
    CONVERSATION_ALREADY_BOUND: tr('此通道已绑定，请重新打开面板查看。', 'This channel has been linked. Reopen the panel to refresh.'),
    INVALID_THREAD: tr('当前话题无法执行此通道操作。', 'This topic cannot change channel right now.'),
    STATE_WRITE_FAILED: tr('保存失败，仍使用原绑定。', 'Save failed. The previous binding is still in use.'),
  };

  function showNotice(text, tone = 'info') {
    notice.textContent = text || '';
    notice.dataset.tone = text ? tone : '';
  }

  async function run(fn) {
    if (pending) return;
    pending = true;
    body.inert = true;
    try { await fn(); }
    catch (e) { showNotice(errors[e.message] || e.message, 'error'); }
    finally { pending = false; body.inert = false; }
  }

  const button = (label, fn, variant = 'secondary') => {
    const btn = el('button', label, 'gm-btn gm-btn-' + variant);
    btn.type = 'button';
    btn.addEventListener('click', () => run(fn));
    return btn;
  };

  const statusPill = (state) => {
    const tone = laneTone(state);
    const pill = el('span', '', 'gm-status');
    pill.dataset.tone = tone;
    pill.append(el('span', '', 'gm-status-dot'), el('span', laneLabel(state, tr)));
    return pill;
  };

  const select = (label, options, value) => {
    const node = el('select', '', 'gm-select');
    node.setAttribute('aria-label', label);
    for (const [id, title] of options) node.add(new Option(title, id));
    node.value = value;
    return node;
  };

  const endpoint = '/api/gemini/channels';

  async function copyRule(route, customMessage = '') {
    const ok = await copy(prompt(route));
    showNotice(
      ok
        ? (customMessage || tr('已复制专属规则：打开新的 Gemini 对话粘贴并发送，首次拉取后即自动接通。', 'Rule copied. Paste into a new Gemini chat; its first poll links automatically.'))
        : tr('复制失败，请检查剪贴板权限。', 'Copy failed.'),
      ok ? 'ok' : 'error',
    );
    return ok;
  }

  async function save(payload, { autoCopyNew = false, nextTab = '', successMsg = '' } = {}) {
    const result = await api(endpoint, { method: 'POST', body: JSON.stringify(payload) });
    const nextThread = ['bind', 'match'].includes(payload.action) ? current
      : result.reservedThreadId === current ? 'main' : result.threadId;
    if (nextThread) current = nextThread;
    if (nextTab) activeTab = nextTab;
    highlightId = result.channelId || '';
    await onChanged(nextThread);
    const data = await refresh();
    if (autoCopyNew && result.channelId) {
      const created = data.routes.find(r => r.id === result.channelId);
      if (created) {
        const ok = await copy(prompt(created));
        showNotice(
          ok
            ? (successMsg || tr('已创建「' + (created.title || created.id) + '」并自动复制专属规则！打开新的 Gemini 对话粘贴发送即可接通。', 'Created "' + (created.title || created.id) + '" and copied its rule. Paste in a new Gemini chat to link.'))
            : tr('已创建通道，请点击卡片中的「复制规则」。', 'Created. Click "Copy rule" on the card.'),
          ok ? 'ok' : 'info',
        );
        return;
      }
    }
    if (successMsg) showNotice(successMsg, 'ok');
  }

  function renderOnboardingSteps(route) {
    const box = el('div', '', 'gm-steps');
    const step1 = el('div', '', 'gm-step is-done');
    step1.append(
      el('span', '✓', 'gm-step-num'),
      el('span', tr('已生成独立信标 ' + route.tag + '，绝不与其它会话串话', 'Unique beacon ' + route.tag + ' created (isolated from other chats)')),
    );
    const step2 = el('div', '', 'gm-step is-active');
    step2.append(
      el('span', '2', 'gm-step-num'),
      el('span', tr('新建一个空白 Gemini 网页对话，粘贴下方规则并发送；首次拉取后自动亮绿灯接入', 'Open a new Gemini chat, paste the rule and send; first poll turns it green automatically')),
    );
    const tip = el('div', tr('邮箱过滤提示：Gmail 过滤器若已按发件人或 subject:CWEB- 自动归档，所有新会话均免重复配置。', 'Gmail tip: one filter matching the doorbell sender or subject:CWEB- auto-archives every new chat.'), 'gm-step-tip');
    box.append(step1, step2, tip);
    return box;
  }

  function renderRouteControls(route, state, { allowDowngrade = false } = {}) {
    const wrap = el('div', '', 'gm-route-controls');
    const meta = el('div', '', 'gm-meta-row');
    meta.append(el('code', route.tag, 'gm-tag'));
    const reviewPill = el('span',
      route.target ? tr('✓ 已绑定', '✓ Linked') + ' · ' + route.target.slice(-6) : tr('未绑定原网页', 'Page not linked'),
      'gm-review-pill' + (route.target ? ' is-linked' : ''),
    );
    if (!route.target) {
      reviewPill.title = tr(
        '绑定后「查看原网页」直达本会话，关页也可自动重连并精准归属审核日志',
        'Link a tab so "View website" jumps straight to this chat and closed tabs auto-reconnect.',
      );
    }
    meta.append(reviewPill);
    wrap.append(meta);
    if (route.target) {
      const link = el('a', tr('查看原网页', 'View website'), 'gm-btn gm-btn-subtle gm-view-page');
      bindCompanionReview(link, 'gemini', { approval_target: route.target }, tr);
      wrap.append(link);
    }

    if (state?.connected === false) {
      wrap.append(renderOnboardingSteps(route));
    }

    const tabsBox = el('div', '', 'gm-tab-picker');
    tabsBox.hidden = true;

    const actions = el('div', '', 'gm-actions');
    actions.append(
      button(
        state?.connected === false ? tr('复制专属规则', 'Copy rule') : tr('复制规则', 'Copy rule'),
        () => copyRule(route),
        state?.connected === false ? 'primary' : 'subtle',
      ),
    );
    if (state?.connected === false && safeBrowserUrl) {
      const openLink = el('a', tr('打开云端浏览器 ↗', 'Cloud Browser ↗'), 'gm-btn gm-btn-subtle');
      openLink.href = safeBrowserUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      actions.append(openLink);
    }
    actions.append(
      button(tr('测试信标', 'Test beacon'), async () => {
        await api('/api/companions/ring-gemini-doorbell', { method: 'POST', body: JSON.stringify({ channel_id: route.id }) });
        showNotice(tr('测试信标已发出（' + route.tag + '），等待 Gemini 规则回连。', 'Test beacon sent (' + route.tag + '). Waiting for Gemini rule.'), 'ok');
      }, 'subtle'),
      button(route.target ? tr('更换审核页', 'Relink tab') : tr('绑定审核页', 'Link tab'), async () => {
        if (!tabsBox.hidden) { tabsBox.hidden = true; tabsBox.replaceChildren(); return; }
        const { tabs, routes } = await api(endpoint + '?tabs');
        const latest = routes.find(r => r.id === route.id && !r.paused);
        if (!latest || latest.target !== route.target) {
          await refresh();
          showNotice(tr('绑定已变化，已刷新通道列表。', 'Page links changed. The channel list has been refreshed.'));
          return;
        }
        showNotice('');
        const occupied = new Set(routes.map(r => r.target).filter(Boolean));
        const available = tabs.filter(t => !t.claimed && !occupied.has(t.target));
        const currentPage = tabs.find(t => t.target === route.target);
        const label = route.target
          ? tr(currentPage ? '当前' : '当前 · 未打开', currentPage ? 'Current' : 'Current · Closed')
            + ' · ' + route.target.slice(-6) + ' · ' + (currentPage?.title || latest.tabTitle || 'Gemini')
          : tr('请选择未绑定的对话页', 'Select an unlinked chat');
        const choices = select(
          tr('选择 Gemini 对话页', 'Select Gemini chat tab'),
          [[route.target, label], ...available.map(t => [t.target, t.target.slice(-6) + ' · ' + t.title])],
          route.target,
        );
        choices.disabled = !available.length;
        const bindBtn = button(tr('确认绑定', 'Bind'), async () => {
          if (!choices.value || choices.value === route.target) return;
          await save(
            { action: 'bind', channel_id: route.id, target: choices.value, previousTarget: route.target },
            { successMsg: tr('已绑定审核页，关页断线将自动重连该对话。', 'Review page linked for auto-approval and reconnect.') },
          );
        }, 'primary');
        bindBtn.disabled = true;
        choices.addEventListener('change', () => { bindBtn.disabled = !choices.value || choices.value === route.target; });
        const cancelBtn = el('button', tr('取消', 'Cancel'), 'gm-btn gm-btn-ghost');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => { tabsBox.hidden = true; tabsBox.replaceChildren(); });
        tabsBox.replaceChildren();
        if (route.target || available.length) tabsBox.append(choices);
        if (available.length) tabsBox.append(bindBtn);
        else tabsBox.append(el('small', tr('没有可选的新页面。请先在云端浏览器打开其他 Gemini 对话。', 'No other pages available. Open a different Gemini chat in Cloud Browser.'), 'gm-card-sub'));
        tabsBox.append(cancelBtn);
        tabsBox.hidden = false;
      }, 'subtle'),
    );
    if (!route.target) {
      actions.append(button(tr('按信标匹配', 'Match by beacon'), async () => {
        showNotice(tr('正在核对 Gemini 定时规则…', 'Checking Gemini scheduled rules…'));
        await save({ action: 'match', channel_id: route.id }, {
          successMsg: tr('已按定时规则的邮件信标绑定原网页。', 'Page linked using the scheduled rule’s mail filter.'),
        });
      }, 'secondary'));
    }

    if (allowDowngrade && route.threadId && route.id.startsWith('ch_')) {
      const downgradeBtn = button(tr('切回共享通道', 'Move to shared'), async () => {
        await save(
          { action: 'downgrade', thread_id: route.threadId },
          { successMsg: tr('已将「' + (route.title || route.threadId) + '」切回共享定时通道，聊天记录已保留。', 'Moved back to shared rule. History preserved.') },
        );
      }, 'ghost');
      downgradeBtn.classList.add('gm-btn-end');
      actions.append(downgradeBtn);
    }

    wrap.append(actions, tabsBox);
    return wrap;
  }

  function renderTabs(data) {
    const personalCount = data.routes.filter(r => !r.paused).length;
    const items = [
      { id: 'chats', label: tr('定时会话', 'Scheduled Chats'), count: personalCount },
    ];
    if (!items.some(i => i.id === activeTab)) activeTab = 'chats';
    tabBar.replaceChildren(...items.map(item => {
      const btn = el('button', '', 'gm-tab' + (activeTab === item.id ? ' is-active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(activeTab === item.id));
      btn.dataset.tab = item.id;
      btn.append(el('span', item.label), el('span', String(item.count), 'gm-tab-count'));
      btn.addEventListener('click', () => {
        if (activeTab === item.id) return;
        activeTab = item.id;
        showNotice('');
        render(lastData);
      });
      return btn;
    }));
  }

  function renderChatsTab(data) {
    const pane = el('div', '', 'gm-pane');
    const topic = data.threads.find(t => t.id === current);
    const channelOf = t => t?.channelId || data.routes.find(r => r.threadId === t?.id && !r.paused)?.id || 'scheduled';
    const sharedTopics = data.threads.filter(t => channelOf(t) === 'scheduled');

    // 1. Hero Quick-Create Card
    const createCard = el('section', '', 'gm-create-card');
    const createHead = el('div', '', 'gm-create-head');
    createHead.append(
      el('strong', tr('新建独立定时会话', 'New Independent Chat')),
      el('span', tr('1 对 1 隔离 · 可并行', '1:1 Isolated · Parallel'), 'gm-pill-accent'),
    );
    const createForm = el('div', '', 'gm-create-form');
    const nameInput = el('input', '', 'gm-input');
    nameInput.maxLength = 80;
    nameInput.placeholder = tr('如：Project 监控、深度调研', 'e.g. Project Ops, Research');
    nameInput.setAttribute('aria-label', tr('独立会话名称', 'Conversation name'));
    const createBtn = button(tr('创建并复制规则', 'Create & Copy Rule'), () =>
      save(
        { action: 'create', title: nameInput.value.trim() || tr('新独立会话', 'Independent chat') },
        { autoCopyNew: true },
      ), 'primary');
    nameInput.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) createBtn.click(); });
    createForm.append(nameInput, createBtn);
    createCard.append(createHead, createForm);
    pane.append(createCard);

    // 2. Contextual Upgrade Banner when currently viewing a shared topic
    if (topic?.channelId === 'scheduled' && topic.id !== 'main') {
      const up = el('section', '', 'gm-upgrade-banner');
      const upCopy = el('div', '', 'gm-upgrade-copy');
      upCopy.append(
        el('strong', tr('将「' + topic.title + '」升级为独立会话', 'Upgrade "' + topic.title + '" to Independent Chat')),
        el('small', tr('保留全部历史并分配专属信标；升级后需到新 Gemini 对话粘贴规则生效，随时可切回共享', 'Keeps history with its own beacon. Paste the new rule in a fresh Gemini chat to activate; reversible anytime.')),
      );
      const upBtn = button(tr('升级并复制规则', 'Upgrade & Copy'), () =>
        save(
          { action: 'upgrade', thread_id: current },
          { autoCopyNew: true },
        ), 'secondary');
      up.append(upCopy, upBtn);
      pane.append(up);
    }

    // 3. All Personal & Shared Channels (visual card list, no hidden select!)
    const listHead = el('div', '', 'gm-section-head');
    listHead.append(
      el('span', tr('已有定时通道', 'Active Scheduled Channels')),
      el('small', tr('每条独立会话均使用唯一信标，互不串话', 'Each independent chat uses its own unique beacon')),
    );
    pane.append(listHead);

    const list = el('div', '', 'gm-card-list');
    const personalRoutes = data.routes.filter(r => !r.paused);
    const rank = r => {
      if (highlightId && r.id === highlightId) return 0;
      if (r.id === channelOf(topic)) return 1;
      if (r.id === 'agent') return 2;
      if (r.id !== 'scheduled') return 3;
      return 4;
    };
    personalRoutes.sort((a, b) => rank(a) - rank(b));

    for (const r of personalRoutes) {
      const state = data.doorbell.lanes?.[r.id] || (!data.doorbell.lanes && r.id === 'scheduled' ? data.doorbell : null);
      const isShared = r.id === 'scheduled';
      const isCurrent = channelOf(topic) === r.id;
      const card = el('article', '', 'gm-card'
        + (isCurrent ? ' is-current' : '')
        + (state?.connected === false ? ' is-pending' : '')
        + (highlightId === r.id ? ' is-highlight' : ''));
      card.dataset.channelId = r.id;

      const cardHead = el('div', '', 'gm-card-head');
      const idBlock = el('div', '', 'gm-card-identity');
      const avatarSrc = r.id === 'agent' ? (avatars.agent || avatars.gemini) : avatars.gemini;
      if (avatarSrc) {
        const img = el('img', '', 'gm-card-avatar');
        img.src = avatarSrc;
        img.alt = '';
        idBlock.append(img);
      }
      const titleWrap = el('div', '', 'gm-card-title-wrap');
      const titleLine = el('div', '', 'gm-card-title-line');
      const titleText = isShared ? tr('共享定时通道', 'Shared Scheduled Rule')
        : r.id === 'agent' && (!r.title || ['Gemini','主对话'].includes(r.title)) ? 'Gemini Agent' : (r.title || r.id);
      titleLine.append(
        el('strong', titleText, 'gm-card-title'),
        el('span', isShared ? tr('多话题共享', 'Shared') : tr('独立并行', 'Independent'), 'gm-kind-chip' + (isShared ? '' : ' is-solo')),
      );
      let subText = '';
      if (r.tabTitle) {
        subText = tr('网页对话：', 'Web chat: ') + r.tabTitle;
      } else if (isShared) {
        const names = sharedTopics.slice(0, 3).map(t => t.title || t.id).join('、');
        subText = sharedTopics.length
          ? tr(`含 ${names}${sharedTopics.length > 3 ? ` 等 ${sharedTopics.length} 个话题` : ''} · 共用上下文与冷却`, `${sharedTopics.length} shared topic(s) · shared context & cooldown`)
          : tr('未分配独立规则的话题共用此通道', 'Shared context & cooldown for non-isolated topics');
      } else if (r.id === 'agent') {
        subText = tr('Gemini Agent 主线程 · 支持主动提醒与热态秒回', 'Gemini Agent main thread · proactive alerts & hot standby');
      } else {
        subText = tr('专属定时规则 · 独立上下文与冷却', 'Dedicated scheduled rule · isolated context & cooldown');
      }
      titleWrap.append(titleLine, el('small', subText, 'gm-card-sub'));
      idBlock.append(titleWrap);
      cardHead.append(idBlock, statusPill(state));

      card.append(cardHead, renderRouteControls(r, state, { allowDowngrade: true }));
      list.append(card);
    }
    pane.append(list);

    // 4. Footer advanced web-first template
    const foot = el('div', '', 'gm-footer-util');
    foot.append(
      button(tr('想先在 Gemini 网页版建规则？复制自动登记模板', 'Creating on Gemini web first? Copy auto-register template'), () =>
        copyRule(null, tr('已复制自动登记模板：发到新的 Gemini 对话创建规则后，首次拉取将自动出现在 OWeb。', 'Copied web-first template. First poll auto-registers in OWeb.')), 'ghost'),
    );
    pane.append(foot);

    if (create) { create = false; requestAnimationFrame(() => nameInput.focus()); }
    return pane;
  }

  function render(data) {
    if (!data) return;
    renderTabs(data);
    body.replaceChildren(renderChatsTab(data));
  }

  async function refresh() {
    const data = await api(endpoint);
    lastData = data;
    render(data);
    return data;
  }

  dialog.addEventListener('click', e => {
    if (e.target === dialog) dialog.close();
  });
  dialog.append(head, tabBar, body, notice);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  void run(() => refresh());
}
