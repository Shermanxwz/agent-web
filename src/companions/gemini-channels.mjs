import { randomBytes } from 'node:crypto';
import { approvalSite } from './approval.mjs';
import { reviewDestination } from './approval-tabs.mjs';
import { visibleAndParked } from './turn-state.mjs';

const CHANNEL = /^ch_[a-z0-9][a-z0-9_-]{0,39}$/;
const SHARED = 'scheduled';
const DEFAULT_TAG = '[CWEB-GEMINI-DOORBELL]';
const fail = code => { throw Object.assign(new Error(code), { code }); };
const pathUrl = gemini => reviewDestination('gemini', { gemini }, '');
const targetOf = path => approvalSite('gemini', pathUrl(path))?.target || '';
export const companionTaskThread = id => 'cweb_' + String(id || 'topic').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);

// Each independent channel owns a single topic. The two legacy
// rules are projections of existing configuration, so deploying needs no rewrite.
export class GeminiChannels {
  constructor(store, config = {}) {
    this.store = store;
    this.agentTag = String(config.geminiAgentMainDoorbellTag || '').trim();
    this.sharedPath = config.cloudBrowserCompanionPaths?.gemini || '';
    this.byThread = new Map();
    this.byId = new Map();
    this.reindex();
  }
  get scoped() { return this.byId.size > 1 || Boolean(this.byId.get(SHARED)?.target); }
  get state() { return this.store.state; }

  reindex() {
    const rows = [{ id: SHARED, tag: DEFAULT_TAG }];
    if (this.agentTag) rows.push({ id: 'agent', threadId: 'main', tag: this.agentTag });
    for (const r of this.state.channels || []) {
      if (!CHANNEL.test(r.id) || !/^[\w-]{1,80}$/.test(r.threadId) || r.threadId === 'main'
          || r.threadId.startsWith('cweb_')) fail('INVALID_CHANNEL_STATE');
      rows.push({ ...r, tag: '[CWEB-GM-' + r.id + ']' });
    }
    this.byId.clear();
    this.byThread.clear();
    const targets = new Set();
    for (const r of rows) {
      if (this.byId.has(r.id) || (!r.paused && this.byThread.has(r.threadId))) fail('DUPLICATE_CHANNEL');
      const path = this.state.channelPaths?.[r.id] ?? (r.id === SHARED ? this.sharedPath : '');
      r.target = targetOf(path);
      r.path = r.target ? path : '';
      r.tabTitle = r.target && typeof this.state.channelTabTitles?.[r.id] === 'string'
        ? this.state.channelTabTitles[r.id]
        : '';
      if (r.target && targets.has(r.target)) fail('DUPLICATE_CONVERSATION');
      if (r.target) targets.add(r.target);
      this.byId.set(r.id, r);
      if (r.threadId && !r.paused) this.byThread.set(r.threadId, r);
    }
  }

  ownerOf(path) {
    // Account-prefixed links can still name the same Gemini conversation.
    // A paused channel retains its page until retired.
    const key = path?.split('/').at(-1);
    return key && [...this.byId.values()].find(r => r.path && r.path.split('/').at(-1) === key);
  }
  boundTargets() {
    const out = new Set();
    for (const r of this.byId.values()) {
      if (r.target) out.add(r.target);
    }
    return out;
  }
  forThread(tid) { return this.byThread.get(tid) || this.byId.get(SHARED); }
  hint(id) {
    const r = this.byId.get(id);
    return r?.threadId ? { thread_id: r.threadId, ...(CHANNEL.test(id) ? { channel_id: id } : {}) } : {};
  }
  busy(tid) {
    const s = this.state;
    return s.holdQueue?.[tid]?.length || visibleAndParked(s).some(r => r.thread_id === tid && !['done','error'].includes(r.state))
      || s.messages.some(m => m.thread_id === tid && m.role === 'user' && ['pending','working','awaiting_reply'].includes(m.turn_status))
      || s.interactions.some(i => i.thread_id === tid && (i.status === 'pending' || (i.status === 'resolved' && !i.acknowledged_by_gemini)));
  }
  update() {
    this.reindex();
    for (const run of visibleAndParked(this.state)) this.pin(run);
    void this.store.save();
  }
  pin(run) {
    if (!run) return;
    const route = this.forThread(run.thread_id);
    if (route.target) run.approval_target = route.target;
    else if (this.scoped) delete run.approval_target;
  }

  add({ id = 'ch_' + randomBytes(6).toString('hex'), title, threadId }) {
    if (!CHANNEL.test(id) || this.byId.has(id) || this.state.retiredChannels?.includes(id)
        || this.agentTag.toLowerCase() === ('[CWEB-GM-' + id + ']').toLowerCase()) fail('INVALID_CHANNEL_ID');
    if (this.byId.size >= 128) fail('CHANNEL_LIMIT');
    if (threadId) {
      if (threadId === 'main' || threadId.startsWith('cweb_') || !this.state.threads.some(t => t.id === threadId)) fail('INVALID_THREAD');
    } else threadId = this.store.createThread(title || id, { persist: false }).id;
    if (this.byThread.has(threadId) || this.busy(threadId)) fail('CHANNEL_BUSY');
    (this.state.channels ||= []).push({ id, threadId });
    this.update();
    return this.byId.get(id);
  }

