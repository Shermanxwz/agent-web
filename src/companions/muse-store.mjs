import { MAX_COMPANION_ATTACHMENTS } from './constants.mjs';
import { pruneCompanionFiles } from './file-maintenance.mjs';
import { acceptsSteering, appendSteering, recordPickup, saveTurnRun, finishTurn, isFinalReply, pruneParked, sweepStaleRuns, expireMissingReceipts, reconcileTurns, statusForTurn, turnRun } from './turn-state.mjs';
import { markApproval } from './approval.mjs';
import { stoppedTurn } from './turn-control.mjs';
import { companionResultUrl } from './result-media.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { chronologicalCompanionMessages, moveUpdatedCompanionReplyToTail } from '../../public/companion-timeline.js';

import {
  MAX_HOLD_QUEUE_PER_THREAD,
  collectHoldQueueMediaNames,
  createHoldQueueItem,
  isNativeApprovalHintText,
  normalizeHoldQueueMap,
} from './constants.mjs';

export const SAFE_THREAD_ID = /^[A-Za-z0-9_-]{1,80}$/;
export const SAFE_MEDIA_NAME = /^[A-Za-z0-9._-]{1,160}$/;

const MAX_MESSAGES_PER_THREAD = 600;
const MAX_INTERACTIONS = 400;
const DEFAULT_MEDIA_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

function nowIso() {
  return new Date().toISOString();
}

function createInitialState() {
  const now = nowIso();
  return {
    version: 1,
    doorbellSeq: 0,
    profile: {
      name: 'Muse',
      handle: 'muse.ai',
      subtitle: 'Meta Muse 官方合规通道',
      statusNote: '',
      updatedAt: now,
    },
    threads: [
      {
        id: 'main',
        title: '主对话',
        createdAt: now,
        updatedAt: now,
        unreadCount: 0,
        unreadProactiveCount: 0,
      },
    ],
    messages: [],
    runs: {},
    holdQueue: {},
    interactions: [],
    usage: null,
    liveness: { lastPollAt: null, lastMcpActivityAt: null },
  };
}

export class MuseStore {
  constructor({ stateDir }) {
    this.stateDir = path.resolve(stateDir);
    this.statePath = path.join(this.stateDir, 'state.json');
    this.mediaDir = path.join(this.stateDir, 'media');
    this.state = createInitialState();
    this._writeQueue = Promise.resolve();
    this._lastLivenessSaveAt = 0;
  }

