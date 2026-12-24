import { bindCompanionReview } from './companion-review.js';

// A single watcher survives timeline re-renders for the same active turn.
// Tickets are kept in memory only and are never put in links or attributes.
const live = new Map();
const labels = { gemini: 'Gemini', dots: 'ChatGPT · Dots', muse: 'Muse' };
function node(tag, cls, text) {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
}
async function request(method, body, signal) {
  const res = await fetch('/api/cloud-browser/' + method, {
    method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-OWeb-Review': '1' },
    body: JSON.stringify(body), signal,
  });
  const result = await res.json();
  if (!res.ok && res.status !== 409) throw new Error('review unavailable');
  return result;
}
function watch(key, params) {
  const listeners = new Set();
  const lifecycle = new AbortController();
  let preview = null, inspecting = false;
  let receipt = null, uncertain = null, followUntil = 0, nativeReview = null;
  function acknowledge(label, state) {
    // Only count a decision for which this view received an exact match.
    receipt = { label, count: (receipt?.count || 0) + 1, state };
    uncertain = null;
    outcome = state;
    followUntil = Date.now() + 7000;
  }
  let next, reading, sending = false, shown = null, outcome = '', lastCheck = 0;
  function paint() {
    for (const view of listeners) {
      // A delayed response can insert the card after the timeline has settled.
      // Preserve the existing bottom anchor and any deliberate scroll away.
      const follow = view.scrollController;
      const atEnd = view.isConnected && follow?.canAutoFollow() && follow.distanceFromBottom() <= 12;
      view.draw(shown, sending, outcome, preview, inspecting, receipt, nativeReview);
      if (atEnd && view.isConnected) follow.scrollToBottom();
    }
  }
  function queue(delay = Date.now() < followUntil ? 850 : 4500) {
    clearTimeout(next);
    if (listeners.size && !document.hidden && !sending && !inspecting) next = setTimeout(load, delay);
  }
  async function load() {
    if (sending || inspecting || reading || !listeners.size || document.hidden) return;
    if (!params.turnId && ![...listeners].some(v => v.parentElement?.getClientRects().length)) {
      queue();
      return;
    }
    lastCheck = Date.now();
    const controller = reading = new AbortController();
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]);
      let result = await request('review', params, signal);
      // Never present a pre-existing website request as this turn's action.
      // The provider-wide read independently checks uniqueness and identity.
      if (params.turnId && result.reason === 'unverified' && result.websiteAvailable) {
        const website = await request('review', { provider: params.provider, threadId: '', turnId: '' }, signal).catch(() => null);
        if (website?.website && website.ticket) result = website;
      }
      if (reading !== controller || !listeners.size || sending) return;
      const previous = shown;
      const recovered = outcome === 'reconnecting';
      if (recovered) outcome = '';
      const ack = result.recentDecision;
      let restored = result.nativeReview?.updated_at !== nativeReview?.updated_at
        || result.nativeReview?.state !== nativeReview?.state;
      nativeReview = result.nativeReview || null;
      if (uncertain && ack?.ref === uncertain.ref && ['submitted', 'closed'].includes(ack.state)) {
        acknowledge(uncertain.label, ack.state);
        restored = true;
      } else if (!receipt && !outcome && ack && ['submitted', 'closed', 'unknown'].includes(ack.state)) {
        if (ack.state === 'unknown') outcome = 'unknown';
        else receipt = { restored: true, state: ack.state, website: ack.website };
        restored = true;
      } else if (receipt?.restored && !ack) {
        receipt = null;
        restored = true;
      }
      shown = (result.state === 'ready' && result.ticket && result.card) || result.state === 'manual' ? result : null;
      if (previous?.ticket !== shown?.ticket) {
        preview = null;
      }
      if (shown?.state === 'ready') followUntil = 0;
      if (shown && outcome === 'navigated') outcome = '';
      if (restored || recovered || previous?.ticket !== shown?.ticket || previous?.reason !== shown?.reason || previous?.evidence !== shown?.evidence || previous?.source !== shown?.source || previous?.target !== shown?.target) paint();
    } catch {
      if (reading === controller && shown) disconnect();
    } finally {
      if (reading === controller) { reading = null; queue(); }
    }
  }
  function suspend() {
    preview = null;
    clearTimeout(next);
    reading?.abort();
    reading = null;
    shown = null;
    paint();
  }
  function disconnect() {
    if (sending || inspecting) return;
    if (shown && outcome !== 'unknown') outcome = 'reconnecting';
    suspend();
    queue();
  }
  function resume() {
    if (document.hidden || !listeners.size || sending || inspecting) return;
    queue(0);
  }
  // Do not let a back/forward cache restore a live-looking old button.
  // Reconnects only read the current card, never resend a decision.
  window.addEventListener('pagehide', suspend, { signal: lifecycle.signal });
  window.addEventListener('pageshow', resume, { signal: lifecycle.signal });
  window.addEventListener('offline', disconnect, { signal: lifecycle.signal });
  window.addEventListener('online', resume, { signal: lifecycle.signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
    else resume();
  }, { signal: lifecycle.signal });
  return {
    subscribe(view) {
      listeners.add(view);
      view.draw(shown, sending, outcome, preview, inspecting, receipt, nativeReview);
      if (listeners.size === 1 && !reading) queue(Math.max(0, lastCheck + 4500 - Date.now()));
    },
    unsubscribe(view) {
      listeners.delete(view);
      queueMicrotask(() => {
        if (listeners.size || sending) return;
        lifecycle.abort();
        suspend();
        live.delete(key);
      });
    },
    async preview(view, event, ticket) {
      if (!event.isTrusted || document.hidden || !view.isConnected || !listeners.has(view)
          || sending || inspecting || !shown?.card?.detailsLabel || shown.ticket !== ticket) return;
      if (preview) { preview = null; paint(); return; }
      inspecting = true;
      clearTimeout(next);
      reading?.abort();
      reading = null;
      paint();
      try {
        const value = await request('review-details', { ticket }, AbortSignal.timeout(6500));
        if (document.hidden || !listeners.size || shown?.ticket !== ticket) return;
        if (value.state === 'changed') { shown = null; outcome = 'changed'; }
        else preview = value.state === 'details' ? { args: value.args } : {};
      } catch {
        if (shown?.ticket === ticket) preview = {};
      } finally {
        inspecting = false;
        paint();
        queue(500);
      }
    },
    async navigate(view, event, ticket, action) {
      const current = shown?.navigation?.[action];
      if (!current || current.disabled || !event.isTrusted || document.hidden || sending || inspecting
          || !view.isConnected || !listeners.has(view) || shown.ticket !== ticket) return;
      sending = true;
      clearTimeout(next);
      reading?.abort();
      reading = null;
      paint();
      try {
        const result = await request('review-navigate', { ticket, action }, AbortSignal.timeout(6000));
        outcome = result.state;
        followUntil = Date.now() + 4500;
      } catch {
        outcome = 'changed';
      } finally {
        sending = false;
        shown = null;
        preview = null;
        paint();
        if (listeners.size) queue(550);
        else { lifecycle.abort(); live.delete(key); }
      }
    },
    async decide(view, event, ticket, action) {
      if (!event.isTrusted || document.hidden || !view.isConnected || !listeners.has(view)
          || sending || inspecting || !shown || shown.ticket !== ticket) return;
      const label = shown.card?.[action];
      const ref = shown.receiptRefs?.[action];
      uncertain = null;
      outcome = '';
      sending = true;
      clearTimeout(next);
      reading?.abort();
      reading = null;
      paint();
      try {
        const data = await request('decision', { ticket, action }, AbortSignal.timeout(9000));
        outcome = data.state;
        if (label && (data.state === 'closed' || data.state === 'submitted')) acknowledge(label, data.state);
      } catch {
        outcome = 'unknown';
        if (label && ref) uncertain = { label, ref };
      } finally {
        sending = false;
        shown = null;
        preview = null;
        paint();
        if (listeners.size) queue(0);
        else { lifecycle.abort(); live.delete(key); }
      }
    },
  };
}