  // Never let an expired or misspelled identifier fall through to a broad poll.
  resolvePull(args) {
    const { channel_id: id, channel_name: name, thread_id: tid } = args;
    if (tid != null && (typeof tid !== 'string' || !/^[\w-]{1,80}$/.test(tid))) fail('INVALID_THREAD_ID');
    if (id === undefined) {
      if (name !== undefined || CHANNEL.test(this.forThread(tid).id)) fail('CHANNEL_ID_REQUIRED');
      return { lane: this.forThread(tid).id, threadId: tid || null };
    }
    if (typeof id !== 'string' || !CHANNEL.test(id)) fail('INVALID_CHANNEL_ID');
    let r = this.byId.get(id);
    if (!r) {
      if (tid || typeof name !== 'string' || !name.trim() || name.length > 80) fail('UNKNOWN_CHANNEL');
      r = this.add({ id, title: name.trim() });
    }
    if (r.paused || (tid && tid !== r.threadId)) fail('CHANNEL_MISMATCH');
    const firstPull = !r.connectedAt;
    if (firstPull) {
      const row = this.state.channels.find(c => c.id === id);
      r.connectedAt = row.connectedAt = new Date().toISOString();
      void this.store.save();
    }
    return { lane: id, threadId: r.threadId, changed: firstPull };
  }

  retire(tid) {
    const r = this.byThread.get(tid);
    if (!r || r.id === 'agent') return;
    this.state.channels = this.state.channels.filter(c => c.id !== r.id);
    (this.state.retiredChannels ||= []).push(r.id);
    if (this.state.channelPaths) delete this.state.channelPaths[r.id];
    if (this.state.channelTabTitles) delete this.state.channelTabTitles[r.id];
    this.reindex();
  }

  downgrade(tid) {
    const clean = String(tid || '').trim();
    const r = this.byThread.get(clean);
    if (!r || !CHANNEL.test(r.id) || r.paused) fail('INVALID_THREAD');
    if (this.busy(clean)) fail('CHANNEL_BUSY');
    this.retire(clean);
    this.update();
    return this.byId.get(SHARED);
  }

  bind(id, path, { automatic = false, title = '' } = {}) {
    const r = this.byId.get(id);
    const target = targetOf(path);
    if (!r || r.paused || !target) fail('INVALID_CONVERSATION');
    const cleanTitle = String(title || '').trim().slice(0, 100);
    if (r.target === target) {
      if (cleanTitle && cleanTitle !== this.state.channelTabTitles?.[id]) {
        (this.state.channelTabTitles ||= {})[id] = cleanTitle;
        this.update();
      }
      return;
    }
    if (automatic && r.target) fail('CONVERSATION_ALREADY_BOUND');
    if (!automatic && r.target && this.state.threads.some(t => this.forThread(t.id) === r && this.busy(t.id))) fail('CHANNEL_BUSY');
    if (this.ownerOf(path)) fail('DUPLICATE_CONVERSATION');
    (this.state.channelPaths ||= {})[id] = path;
    if (cleanTitle) (this.state.channelTabTitles ||= {})[id] = cleanTitle;
    else if (this.state.channelTabTitles) delete this.state.channelTabTitles[id];
    this.update();
  }

  learn(run, card) {
    const { provider, thread, turn } = card?.binding || {};
    const s = this.state;
    const r = this.forThread(thread);
    if (provider !== 'gemini' || !run || run.thread_id !== thread || run.turn_id !== turn || s.runs[thread] !== run
        || !card.id || !card.data?.allow || !card.data?.deny || !card.target || targetOf(card.verifiedPath) !== card.target
        || !s.messages.some(m => m.role === 'user' && m.thread_id === thread && m.turn_id === turn && m.picked_up_at
          && m.turn_status === 'working' && !m.stopped_at && !m.replied_at && !m.covered_by_turn_id)) return false;
    try { this.bind(r.id, card.verifiedPath, { automatic: true }); } catch { return false; }
    return true;
  }
}

// Discovery reads only page metadata through the non-waking local endpoint.
// Re-list on selection and compare the opaque target. No client URL is accepted.
export async function listGeminiTabs(config, fetchImpl = fetch) {
  const port = Number(config.cloudBrowserRawCdpPort ?? process.env.CWEB_CLOUD_BROWSER_RAW_CDP_PORT ?? 19223);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('BROWSER_UNAVAILABLE');
  let tabs;
  try {
    const res = await fetchImpl('http://127.0.0.1:' + port + '/json/list', { redirect: 'error', signal: AbortSignal.timeout(2500) });
    if (res.ok) tabs = await res.json();
  } catch {}
  if (!Array.isArray(tabs)) fail('BROWSER_UNAVAILABLE');
  const pages = new Map();
  for (const tab of tabs) {
    if (tab?.type !== 'page' || !/^[\w-]{8,128}$/.test(tab.id) || !approvalSite('gemini', tab.url)) continue;
    const path = new URL(tab.url).pathname;
    if (!pathUrl(path) || pathUrl(path) !== tab.url) continue;
    const target = targetOf(path);
    pages.set(target, { target, path, title: String(tab.title || 'Gemini').slice(0, 100) });
  }
  return [...pages.values()];
}
