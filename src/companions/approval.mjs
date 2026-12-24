import { createHash, randomUUID } from 'node:crypto';

const hosts = {
  dots: ['chatgpt.com', 'chat.openai.com'],
  muse: ['muse.ai', 'agent.meta.ai', 'www.meta.ai', 'meta.ai'],
  gemini: ['gemini.google.com'],
};
const digest = s => createHash('sha256').update(s).digest('hex').slice(0, 24);

// Friendly names are for rendering only. Additional provider choices use
// per-card keys. No key is valid without its original ticket and live node.
export function isReviewChoice(key) {
  return typeof key === 'string' && /^(?:deny|allow|session|always|option_[0-9]+)$/.test(key);
}

export function approvalSite(provider, value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.port || u.username || u.password
        || !Object.hasOwn(hosts, provider) || !hosts[provider].includes(u.hostname)) return null;
    const path = u.pathname.replace(/\/+$/, '');
    // Share neither page titles nor the task URL in notifications.
    return { target: path ? digest(u.origin + path) : '', host: u.hostname };
  } catch { return null; }
}

function signature(run) {
  return [run?.status_text || run?.phase || run?.step_detail, run?.steps?.at(-1)?.text].join('\n');
}

// One episode lasts until progress resumes, another explicit action starts,
// or the turn ends. Repeated heartbeats do not postpone the freeze check.
export function markApproval(run, previous, provider, { approvalId, approvalUrl } = {}) {
  if (!run?.approval_hint) return run;
  const key = approvalId ? digest(String(approvalId).slice(0, 256)) : '';
  const target = approvalSite(provider, approvalUrl)?.target || '';
  const same = Boolean(previous?.approval_hint && previous.turn_id === run.turn_id
    && (!key || !previous.approval_action || key === previous.approval_action)
    && (!target || !previous.approval_target || target === previous.approval_target));
  run.approval_episode ||= (same && previous.approval_episode) || randomUUID();
  run.approval_action ||= key || (same && previous.approval_action) || '';
  run.approval_target ||= target || (same && previous.approval_target) || '';
  run.approval_quiet_since ||= (same && signature(run) === signature(previous) && previous.approval_quiet_since) || Date.now();
  if (same && run.approval_episode === previous.approval_episode && previous.approval_confirmed) run.approval_confirmed = true;
  return run;
}

export function approvalDelay(run, delay) {
  const since = Number(run?.approval_quiet_since) || Date.now();
  return Math.min(delay, Math.max(0, delay - (Date.now() - since)));
}

export function approvalTurn(provider, run) {
  const id = run.approval_episode || digest(String(run.turn_id) + ':' + run.started_at);
  return ['approval', run.turn_id || run.thread_id, provider, id, run.approval_target || '-'].join(':');
}

export function approvalDestination(turn) {
  const match = /^approval:[\w-]+:(dots|muse|gemini):[\w-]+:([a-f0-9]{24}|-)$/.exec(String(turn));
  return match ? match[1] + (match[2] === '-' ? '' : ':' + match[2]) : '';
}

// A companion can explicitly ask for owner input without issuing either an
// OWeb interaction or a native tool card. Keep that signal distinct.
export function notifyOwnerWait(provider, run, pending, push, remember) {
  if (!run?.turn_id || !['waiting_human', 'waiting_input'].includes(run.state || run.status)
      || run.approval_hint || run.approval_card || run.thread_id?.startsWith('cweb_')
      || pending?.some(i => i.thread_id === run.thread_id && (!i.turn_id || i.turn_id === run.turn_id)
        && (!i.status || i.status === 'pending'))) return;
  const prefix = provider === 'muse' ? 'jarvis' : provider;
  const threadId = prefix + ':' + run.thread_id;
  const id = 'owner-input-' + digest(JSON.stringify([threadId, run.turn_id, run.waiting_owner || run.started_at]));
  if (!push?.observeRequest || !remember(id)) return;
  const title = { gemini: 'Gemini', muse: 'Muse', dots: 'Dots' }[provider] + ' · 等待本人回复';
  push.watch('', threadId, title, provider);
  push.observeRequest({ method: 'item/tool/requestUserInput', id, params: { threadId, turnId: run.turn_id } }, '', title);
}