  async init() {
    await fsp.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.mediaDir, { recursive: true, mode: 0o700 });
    try {
      const raw = await fsp.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const base = createInitialState();
        this.state = {
          ...base,
          ...parsed,
          doorbellSeq: Number.isSafeInteger(Number(parsed.doorbellSeq)) && Number(parsed.doorbellSeq) >= 0
            ? Number(parsed.doorbellSeq)
            : 0,
          profile: { ...base.profile, ...(parsed.profile || {}) },
          threads: Array.isArray(parsed.threads) && parsed.threads.length ? parsed.threads : base.threads,
          messages: Array.isArray(parsed.messages) ? parsed.messages : [],
          runs: parsed.runs && typeof parsed.runs === 'object' ? parsed.runs : {},
          holdQueue: normalizeHoldQueueMap(parsed.holdQueue),
          interactions: Array.isArray(parsed.interactions) ? parsed.interactions : [],
          usage: parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : null,
          liveness: {
            lastPollAt: typeof parsed.liveness?.lastPollAt === 'string' ? parsed.liveness.lastPollAt : null,
            lastMcpActivityAt: typeof parsed.liveness?.lastMcpActivityAt === 'string' ? parsed.liveness.lastMcpActivityAt : null,
          },
        };
        if (!this.state.threads.some((t) => t.id === 'main')) {
          this.state.threads.unshift(base.threads[0]);
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        const backup = `${this.statePath}.corrupt-${Date.now()}`;
        try { await fsp.rename(this.statePath, backup); } catch {}
      }
      await this.save();
    }
    if (reconcileTurns(this.state, 'muse', { startup: true }).length) await this.save();
  }

  expireStaleWorking(options) {
    return expireMissingReceipts(this, 'muse', options);
  }

  save() {
    pruneParked(this.state);
    const payload = JSON.stringify(this.state, null, 2);
    this._writeQueue = this._writeQueue.then(async () => {
      const tmp = `${this.statePath}.tmp.${process.pid}.${Date.now()}`;
      await fsp.writeFile(tmp, payload, { mode: 0o600 });
      await fsp.rename(tmp, this.statePath);
      this.writeFailed = false;
    }).catch(err => {
      this.writeFailed = true;
      console.error('[muse-store] Cannot persist state:', err.code || 'WRITE_FAILED');
    });
    return this._writeQueue;
  }

  async flush({ verify = false } = {}) {
    await this._writeQueue;
    if (verify && this.writeFailed) throw new Error('STATE_WRITE_FAILED');
  }

  getDoorbellSeq() {
    return this.state.doorbellSeq;
  }

  bumpDoorbellSeq() {
    this.state.doorbellSeq += 1;
    this.save();
    return this.state.doorbellSeq;
  }

  getLiveness() {
    const lv = this.state.liveness || {};
    return {
      lastPollAt: typeof lv.lastPollAt === 'string' ? lv.lastPollAt : null,
      lastMcpActivityAt: typeof lv.lastMcpActivityAt === 'string' ? lv.lastMcpActivityAt : null,
    };
  }

  updateLiveness({ lastPollAt, lastMcpActivityAt } = {}) {
    if (!this.state.liveness || typeof this.state.liveness !== 'object') {
      this.state.liveness = { lastPollAt: null, lastMcpActivityAt: null };
    }
    let changed = false;
    if (typeof lastPollAt === 'string' && lastPollAt !== this.state.liveness.lastPollAt) {
      this.state.liveness.lastPollAt = lastPollAt;
      changed = true;
    }
    if (typeof lastMcpActivityAt === 'string' && lastMcpActivityAt !== this.state.liveness.lastMcpActivityAt) {
      this.state.liveness.lastMcpActivityAt = lastMcpActivityAt;
      changed = true;
    }
    const now = Date.now();
    if (changed && now - this._lastLivenessSaveAt >= 20_000) {
      this._lastLivenessSaveAt = now;
      this.save();
    }
  }

  getProfile() {
    return { ...this.state.profile };
  }

  updateProfile({ name, handle, subtitle, statusNote } = {}) {
    const p = this.state.profile;
    if (typeof name === 'string' && name.trim()) p.name = name.trim().slice(0, 80);
    if (typeof handle === 'string') p.handle = handle.trim().slice(0, 80);
    if (typeof subtitle === 'string') p.subtitle = subtitle.trim().slice(0, 140);
    if (typeof statusNote === 'string') p.statusNote = statusNote.trim().slice(0, 240);
    p.updatedAt = nowIso();
    this.save();
    return this.getProfile();
  }

  getUsage() {
    const u = this.state.usage;
    if (!u || typeof u !== 'object') return null;
    const resetsMs = u.weekly_resets_at ? Date.parse(u.weekly_resets_at) : NaN;
    const resetPassed = Number.isFinite(resetsMs) ? Date.now() >= resetsMs : false;
    return {
      ...u,
      reset_passed: resetPassed,
    };
  }

  updateUsage(input = {}) {
    const now = nowIso();
    const toPct = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(Math.min(100, Math.max(0, n)) * 100) / 100 : null;
    };
    const toIsoOrNull = (v) => {
      const s = String(v || '').trim();
      if (!s) return null;
      const ms = Date.parse(s);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    };
    let usedPct = toPct(input.weekly_used_percent);
    let remPct = toPct(input.weekly_remaining_percent);
    if (usedPct !== null && remPct === null) remPct = Math.round((100 - usedPct) * 100) / 100;
    else if (remPct !== null && usedPct === null) usedPct = Math.round((100 - remPct) * 100) / 100;

    const prev = this.state.usage || {};
    const hasSub = typeof input.has_subscription === 'boolean'
      ? input.has_subscription
      : Boolean(prev.has_subscription);
    const planName = String(input.plan_name || '').trim().slice(0, 80)
      || prev.plan_name
      || (hasSub ? 'Muse' : 'Free');
    const weeklyResetsAt = input.weekly_resets_at !== undefined
      ? toIsoOrNull(input.weekly_resets_at)
      : (prev.weekly_resets_at || null);
    const addUsedPct = input.additional_tokens_used_percent !== undefined
      ? toPct(input.additional_tokens_used_percent)
      : (prev.additional_tokens_used_percent ?? null);
    const addLeft = input.additional_tokens_left !== undefined
      ? (String(input.additional_tokens_left || '').trim().slice(0, 60) || null)
      : (prev.additional_tokens_left || null);
    const addExpires = input.additional_tokens_expires !== undefined
      ? (String(input.additional_tokens_expires || '').trim().slice(0, 60) || null)
      : (prev.additional_tokens_expires || null);
    const measuredAt = toIsoOrNull(input.measured_at) || now;
    const source = String(input.source || '').trim().slice(0, 80) || 'subscription-status';
    const note = input.note !== undefined
      ? (String(input.note || '').trim().slice(0, 240) || null)
      : (prev.note || null);

    this.state.usage = {
      has_subscription: hasSub,
      plan_name: planName,
      weekly_used_percent: usedPct,
      weekly_remaining_percent: remPct,
      weekly_resets_at: weeklyResetsAt,
      additional_tokens_used_percent: addUsedPct,
      additional_tokens_left: addLeft,
      additional_tokens_expires: addExpires,
      measured_at: measuredAt,
      reported_at: now,
      source,
      note,
    };
    this.save();
    return this.getUsage();
  }

  ensureThread(threadId = 'main', title = '') {
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    let thread = this.state.threads.find((t) => t.id === tid);
    if (!thread) {
      const now = nowIso();
      thread = {
        id: tid,
        title: String(title || '').trim().slice(0, 120) || (tid === 'main' ? '主对话' : tid),
        createdAt: now,
        updatedAt: now,
        unreadCount: 0,
        unreadProactiveCount: 0,
      };
      this.state.threads.push(thread);
      this.save();
    }
    return thread;
  }

  createThread(title = '') {
    const now = nowIso();
    const id = `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const thread = {
      id,
      title: String(title || '').trim().slice(0, 120) || '新对话',
      createdAt: now,
      updatedAt: now,
      unreadCount: 0,
      unreadProactiveCount: 0,
    };
    this.state.threads.unshift(thread);
    this.save();
    return thread;
  }

  renameThread(threadId, title) {
    const thread = this.state.threads.find((t) => t.id === threadId);
    if (!thread) return null;
    const clean = String(title || '').trim().slice(0, 120);
    if (clean) {
      thread.title = clean;
      thread.updatedAt = nowIso();
      this.save();
    }
    return thread;
  }

  deleteThread(threadId) {
    if (!threadId || threadId === 'main') return false;
    const idx = this.state.threads.findIndex((t) => t.id === threadId);
    if (idx === -1) return false;
    this.state.threads.splice(idx, 1);
    const candidateMedia = new Set();
    for (const m of this.state.messages) {
      if (m.thread_id === threadId) {
        for (const a of m.attachments || []) if (a?.stored_name && SAFE_MEDIA_NAME.test(a.stored_name)) candidateMedia.add(a.stored_name);
      }
    }
    for (const name of collectHoldQueueMediaNames(this.state.holdQueue, threadId)) candidateMedia.add(name);
    this.state.messages = this.state.messages.filter((m) => m.thread_id !== threadId);
    this.state.interactions = this.state.interactions.filter((i) => i.thread_id !== threadId);
    delete this.state.runs[threadId];
    if (this.state.holdQueue) delete this.state.holdQueue[threadId];
    if (candidateMedia.size > 0) {
      const stillRef = new Set();
      for (const m of this.state.messages) {
        for (const a of m.attachments || []) if (a?.stored_name) stillRef.add(a.stored_name);
      }
      for (const name of collectHoldQueueMediaNames(this.state.holdQueue)) stillRef.add(name);
      for (const name of candidateMedia) {
        if (stillRef.has(name)) continue;
        try {
          const st = fs.lstatSync(path.join(this.mediaDir, name));
          if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1) fs.rmSync(path.join(this.mediaDir, name), { force: true });
        } catch {}
      }
    }
    this.save();
    return true;
  }

  markThreadRead(threadId) {
    const thread = this.state.threads.find((t) => t.id === threadId);
    if (!thread) return false;
    if ((thread.unreadCount || 0) === 0 && (thread.unreadProactiveCount || 0) === 0) return false;
    thread.unreadCount = 0;
    thread.unreadProactiveCount = 0;
    this.save();
    return true;
  }

  getHoldQueue(threadId = 'main') {
    const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const list = this.state.holdQueue?.[cleanId];
    return Array.isArray(list) ? list.map((item) => ({ ...item, attachments: [...(item.attachments || [])] })) : [];
  }

  getAllHoldQueues() {
    const out = {};
    for (const [tid, list] of Object.entries(this.state.holdQueue || {})) {
      if (Array.isArray(list) && list.length) {
        out[tid] = list.map((item) => ({ ...item, attachments: [...(item.attachments || [])] }));
      }
    }
    return out;
  }

  enqueueHoldMessage({ threadId = 'main', text = '', attachments = [], id = '' } = {}) {
    const thread = this.ensureThread(threadId);
    const item = createHoldQueueItem({ threadId: thread.id, text, attachments, id });
    if (!item.text && !item.attachments.length) return { item: null, queue: this.getHoldQueue(thread.id) };
    if (!this.state.holdQueue || typeof this.state.holdQueue !== 'object') this.state.holdQueue = {};
    const list = Array.isArray(this.state.holdQueue[thread.id]) ? this.state.holdQueue[thread.id] : [];
    const existing = list.find((it) => it.id === item.id);
    if (existing) return { item: { ...existing, attachments: [...(existing.attachments || [])] }, queue: this.getHoldQueue(thread.id) };
    list.push(item);
    if (list.length > MAX_HOLD_QUEUE_PER_THREAD) list.splice(0, list.length - MAX_HOLD_QUEUE_PER_THREAD);
    this.state.holdQueue[thread.id] = list;
    this.save();
    return { item: { ...item, attachments: [...item.attachments] }, queue: this.getHoldQueue(thread.id) };
  }

  removeHoldMessage(threadId = 'main', id = '') {
    const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const list = this.state.holdQueue?.[cleanId];
    if (!Array.isArray(list) || !list.length) return { removed: [], queue: [] };
    const target = String(id || '').trim();
    let removed = [];
    if (!target) {
      removed = list.slice();
      delete this.state.holdQueue[cleanId];
    } else {
      const idx = list.findIndex((it) => it.id === target);
      if (idx === -1) return { removed: [], queue: this.getHoldQueue(cleanId) };
      removed = list.splice(idx, 1);
      if (!list.length) delete this.state.holdQueue[cleanId];
    }
    this.save();
    return {
      removed: removed.map((it) => ({ ...it, attachments: [...(it.attachments || [])] })),
      queue: this.getHoldQueue(cleanId),
    };
  }

  shiftHoldMessage(threadId = 'main') {
    const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const list = this.state.holdQueue?.[cleanId];
    if (!Array.isArray(list) || !list.length) return { item: null, queue: [] };
    const [item] = list.splice(0, 1);
    if (!list.length) delete this.state.holdQueue[cleanId];
    this.save();
    return {
      item: item ? { ...item, attachments: [...(item.attachments || [])] } : null,
      queue: this.getHoldQueue(cleanId),
    };
  }

  unshiftHoldMessage(threadId = 'main', item) {
    // A failed async send may return after the owner has deleted the entire topic.
    if (!this.state.threads.some(t => t.id === threadId)) return [];
    if (!item || (!item.text && !(item.attachments || []).length)) return this.getHoldQueue(threadId);
    const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    if (!this.state.holdQueue || typeof this.state.holdQueue !== 'object') this.state.holdQueue = {};
    const list = Array.isArray(this.state.holdQueue[cleanId]) ? this.state.holdQueue[cleanId] : [];
    if (!list.some((it) => it.id === item.id)) {
      list.unshift({ ...item, thread_id: cleanId, attachments: [...(item.attachments || [])] });
      if (list.length > MAX_HOLD_QUEUE_PER_THREAD) list.length = MAX_HOLD_QUEUE_PER_THREAD;
      this.state.holdQueue[cleanId] = list;
      this.save();
    }
    return this.getHoldQueue(cleanId);
  }

  listThreads({ includeInternal = false } = {}) {
    return this.state.threads
      .filter((t) => includeInternal || !/^cweb_/i.test(String(t?.id || '')))
      .map((t) => {
        const threadMsgs = this.state.messages.filter((m) => m.thread_id === t.id);
        const last = threadMsgs[threadMsgs.length - 1] || null;
        const pendingInteractions = this.state.interactions.filter(
          (i) => i.thread_id === t.id && i.status === 'pending'
        ).length;
        const pendingUserTurns = threadMsgs.filter(
          (m) => m.role === 'user' && m.turn_status === 'pending'
        ).length;
        return {
          ...t,
          messageCount: threadMsgs.length,
          pendingInteractions,
          pendingUserTurns,
          activeRun: this.state.runs[t.id] || null,
          lastPreview: last ? String(last.content || '').slice(0, 120) : '',
          lastRole: last?.role || null,
        };
      })
      .sort((a, b) => {
        if (a.id === 'main') return -1;
        if (b.id === 'main') return 1;
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });
  }

  _trimThreadMessages(threadId) {
    const threadMsgs = this.state.messages.filter((m) => m.thread_id === threadId);
    if (threadMsgs.length <= MAX_MESSAGES_PER_THREAD) return;
    const dropIds = new Set(chronologicalCompanionMessages(threadMsgs)
      .slice(0, threadMsgs.length - MAX_MESSAGES_PER_THREAD).map((m) => m.id));
    this.state.messages = this.state.messages.filter((m) => !dropIds.has(m.id));
  }

  addUserMessage({ threadId = 'main', boundSteer = false, text = '', attachments = [], replyTo = null, taskId = '', origin = 'owner', sender = '' }) {
    const defaultTitle = threadId === 'worker' ? 'AI 协作 / Worker' : '';
    const thread = this.ensureThread(threadId, defaultTitle);
    const now = nowIso();
    const seq = this.bumpDoorbellSeq();
    const turnId = `turn_muse_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const cleanTaskId = String(taskId || '').trim().slice(0, 80);
    const cleanOrigin = origin === 'mcp_worker' ? 'mcp_worker' : 'owner';
    const cleanSender = String(sender || '').trim().slice(0, 80);
    const cleanAttachments = Array.isArray(attachments)
      ? attachments.slice(0, MAX_COMPANION_ATTACHMENTS).map((a) => ({
          name: String(a?.name || 'file').slice(0, 160),
          stored_name: SAFE_MEDIA_NAME.test(String(a?.stored_name || '')) ? String(a.stored_name) : '',
          mime: String(a?.mime || 'application/octet-stream').slice(0, 120),
          size: Number(a?.size) || 0,
        })).filter((a) => a.stored_name)
      : [];
    const msg = {
      id: `msg_muse_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      thread_id: thread.id,
      turn_id: turnId,
      ...(cleanTaskId ? { task_id: cleanTaskId } : {}),
      ...(cleanOrigin !== 'owner' ? { origin: cleanOrigin } : {}),
      ...(cleanSender ? { sender: cleanSender } : {}),
      role: 'user',
      content: String(text || '').trim(),
      attachments: cleanAttachments,
      reply_to: replyTo && typeof replyTo === 'object' ? {
        id: String(replyTo.id || '').slice(0, 80),
        preview: String(replyTo.preview || '').slice(0, 160),
      } : null,
      created_at: now,
      doorbell_seq: seq,
      turn_status: boundSteer ? 'steered' : 'pending',
      picked_up_at: null,
      replied_at: null,
    };
    this.state.messages.push(msg);
    thread.updatedAt = now;
    if (thread.id !== 'main' && thread.id !== 'worker' && (!thread.title || thread.title === '新对话') && msg.content) {
      thread.title = msg.content.replace(/\s+/g, ' ').slice(0, 36);
    }
    const activeRun = this.state.runs[thread.id];
    if (acceptsSteering(activeRun)) {
      appendSteering(activeRun, msg);
    } else {
      this.state.runs[thread.id] = {
        turn_id: turnId,
        thread_id: thread.id,
        status: 'waiting_hook',
        phase: '等待 Muse Hook 唤醒…',
        started_at: now,
        updated_at: now,
        steps: [{ text: '已触发门铃，等待 Muse Hook 唤醒', at: now }],
      };
    }
    this._trimThreadMessages(thread.id);
    this.save();
    return msg;
  }

  findUserMessageByTaskId(taskId) {
    const clean = String(taskId || '').trim();
    if (!clean) return null;
    for (let i = this.state.messages.length - 1; i >= 0; i -= 1) {
      const m = this.state.messages[i];
      if (m.role === 'user' && m.task_id === clean) return m;
    }
    return null;
  }

  getTaskSnapshot({ turnId = '', taskId = '', threadId = '' } = {}) {
    const cleanTurn = String(turnId || '').trim();
    const cleanTask = String(taskId || '').trim();
    const cleanThread = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : '';
    let userMsg = null;
    for (let i = this.state.messages.length - 1; i >= 0; i -= 1) {
      const m = this.state.messages[i];
      if (m.role !== 'user') continue;
      if (cleanThread && m.thread_id !== cleanThread) continue;
      if (cleanTurn && m.turn_id === cleanTurn) { userMsg = m; break; }
      if (!cleanTurn && cleanTask && m.task_id === cleanTask) { userMsg = m; break; }
    }
    if (!userMsg) {
      return { found: false, status: 'not_found', turn_id: cleanTurn || null, task_id: cleanTask || null };
    }
    const tid = userMsg.thread_id;
    const assistants = this.state.messages.filter(
      (m) => m.role === 'assistant' && m.thread_id === tid && m.turn_id === (userMsg.covered_by_turn_id || userMsg.turn_id)
    );
    const finalMsg = assistants.findLast(isFinalReply) || null;
    const draftMsg = !finalMsg ? (assistants[assistants.length - 1] || null) : null;
    const pendingInteraction = this.state.interactions.find(
      (item) => item.thread_id === tid && item.status === 'pending' && (!item.turn_id || item.turn_id === userMsg.turn_id)
    ) || null;
    const activeRun = turnRun(this.state, tid, userMsg.turn_id);
    let status = 'queued';
    if (stoppedTurn(userMsg)) status = userMsg.turn_status;
    else if (finalMsg) status = 'completed';
    else if (['expired', 'unconfirmed', 'replied'].includes(userMsg.turn_status)) status = 'unconfirmed';
    else if (['failed', 'awaiting_reply'].includes(userMsg.turn_status)) status = userMsg.turn_status;
    else if (pendingInteraction) status = 'needs_approval';
    else if (userMsg.turn_status === 'working' || activeRun?.status === 'running') status = 'running';
    return {
      found: true,
      status,
      thread_id: tid,
      turn_id: userMsg.turn_id,
      ...(userMsg.covered_by_turn_id ? { covered_by_turn_id: userMsg.covered_by_turn_id } : {}),
      ...(userMsg.failure_reason ? { failure_reason: userMsg.failure_reason } : {}),
      ...(userMsg.progress ? { progress: userMsg.progress } : {}),
      task_id: userMsg.task_id || null,
      created_at: userMsg.created_at,
      picked_up_at: userMsg.picked_up_at || null,
      replied_at: finalMsg?.updated_at || userMsg.replied_at || null,
      reply: finalMsg ? finalMsg.content : null,
      draft: draftMsg ? draftMsg.content : null,
      links: finalMsg?.links || [],
      media: finalMsg?.media || [],
      followups: finalMsg?.followups || [],
      interaction: pendingInteraction,
      run: activeRun,
    };
  }

  getMessageById(messageId) {
    return this.state.messages.find((m) => m.id === messageId) || null;
  }

  getMessages(threadId = 'main', limit = 120) {
    const cap = Math.max(1, Math.min(Number(limit) || 120, 400));
    const list = this.state.messages.filter((m) => m.thread_id === threadId);
    return chronologicalCompanionMessages(list).slice(-cap);
  }

  requeueMessage(messageId) {
    const msg = this.getMessageById(messageId);
    if (!msg || msg.role !== 'user' || !['pending', 'expired'].includes(msg.turn_status)) return null;
    const now = nowIso();
    const seq = this.bumpDoorbellSeq();
    msg.doorbell_seq = seq;
    msg.turn_status = 'pending';
    msg.picked_up_at = null;
    msg.progress = { started_at: now };
    saveTurnRun(this.state, {
      turn_id: msg.turn_id,
      thread_id: msg.thread_id,
      status: 'waiting_hook',
      phase: '已重新触发门铃，等待 Muse 响应…',
      started_at: now,
      updated_at: now,
      steps: [{ text: '已重新触发门铃，等待 Muse 响应', at: now }],
    });
    this.save();
    return msg;
  }

  getPendingItems({ afterSeq = 0, threadId = null, markPickedUp = true } = {}) {
    const minSeq = Number.isSafeInteger(Number(afterSeq)) ? Number(afterSeq) : 0;
    const now = nowIso();

    // Silence does not release a turn that Muse already picked up.
    const pendingMessages = this.state.messages.filter((m) => {
      if (m.role !== 'user' || m.turn_status !== 'pending') return false;
      if (threadId && m.thread_id !== threadId) return false;
      return minSeq <= 0 || (Number(m.doorbell_seq) || 0) > minSeq;
    });

    const pendingInteractionResponses = this.state.interactions.filter((item) => {
      if (item.status !== 'resolved') return false;
      if (threadId && item.thread_id !== threadId) return false;
      if (item.acknowledged_by_muse) return false;
      if (minSeq > 0) return (Number(item.response_doorbell_seq) || 0) > minSeq;
      return true;
    });

    if (markPickedUp && (pendingMessages.length || pendingInteractionResponses.length)) {
      for (const m of pendingMessages) {
        m.turn_status = 'working';
        m.picked_up_at = now;
        const run = recordPickup(this.state, 'muse', m, now);
        if (run && run.turn_id === m.turn_id && run.status === 'waiting_hook') {
          run.status = 'running';
          run.phase = 'Muse 已接单';
          run.updated_at = now;
          run.steps.push({ text: '已收到 Muse 接单回执', at: now });
        }
      }
      for (const item of pendingInteractionResponses) {
        item.acknowledged_by_muse = true;
        item.acknowledged_at = now;
      }
      this.save();
    }

    return {
      doorbell_seq: this.state.doorbellSeq,
      messages: pendingMessages,
      interaction_responses: pendingInteractionResponses,
    };
  }

  countPending() {
    const pendingMessages = this.state.messages.filter(
      (m) => m.role === 'user' && m.turn_status === 'pending'
    ).length;
    const pendingResponses = this.state.interactions.filter(
      (i) => i.status === 'resolved' && !i.acknowledged_by_muse
    ).length;
    return pendingMessages + pendingResponses;
  }

  updateRunStatus({ threadId = 'main', turnId = '', status = 'running', phase = '', detail = '', approvalHint = false, approvalId, approvalUrl, draft }) {
    const thread = this.ensureThread(threadId);
    const now = nowIso();
    const existing = turnId ? turnRun(this.state, thread.id, turnId) : this.state.runs[thread.id];
    const resolvedTurnId = String(turnId || existing?.turn_id || `turn_muse_${Date.now().toString(36)}`);
    const userMsg = this.state.messages.find((m) => m.role === 'user' && m.thread_id === thread.id && m.turn_id === resolvedTurnId);
    if (userMsg?.turn_status === 'replied') return null;
    const nextStatus = ['running', 'waiting_input', 'completed', 'error'].includes(status) ? status : 'running';
    const sameTurn = existing?.turn_id === resolvedTurnId;
    const stepText = String(detail || phase || '').trim().slice(0, 240);
    const steps = sameTurn && Array.isArray(existing.steps)
      ? existing.steps.slice(-24)
      : [];
    if (stepText && steps[steps.length - 1]?.text !== stepText) {
      steps.push({ text: stepText, at: now });
    }
    const resolvedPhase = String(phase || detail || (sameTurn ? existing.phase : '') || 'Muse 已回传状态').trim().slice(0, 160);
    const run = {
      turn_id: resolvedTurnId,
      thread_id: thread.id,
      status: nextStatus,
      phase: resolvedPhase,
      approval_hint: (nextStatus === 'running' || nextStatus === 'waiting_input')
        && (Boolean(approvalHint) || isNativeApprovalHintText(resolvedPhase) || isNativeApprovalHintText(stepText)),
      started_at: sameTurn ? existing.started_at : userMsg?.picked_up_at || now,
      updated_at: now,
      ...(sameTurn && Array.isArray(existing.steered_turn_ids) && existing.steered_turn_ids.length
        ? { steered_turn_ids: [...existing.steered_turn_ids] }
        : {}),
      steps,
    };
    markApproval(run, existing, 'muse', { approvalId, approvalUrl });
    statusForTurn(this.state, 'muse', run, draft);
    this.save();
    return run;
  }

  postAssistantReply({
    threadId = 'main',
    turnId = '',
    content = '',
    final = true,
    coveredTurnIds = [],
    proactive = false,
    sourceLabel = '',
    links = [],
    followups = [],
    media = [],
  }) {
    const thread = this.ensureThread(threadId);
    const now = nowIso();
    const cleanContent = String(content || '').trim();
    const cleanTurnId = String(turnId || (!proactive && this.state.runs[thread.id]?.turn_id) || '').trim();
    const cleanLinks = Array.isArray(links)
      ? links.slice(0, 12).map((l) => ({
          label: String(l?.label || l?.title || l?.url || '').trim().slice(0, 100),
          url: companionResultUrl(l?.url),
        })).filter((l) => Boolean(l.url))
      : [];
    const cleanFollowups = Array.isArray(followups)
      ? followups.slice(0, 6).map((f) => (
          typeof f === 'string'
            ? f.trim().slice(0, 120)
            : String(f?.label || f?.prompt || '').trim().slice(0, 120)
        )).filter(Boolean)
      : [];
    const cleanMedia = Array.isArray(media)
      ? media.slice(0, 8).map((m) => ({
          kind: ['image', 'video', 'file'].includes(String(m?.kind || '').toLowerCase())
            ? String(m.kind).toLowerCase()
            : 'image',
          url: companionResultUrl(m?.url),
          caption: String(m?.caption || m?.alt || m?.title || '').trim().slice(0, 200),
        })).filter((m) => Boolean(m.url))
      : [];

    let msg = null;
    if (cleanTurnId && !proactive) {
      msg = this.state.messages.find(
        (m) => m.thread_id === thread.id && m.role === 'assistant' && m.turn_id === cleanTurnId
      ) || null;
    }

    if (msg && msg.final !== false && !final) return msg;

    if (msg) {
      msg.content = cleanContent;
      msg.final = Boolean(final);
      msg.updated_at = now;
      if (cleanLinks.length) msg.links = cleanLinks;
      msg.followups = cleanFollowups;
      if (cleanMedia.length) msg.media = cleanMedia;
      if (sourceLabel) msg.source_label = String(sourceLabel).trim().slice(0, 60);
      moveUpdatedCompanionReplyToTail(this.state.messages, msg);
    } else {
      msg = {
        id: `msg_muse_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
        thread_id: thread.id,
        turn_id: cleanTurnId || `proactive_muse_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        role: 'assistant',
        content: cleanContent,
        final: Boolean(final),
        proactive: Boolean(proactive),
        source_label: String(sourceLabel || '').trim().slice(0, 60),
        links: cleanLinks,
        followups: cleanFollowups,
        media: cleanMedia,
        created_at: now,
        updated_at: now,
      };
      this.state.messages.push(msg);
      thread.unreadCount = (thread.unreadCount || 0) + 1;
      if (proactive) {
        thread.unreadProactiveCount = (thread.unreadProactiveCount || 0) + 1;
      }
    }

    thread.updatedAt = now;

    if (final) {
      delete msg.turn_status;
      finishTurn(this.state, 'muse', msg, coveredTurnIds);
    } else if (cleanTurnId) {
      this.updateRunStatus({
        threadId: thread.id,
        turnId: cleanTurnId,
        draft: msg,
        status: 'running',
        phase: '已收到回复草稿',
      });
    }

    this._trimThreadMessages(thread.id);
    this.save();
    return msg;
  }

  createInteraction({
    threadId = 'main',
    turnId = '',
    proactive = false,
    interactionId = '',
    kind = 'approval',
    title = '',
    description = '',
    url = '',
    actions = [],
    blocking = true,
  }) {
    const thread = this.ensureThread(threadId);
    const now = nowIso();
    const id = String(interactionId || '').trim() || `int_muse_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const existing = this.state.interactions.find((item) => item.id === id);
    if (existing) return existing;
    const rawKind = String(kind || 'approval').toLowerCase();
    const normKind = ['approval', 'choice', 'takeover', 'actions'].includes(rawKind)
      ? rawKind
      : (rawKind === 'confirm' ? 'approval' : 'approval');
    const cleanActions = Array.isArray(actions)
      ? actions.slice(0, 8).map((a, idx) => {
          const rawTone = String(a?.tone || a?.style || '').toLowerCase();
          const tone = rawTone === 'primary' || rawTone === 'danger' ? rawTone : 'default';
          return {
            id: String(a?.id || `act_${idx}`).trim().slice(0, 64),
            label: String(a?.label || '').trim().slice(0, 60),
            tone,
          };
        }).filter((a) => a.label)
      : [];
    const item = {
      id,
      thread_id: thread.id,
      turn_id: String(turnId || '').trim(),
      ...(proactive ? { proactive: true } : {}),
      kind: normKind,
      blocking: Boolean(blocking),
      title: String(title || '').trim().slice(0, 200) || (normKind === 'takeover' ? '需要人工接管' : '需要你的确认'),
      description: String(description || '').trim().slice(0, 800),
      url: /^https?:\/\//i.test(String(url || '').trim()) ? String(url).trim().slice(0, 1000) : 'https://muse.ai/',
      actions: cleanActions,
      status: 'pending',
      resolution: null,
      response_doorbell_seq: null,
      acknowledged_by_muse: false,
      created_at: now,
      updated_at: now,
    };
    this.state.interactions.push(item);
    if (this.state.interactions.length > MAX_INTERACTIONS) {
      this.state.interactions = this.state.interactions.slice(-MAX_INTERACTIONS);
    }
    if (!proactive && item.turn_id) {
      this.updateRunStatus({ threadId: thread.id, turnId: item.turn_id, status: 'waiting_input', phase: item.title });
    }
    this.save();
    return item;
  }

  resolveInteraction(interactionId, { actionId = '', label = '', note = '', status = 'resolved', resolvedBy = 'owner' } = {}) {
    const item = this.state.interactions.find((i) => i.id === interactionId);
    if (!item || item.status !== 'pending') return item || null;
    const now = nowIso();
    item.status = status === 'expired' ? 'expired' : 'resolved';
    item.updated_at = now;
    item.resolution = {
      action_id: String(actionId || '').trim().slice(0, 64),
      label: String(label || '').trim().slice(0, 80),
      note: String(note || '').trim().slice(0, 500),
      resolved_by: resolvedBy,
      responded_at: now,
    };
    if (resolvedBy === 'owner') {
      item.response_doorbell_seq = this.bumpDoorbellSeq();
      item.acknowledged_by_muse = false;
      const run = turnRun(this.state, item.thread_id, item.turn_id);
      if (run?.status === 'waiting_input') this.updateRunStatus({
        threadId: item.thread_id, turnId: item.turn_id, phase: '已提交选择，等待 Muse 继续',
      });
    } else {
      item.acknowledged_by_muse = true;
    }
    this.save();
    return item;
  }

  getInteractions(threadId = null, { onlyPending = false } = {}) {
    return this.state.interactions.filter((item) => {
      if (threadId && item.thread_id !== threadId) return false;
      if (onlyPending && item.status !== 'pending') return false;
      return true;
    });
  }

  async runMaintenance({
    dryRun = false,
    nowMs = Date.now(),
    mediaRetentionMs = DEFAULT_MEDIA_RETENTION_MS,
    interactionRetentionMs = 7 * 24 * 60 * 60 * 1000,
    terminalInteractionRetentionMs = 30 * 24 * 60 * 60 * 1000,
    staleRunMs = 24 * 60 * 60 * 1000,
    staleTmpMs = 60 * 60 * 1000,
  } = {}) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const toMs = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Date.parse(String(v || '')));
    let expiredInteractions = 0;
    let prunedInteractions = 0;
    let stateMutated = false;
    const expiredIso = new Date(now).toISOString();

    for (const item of this.state.interactions || []) {
      if (item?.status !== 'pending') continue;
      const ts = toMs(item.updated_at || item.created_at);
      if (!Number.isFinite(ts) || (now - ts) <= interactionRetentionMs) continue;
      expiredInteractions += 1;
      if (!dryRun) {
        item.status = 'expired';
        item.updated_at = expiredIso;
        item.acknowledged_by_muse = true;
        item.resolution = {
          action_id: 'timeout_expired',
          label: '已超时过期',
          note: '超过保留期自动关闭',
          resolved_by: 'maintenance',
          responded_at: expiredIso,
        };
        stateMutated = true;
      }
    }

    const staleRunsCleared = sweepStaleRuns(this, 'muse', { now, staleRunMs, dryRun });
    if (staleRunsCleared && !dryRun) stateMutated = true;

    const keptInts = (this.state.interactions || []).filter((it) => {
      if (it?.status !== 'pending') {
        const ts = toMs(it?.updated_at || it?.created_at);
        if (Number.isFinite(ts) && (now - ts) > terminalInteractionRetentionMs) { prunedInteractions += 1; stateMutated = true; return false; }
      }
      return true;
    });
    if (!dryRun && stateMutated) {
      this.state.interactions = keptInts;
      await this.save();
    }
    await this.flush();

    const { mediaRemoved, staleTmpRemoved, bytesSaved, fileErrors } = await pruneCompanionFiles(
      this, { now, mediaRetentionMs, staleTmpMs, dryRun },
    );

    return {
      ok: fileErrors === 0,
      file_errors: fileErrors,
      dryRun,
      mediaRemoved,
      bytesSaved,
      bytes_saved: bytesSaved,
      expiredInteractions,
      expired_interactions: expiredInteractions,
      prunedInteractions,
      pruned_interactions: prunedInteractions,
      staleRunsCleared,
      stale_runs_cleared: staleRunsCleared,
      staleTmpRemoved,
      stale_tmp_removed: staleTmpRemoved,
    };
  }
}
