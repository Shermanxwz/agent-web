import { isAwaitingCompanionReply } from './companion-content.js';
export { isAwaitingCompanionReply };
import { companions } from './companion-identity.js';
import { appendInlineReview, appendWebsiteReview } from './companion-inline-review.js';
import { appendProgress, isNativeApprovalConfirmedRun } from './companion-queue.js';
import { bindCompanionReview, syncCompanionReview } from './companion-review.js';

// All clocks come from the delivery service. An email wake delay does not
// describe model quota, and the configured interval can change between runs.
const countdowns = new Map();
const recentStepCount = 5;
let ticker;
const clock = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

function formatTime(at) {
  const ms = typeof at === 'number' ? (at > 1e12 ? at : at * 1000) : Date.parse(at || '');
  return Number.isFinite(new Date(ms).getTime()) ? clock.format(ms) : '';
}

export function formatCompanionCooldown(wakeIso, tr, { compact = false, now = Date.now() } = {}) {
  const seconds = Math.ceil((Date.parse(wakeIso) - now) / 1000);
  if (!Number.isFinite(seconds)) return tr('等待邮件唤醒…', 'Waiting for email wake-up…');
  if (seconds <= 0) return tr('正在触发邮件唤醒…', 'Waking by email…');
  const left = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
  if (compact) return tr('邮件唤醒倒计时 ', 'Email wake-up in ') + left;
  const at = formatTime(wakeIso);
  return tr('邮件唤醒冷却中，预计 ' + left + ' 后唤醒（' + at + '）', 'Email wake-up in ' + left + ' (' + at + ')');
}

function tickCountdowns() {
  const now = Date.now();
  for (const [node, { wakeIso, tr, compact }] of countdowns) {
    if (!node.isConnected || node.dataset.cooldownWakeAt !== wakeIso) {
      countdowns.delete(node);
      continue;
    }
    if (document.hidden) continue;
    node.textContent = formatCompanionCooldown(wakeIso, tr, { compact, now });
    if (!(Date.parse(wakeIso) > now)) countdowns.delete(node);
  }
  if (!countdowns.size) {
    clearInterval(ticker);
    ticker = null;
  }
}

export function bindCompanionCooldown(node, wakeIso, tr, { compact = false } = {}) {
  node.dataset.cooldownWakeAt = wakeIso;
  node.textContent = formatCompanionCooldown(wakeIso, tr, { compact });
  if (Date.parse(wakeIso) > Date.now()) {
    countdowns.set(node, { wakeIso, tr, compact });
    ticker ??= setInterval(tickCountdowns, 1000);
  }
}

export function companionRunLabel(provider, run, tr, fallback = '') {
  const name = companions[provider]?.name || provider;
  if (isNativeApprovalConfirmedRun(run)) {
    return run.approval_card
      ? tr(name + ' 等待你确认', name + ' needs your approval')
      : tr(name + ' 可能需要授权', name + ' may need permission');
  }
  if (isAwaitingCompanionReply(provider, run)) {
    return tr('原网页显示运行已结束，OWeb 尚未收到本轮终稿。', 'The website shows a finished run. OWeb has not received the final reply.');
  }
  if (run.status === 'waiting_hook') return tr('等待 ' + name + ' 接单', 'Waiting for ' + name + ' to pick up');
  if (run.status === 'waiting_input') return tr(name + ' 等待你的处理', name + ' is waiting for your input');
  if (run.status === 'completed') return tr(name + ' 已报告完成，等待最终回复', name + ' reported completion. Awaiting the final reply.');
  if (run.status === 'error') return run.status_text || tr(name + ' 报告执行失败', name + ' reported an execution error');
  return run.status_text || fallback || (run.status === 'running'
    ? tr('已接单 · 正在执行', 'Picked up · Working')
    : tr(name + ' 正在处理…', name + ' is working…'));
}