if (globalThis.customElements && !customElements.get('companion-review-card')) {
  customElements.define('companion-review-card', class extends HTMLElement {
    connectedCallback() {
      if (!this.params) return;
      const key = JSON.stringify(this.params);
      if (!live.has(key)) live.set(key, watch(key, this.params));
      this.controller = live.get(key);
      this.controller.subscribe(this);
    }
    disconnectedCallback() {
      this.controller?.unsubscribe(this);
    }
    draw(shown, sending, outcome, preview, inspecting, receipt, nativeReview) {
      const tr = this.tr;
      const receiptText = receipt?.restored
        ? receipt.website ? tr('上次独立网页操作已提交', 'Previous website choice sent')
          : tr('上一项选择已提交', 'Previous choice sent')
        : receipt ? tr('本页已提交 ' + receipt.count + ' 次 · 上一项「' + receipt.label + '」',
        'Submitted here: ' + receipt.count + ' · Last choice “' + receipt.label + '”') : '';
      const warning = {
        changed: tr('请求已变化或失效，本次未提交。请核对最新状态。', 'The request changed or expired. Check it again.'),
        unknown: tr('未能确认提交结果。请先核对原网页，避免重复操作。', 'Delivery is uncertain. Check the website before trying again.'),
      }[outcome];
      if (!shown) {
        delete this.dataset.kind;
        this.replaceChildren();
        if (nativeReview && !outcome && !receipt) {
          const text = {
            sending: tr('正在核对并提交本次允许…', 'Verifying this request…'),
            closed: tr('本轮已自动提交 ' + nativeReview.auto_submitted + ' 次允许，最近一张卡已关闭。',
              'Auto-submitted this turn: ' + nativeReview.auto_submitted + '. The latest card closed.'),
            changed: tr('请求已变化，未能自动允许。请核对原网页。', 'The request changed. Check the website.'),
            unknown: tr('未能确认自动允许的结果。请核对原网页，避免重复操作。', 'Auto-allow is uncertain. Check the website before trying again.'),
            still_open: tr('允许已提交，请核对仍在等待的原卡。', 'The request is still open after submission. Check the website.'),
          }[nativeReview.state];
          if (text) {
            this.hidden = false;
            this.dataset.kind = 'receipt';
            this.append(node('p', 'inline-review-receipt', text));
            return;
          }
        }
        this.hidden = !outcome && !receipt;
        if (this.hidden) return;
        if (receipt) this.dataset.kind = 'receipt';
        const text = warning || {
          reconnecting: tr('连接中断，恢复后会重新核对原网页。', 'Connection interrupted. The request will be checked again when online.'),
          closed: tr('原网页已收起该项操作。后续请求会在这里显示。', 'The website closed those controls. Further requests will appear here.'),
          submitted: tr('已传给原网页，尚未确认处理结果。请勿重复操作。', 'Submitted. Waiting for the site. Do not repeat.'),
          navigated: tr('已切换原网页视图，尚未作出决定。', 'Website view changed. No decision was made.'),
        }[outcome || receipt?.state] || tr('请核对原网页。', 'Check the website.');
        const note = node('p', 'inline-review-note', text);
        note.setAttribute('role', 'status');
        if (receiptText) this.append(node('strong', 'inline-review-receipt', receiptText));
        this.append(note);
        return;
      }
      this.hidden = false;
      this.dataset.kind = shown.state;
      const feedback = () => {
        if (warning) {
          const note = node('p', 'inline-review-warning', warning);
          note.setAttribute('role', 'alert');
          this.prepend(note);
        } else if (receiptText) {
          const message = shown.state === 'ready'
            ? tr('还有新的审批请求，请逐项核对。', 'Another request is ready. Review it separately.')
            : tr('网页仍有提示，请核对当前状态。', 'There is a website prompt to check.');
          const note = node('div', 'inline-review-receipt', receiptText);
          note.append(node('strong', shown.state === 'ready' ? 'inline-review-next' : 'inline-review-prompt', message));
          note.setAttribute('role', 'status');
          this.prepend(note);
        }
      };
      const where = shown.surface === 'panel' ? tr('任务侧栏', 'Task panel')
        : shown.surface === 'composer' ? tr('输入框上方', 'Composer') : '';
      const addNavigation = () => {
        if (!shown.ticket || !shown.navigation) return;
        const nav = node('div', 'inline-review-navigation', '');
        const controls = shown.navigation;
        for (const key of ['openReview','previous','next','more','reconnect']) {
          const control = controls[key];
          if (!control?.label) continue;
          if (key === 'next' && controls.counter) nav.append(node('span','inline-review-counter',controls.counter));
          const btn = node('button', 'review-action inline-review-nav-' + key, control.label);
          if (key === 'reconnect') btn.textContent = tr('重新连接原会话', 'Reconnect conversation');
          if (key === 'more') {
            btn.setAttribute('aria-expanded', String(control.expanded));
            btn.textContent = control.expanded ? tr('收起选项', 'Collapse options') : control.label;
          }
          btn.type = 'button';
          btn.disabled = !!control.disabled || sending || inspecting;
          btn.addEventListener('click', event => this.controller.navigate(this, event, shown.ticket, key));
          nav.append(btn);
        }
        if (nav.childElementCount) this.append(nav);
      };
      if (shown.state === 'manual') {
        const owner = shown.reason === 'owner';
        const blocked = shown.reason === 'blocked';
        const kind = shown.evidence || shown.reason;
        const name = shown.source === 'chatgpt' ? tr('ChatGPT · 普通对话', 'ChatGPT · Chat')
          : this.params.provider === 'dots' ? 'Dots' : labels[this.params.provider];
        const label = {
          owner: tr('请本人确认消息来源', 'Verify the message source'),
          blocked: tr('平台未执行原请求', 'Original request blocked'),
          background: tr('后台任务需要查看', 'Background task needs review'),
          group: tr('检测到多项审批请求', 'Grouped approval requests detected'),
          recovery: tr('原网页正在恢复审批卡', 'Website recovering an approval card'),
          restoring: tr('正在后台连接原会话', 'Reconnecting in the background'),
          disconnected: tr('原会话标签页未打开', 'The conversation tab is closed'),
          dialog: tr('检测到网页弹框', 'Website dialog detected'),
          native: tr('检测到浏览器弹框', 'Browser dialog detected'),
          unknown: tr('自动允许结果不明', 'Auto-allow outcome unknown'),
          still_open: tr('提交后仍在等待', 'Still waiting after submission'),
          popup: tr('检测到新弹窗', 'Pop-up window detected'),
          multiple: tr('检测到多个网页提示', 'Multiple prompts detected'),
          review: tr('检测到网页确认请求', 'Confirmation request detected'),
        }[kind] || tr('待核对网页提示', 'Check website prompt');
        const head = node('strong', 'inline-review-title', name + ' · ' + label + (where ? ' · ' + where : ''));
        const message = node('div', 'inline-review-hint', shown.reason === 'unverified'
          ? tr('还不能确定是否属于本轮。请在原网页核对任务。', 'It may belong to a different task. Check the website.')
          : kind === 'unknown' || kind === 'still_open'
          ? tr('请先核对原网页，避免重复提交。OWeb 不会自动重试。', 'Check the original request before taking action. OWeb will not retry.')
          : blocked
          ? tr('Muse 已拦截这条请求，没有可以批准的操作。你可以停止本轮。', 'Muse blocked the request. No action is available to approve. You can stop this turn.')
          : owner
          ? tr('Muse 通过文字要求核实来源。请在原对话点「接管操作」后本人回复。下方聊天框会另发一条消息。', 'Muse asked in chat. Open the original chat, take control and reply there. The composer below sends a separate message.')
          : kind === 'background' && shown.navigation?.openReview
          ? tr('点「' + shown.navigation.openReview.label + '」展开 Muse 原请求，不会授权。', 'Open the original request. This does not grant permission.')
          : kind === 'disconnected'
          ? tr('重新连接会在后台打开原会话，不会重发任务或提交决定。', 'Reconnecting opens the original chat in the background without resending the task or an answer.')
          : kind === 'restoring'
          ? tr('正在重新检查待处理请求，原有按钮已失效。', 'Checking for pending requests. Previous controls have expired.')
          : kind === 'recovery'
          ? tr('已检测到原网页加载提示，尚未取得可操作的审批卡。', 'The website reported a loading issue. No verified controls yet.')
          : kind === 'group'
          ? tr('这是批量操作，请在原网页逐项核对。', 'Check the individual requests before making a group decision.')
          : kind === 'multiple'
          ? tr('有多个待核对的窗口或卡片，未替你选择。请核对原网页。', 'More than one prompt is visible. Check the website before choosing.')
          : kind === 'review'
          ? tr('暂时无法在此准确显示操作。请在原网页核对请求。', 'The options could not be verified. Check the original request.')
          : tr('已看到弹框，尚未确认用途。请核对原网页。', 'A dialog is visible. Check what it is for on the website.'));
        if (shown.website) message.prepend(tr('独立网页请求。', 'Separate website request. '));
        const link = node('a', 'review-action', owner || blocked ? tr('在此打开 Muse 原对话', 'Open Muse chat here') : tr('查看原网页', 'View website'));
        bindCompanionReview(link, this.params.provider, { thread_id: this.params.threadId,
          turn_id: this.params.turnId, approval_target: shown.target, waiting_owner: !blocked, blocked,
          currentViewer: kind === 'native' || kind === 'popup' }, tr);
        this.replaceChildren(head, message);
        feedback();
        addNavigation();
        if (shown.navigation?.openReview) link.className = 'inline-review-source';
        this.append(link);
        return;
      }
      const { card, ticket } = shown;
      const ordinaryChat = shown.website && this.params.provider === 'dots' && shown.source === 'chatgpt';
      const name = ordinaryChat ? tr('ChatGPT · 普通对话', 'ChatGPT · Chat')
        : this.params.provider === 'dots' ? 'Dots' : labels[this.params.provider];
      const head = node('div', 'inline-review-head', name);
      const badge = node('span', 'review-badge', shown.website
        ? tr('独立网页请求', 'Website request') : tr('授权请求', 'Permission request'));
      head.append(badge);
      if (where) head.append(node('span','inline-review-location',where));
      if (shown.website) {
        const link = node('a', 'inline-review-source', tr('查看原网页', 'View source'));
        bindCompanionReview(link, this.params.provider, { approval_target: shown.target, approval_hint: true }, tr);
        head.append(link);
      }
      const title = node('strong', 'inline-review-title', card.title);
      const body = node('div', 'inline-review-body', card.body);
      body.dir = 'auto';
      body.tabIndex = 0;
      if (card.help?.label && /^https:\/\/support\.google\.com\/gemini\?p=[a-z0-9_]{1,64}$/i.test(card.help.href)) {
        const help = node('a', 'inline-review-help', card.help.label);
        help.href = card.help.href;
        help.target = '_blank';
        help.rel = 'noopener noreferrer';
        body.append(' ', help);
      }
      if (card.detailsLabel) {
        const detail = node('button', 'inline-review-details',
          inspecting ? tr('正在读取…', 'Loading…') : card.detailsLabel);
        detail.type = 'button';
        detail.disabled = sending || inspecting;
        detail.setAttribute('aria-expanded', String(!!preview));
        detail.addEventListener('click', e => this.controller.preview(this, e, ticket));
        body.append(detail);
        if (preview) {
          const value = node('pre', 'inline-review-args', preview.args ||
            tr('无法安全显示参数，可以按需查看原网页。', 'Arguments unavailable. You can check the website.'));
          value.setAttribute('role', 'status');
          body.append(value);
        }
      }
      const actions = node('div', 'inline-review-actions', '');
      const hint = node('div', 'inline-review-hint', sending
        ? tr('正在核对并提交…', 'Checking and submitting…')
        : ordinaryChat ? tr('来自普通 ChatGPT 网页对话，与本轮 Dots 任务无关。', 'From a separate ChatGPT conversation, independent of Dots.')
        : shown.website ? tr('来自已登录的原网页，独立于当前对话。', 'From the signed-in website, separate from this chat.')
        : tr('请核对内容。你的选择会直接提交给原网页。', 'Check the request. Your choice goes to the original website.'));
      if (card.maskedQuery || card.redacted) hint.prepend(node('span', 'inline-review-masked',
        tr('敏感值已遮盖，原请求内容不变。', 'Private values are masked. The original request is unchanged. ')));
      hint.setAttribute('role', 'status');
      const add = (key, text, handler) => {
        const btn = node('button', 'review-action inline-review-' + key, text);
        btn.type = 'button';
        btn.disabled = sending || inspecting;
        btn.addEventListener('click', e => { if (e.isTrusted) handler(e); });
        actions.append(btn);
      };
      const choose = (event, action) => this.controller.decide(this, event, ticket, action);
      // Preserve the site's order and labels. An owner gesture submits
      // exactly that option. A follow-up prompt belongs to the website.
      for (const action of Object.keys(card)) {
        if (!Object.hasOwn(shown.receiptRefs || {}, action) || !card[action]) continue;
        add(action, card[action], e => choose(e, action));
      }
      this.replaceChildren(head, title, body, hint, actions);
      feedback();
      addNavigation();
    }
  });
}