function element(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function renderProgress(provider, run, tr, summary, approval, awaitingFinal, avatarSrc = '') {
  const head = element('div', 'dots-run-head');
  const info = companions[provider];
  const resolvedAvatar = avatarSrc || info?.avatar;
  if (resolvedAvatar) {
    const img = element('img', 'companion-run-avatar');
    img.src = resolvedAvatar;
    img.alt = '';
    head.append(img);
  }
  const pending = approval || awaitingFinal || ['waiting_hook', 'waiting_input', 'completed'].includes(run.status);
  const dot = element('span', 'dots-nav-dot ' + (pending ? 'is-attention' : 'is-working'));
  if (run.status === 'error' || run.state === 'error') dot.className = 'dots-nav-dot is-error';
  const status = element('span', 'companion-run-status-text');
  if (run.cooldown_wake_at && ['queued', 'dispatched'].includes(run.state) && !approval && !awaitingFinal) {
    bindCompanionCooldown(status, run.cooldown_wake_at, tr);
  } else {
    status.textContent = companionRunLabel(provider, run, tr, summary?.at(-1));
  }
  head.append(dot, status);
  const updated = !run.progress?.last_progress_at && run.status !== 'waiting_hook' && formatTime(run.updated_at);
  if (updated) head.append(element('span', 'companion-run-time', tr('最近回传 ', 'Last update ') + updated));
  const top = element('div', 'companion-run-top');
  top.append(head);
  const steps = Array.isArray(run.steps) ? run.steps.filter(s => String(s?.text || '').trim()) : [];
  if (run.status !== 'waiting_hook' && run.step_detail && run.step_detail !== steps.at(-1)?.text
      && run.step_detail !== status.textContent) {
    top.append(element('div', 'companion-run-detail', run.step_detail));
  }
  if (steps.length) {
    const list = element('ul', 'dots-run-steps');
    for (const step of steps.slice(-recentStepCount)) {
      const row = element('li', '', step.text);
      const stamp = formatTime(step.at);
      if (stamp) row.append(element('span', 'companion-run-time', stamp));
      list.append(row);
    }
    top.append(list);
  }
  const progress = awaitingFinal && run.progress
    ? { ...run.progress, phase: 'awaiting_reply', max_silence_ms: undefined } : run.progress;
  appendProgress(top, progress, tr);
  return top;
}

function renderActions(card, provider, run, tr, approval, awaitingFinal, onStop) {
  const name = companions[provider]?.name || provider;
  const actions = element('div', 'companion-run-actions');
  if (approval || onStop) {
    const link = element('a', approval ? 'dots-run-stall-link is-primary' : 'secondary-button companion-open-site',
      tr('查看原网页', 'View website'));
    bindCompanionReview(link, provider, run, tr);
    if (approval) {
      const warning = element('div', 'dots-run-stall-banner');
      warning.setAttribute('role', 'status');
      warning.append(element('span', '', run.approval_card
        ? tr(name + ' 已弹出工具授权请求。授权卡出现后可直接在这里选择。', 'A tool request is open in ' + name + '. Choose an option here when the card appears.')
        : tr(name + ' 可能需要授权。授权卡出现后可直接在这里选择。', name + ' may need permission. Choose an option here when the card appears.')));
      warning.append(link);
      card.append(warning);
    } else actions.append(link);
  }
  if (!onStop) return;
  const button = element('button', 'secondary-button companion-stop',
    awaitingFinal ? tr('停止接收回复', 'Stop waiting') : tr('停止本轮', 'Stop turn'));
  button.type = 'button';
  button.title = tr('取消本轮并拦截后续回传。原网页已开始的操作可能仍在运行。',
    'Cancel this turn and stop accepting replies. Actions already in progress on the website may continue.');
  button.onclick = async () => {
    button.disabled = true;
    try { await onStop(); } finally { button.disabled = false; }
  };
  actions.append(button);
  card.append(actions);
}

const actionStates = new WeakMap();

// Never remount a pending decision on progress ticks. Its lifetime belongs to
// one exact provider/thread/turn. A queued run can gain a review after pickup.
export function patchCompanionRunCard(card, provider, run, { tr, summary, onStop, timelineScroll, avatarSrc = '' }) {
  const approval = isNativeApprovalConfirmedRun(run);
  const awaitingFinal = isAwaitingCompanionReply(provider, run);
  card.classList.add('companion-run-card', 'dots-run-card');
  card.classList.toggle('jarvis-run-card', provider === 'muse');
  card.classList.toggle('is-approval-hint', approval);
  card.dataset.companion = provider;
  const owner = JSON.stringify([provider, run.thread_id, run.turn_id]);
  let review = card.querySelector(':scope > .companion-inline-review-slot');
  if (!review || review.dataset.reviewKey !== owner) {
    review = element('div', 'companion-inline-review-slot');
    review.dataset.reviewKey = owner;
    card.replaceChildren(review);
    actionStates.delete(card);
  }
  const top = renderProgress(provider, run, tr, summary, approval, awaitingFinal, avatarSrc);
  const prev = card.querySelector(':scope > .companion-run-top');
  if (prev) prev.replaceWith(top);
  else card.prepend(top);
  if (onStop && !review.childElementCount) appendInlineReview(review, provider, run, tr, timelineScroll);

  const key = JSON.stringify([approval, Boolean(run.approval_card), run.approval_target, awaitingFinal, Boolean(onStop), document.documentElement.lang]);
  if (actionStates.get(card) !== key) {
    actionStates.set(card, key);
    card.querySelectorAll(':scope > .dots-run-stall-banner, :scope > .companion-run-actions').forEach(n => n.remove());
    renderActions(card, provider, run, tr, approval, awaitingFinal, onStop);
  }
  return card;
}

// Standalone views own topic navigation and stop via the companion API.
// The workspace injects its native interrupt instead.
export function renderCompanionTimelineRun(host, fragment, provider, threadId, run,
  { embedded, apiJson, tr, toast, refresh, timelineScroll, anchor, avatarSrc = '' }) {
  if (run?.thread_id !== threadId || run?.state === 'done') run = null;
  syncCompanionReview(provider, threadId, run);
  if (!run) {
    if (embedded) appendWebsiteReview(fragment, provider, tr, timelineScroll);
    host.replaceChildren(fragment);
    return;
  }
  const turnId = run.turn_id;
  const stoppable = embedded && turnId && !['error', 'done', 'completed'].includes(run.state || run.status);
  const onStop = stoppable ? async () => {
    try {
      await apiJson('/api/' + provider + '/stop', {
        method: 'POST', body: JSON.stringify({ thread_id: threadId, turn_id: turnId }),
      });
      toast(tr('已停止本轮回传。已开始的网页操作请在原网页核对。', 'Turn stopped. Check the website for operations already in progress.'));
    } catch {
      toast(tr('任务状态已变化或无法停止，请核对。', 'This task has changed or could not be stopped.'), 'error');
    } finally {
      await refresh().catch(() => {});
    }
  } : null;
  const card = host.querySelector(':scope > .companion-run-card') || document.createElement('div');
  patchCompanionRunCard(card, provider, run, { tr, onStop, timelineScroll, avatarSrc });
  // Rebuild the messages around the mounted review, without moving the card.
  // Gemini may have other messages below the current run's anchor.
  const tail = document.createDocumentFragment();
  if (anchor?.parentNode === fragment) {
    while (anchor.nextSibling) tail.append(anchor.nextSibling);
  }
  if (!card.parentNode) host.replaceChildren(fragment, card, tail);
  else {
    for (const node of [...host.childNodes]) if (node !== card) node.remove();
    card.before(fragment);
    card.after(tail);
  }
}