// A status shortcut should land on the current card, never choose a button.
export function focusInlineReview(root, run) {
  if (!root || !run?.turn_id) return false;
  const card = [...root.querySelectorAll('companion-review-card[data-kind="ready"]:not([hidden])')]
    .find(el => el.params?.threadId === run.thread_id && el.params.turnId === run.turn_id);
  if (!card) return false;
  card.tabIndex = -1;
  card.focus({ preventScroll: true });
  card.scrollIntoView({ block: 'center' });
  return true;
}

export function appendInlineReview(parent, provider, run, tr, timelineScroll) {
  if (!Object.hasOwn(labels, provider) || !run?.turn_id || !run.thread_id
      || ['done', 'completed', 'error', 'queued', 'waiting_hook'].includes(run.state || run.status)) return;
  const view = document.createElement('companion-review-card');
  view.params = { provider, threadId: run.thread_id, turnId: run.turn_id };
  view.tr = tr;
  view.scrollController = timelineScroll;
  view.hidden = true;
  parent.append(view);
}


// An owner can also ask directly on a provider website. This is a separate
// view of that provider, never a synthetic turn in the current conversation.
export function appendWebsiteReview(parent, provider, tr, timelineScroll) {
  if (!Object.hasOwn(labels, provider)) return;
  const view = document.createElement('companion-review-card');
  view.params = { provider, threadId: '', turnId: '' };
  view.tr = tr;
  view.scrollController = timelineScroll;
  view.hidden = true;
  view.className = 'companion-website-request';
  parent.append(view);
}
