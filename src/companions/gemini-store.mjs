import { MAX_COMPANION_ATTACHMENTS } from './constants.mjs';
import { pruneCompanionFiles } from './file-maintenance.mjs';
import { acceptsSteering, appendSteering, recordPickup, saveTurnRun, finishTurn, isFinalReply, pruneParked, sweepStaleRuns, reconcileTurns, recordDecision, statusForTurn, turnRun } from './turn-state.mjs';
import { observeProgress } from './progress.mjs';
import { GeminiChannels } from './gemini-channels.mjs';
import { markApproval } from './approval.mjs';
import { stoppedTurn } from './turn-control.mjs';
import { companionResultUrl } from './result-media.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
const MAX_INTERACTIONS = 300;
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
      name: 'Gemini',
      handle: 'gemini.google.com',
      subtitle: 'Google Gemini 网页版通道',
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
    liveness: {
      lastEmailWakeAt: null,
      pendingEmailSentAt: null,
    },
    agentLiveness: {
      lastEmailWakeAt: null,
      pendingEmailSentAt: null,
    },
  };
}

export class GeminiStore {
  constructor({ stateDir, config }) {
    this.stateDir = path.resolve(stateDir);
    this.statePath = path.join(this.stateDir, 'state.json');
    this.mediaDir = path.join(this.stateDir, 'media');
    this.state = createInitialState();
    this.channels = new GeminiChannels(this, config);
    this._writeQueue = Promise.resolve();
  }

  async init({ checkApproval } = {}) {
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
          liveness: {
            lastEmailWakeAt: typeof parsed.liveness?.lastEmailWakeAt === 'string'
              ? parsed.liveness.lastEmailWakeAt
              : null,
            pendingEmailSentAt: typeof parsed.liveness?.pendingEmailSentAt === 'string'
              ? parsed.liveness.pendingEmailSentAt
              : null,
          },
          agentLiveness: {
            lastEmailWakeAt: typeof parsed.agentLiveness?.lastEmailWakeAt === 'string'
              ? parsed.agentLiveness.lastEmailWakeAt
              : null,
            pendingEmailSentAt: typeof parsed.agentLiveness?.pendingEmailSentAt === 'string'
              ? parsed.agentLiveness.pendingEmailSentAt
              : null,
          },
        };
        if (!parsed.liveness && !this.state.liveness.lastEmailWakeAt) {
          for (let i = this.state.messages.length - 1; i >= 0; i -= 1) {
            const m = this.state.messages[i];
            if (
              m && m.role === 'user' && m.picked_up_at
              && m.delivery && m.delivery.provider !== 'hot_standby'
              && Number(m.delivery.deliveredCount) > 0
            ) {
              this.state.liveness.lastEmailWakeAt = m.picked_up_at;
              break;
            }
          }
        }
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
    this.channels.reindex();
    // The normal browser watcher starts *after* the store. Verify an
    // outstanding request before idle-expiry can erase its owner on boot.
    const recovered = await this.restoreWebApproval(checkApproval);
    const changed = reconcileTurns(this.state, 'gemini', { startup: true, pendingCard: this.pendingCard });
    for (const run of [...Object.values(this.state.runs), ...Object.values(this.state.parkedRuns || {})]) this.channels.pin(run);
    if (recovered || changed.length) await this.save();
  }

  async restoreWebApproval(check) {
    const s = this.state;
    const candidate = m => m?.role === 'user' && typeof m.thread_id === 'string'
      && SAFE_THREAD_ID.test(m.thread_id) && !!m.picked_up_at && !m.stopped_at && !m.replied_at
      && !m.covered_by_turn_id && (m.turn_status === 'working'
        || (m.turn_status === 'expired' && m.progress?.phase === 'expired' && !m.thread_id.startsWith('cweb_')));
    if (!check) return false;
    const latest = new Map();
    for (const m of s.messages) if (m?.role === 'user') latest.set(m.thread_id, m);
    const targets = new Set([...latest.values()].filter(candidate).map(m => this.channels.forThread(m.thread_id).target));
    const matches = new Map();
    const cards = await Promise.all([...targets].map(async target => {
      try { return await check(target); } catch { return null; }
    }));
    let recovered = false;
    const channels = this.channels;
    for (const card of cards) {
      if (restore(card)) recovered = true;
    }
    // Bridge only the verified identities until the browser watcher starts.
    const until = Date.now() + 15_000;
    if (matches.size) this.pendingCard = m => Date.now() < until && matches.has(m.thread_id) && matches.get(m.thread_id) === m.turn_id;
    return recovered;

    function restore(card) {
      const { thread, turn, provider } = card?.binding || {};
      if (provider !== 'gemini' || !card?.id || !card.data?.allow || !card.data?.deny
          || !SAFE_THREAD_ID.test(thread || '') || !/^turn_[\w-]{1,154}$/.test(turn || '')) return false;
      const match = m => m.thread_id === thread && m.turn_id === turn;
      const user = latest.get(thread);
      const pinned = channels.forThread(thread).target;
      if (pinned && pinned !== card.target) return false;
      const run = s.runs[thread];
      if (!user || !match(user) || !candidate(user) || !s.threads.some(t => t.id === thread)
          || (run && (!match(run) || (run.approval_target && run.approval_target !== card.target)))
          || s.interactions.some(i => i.thread_id === thread && i.status === 'pending')
          || s.messages.some(m => match(m) && isFinalReply(m))) return false;
      matches.set(thread, turn);
      if (user.turn_status !== 'expired') return false;
      // Restore the pending state, never enqueue or send the operation again.
      user.turn_status = 'working';
      delete user.progress.finished_at;
      observeProgress(user, 'waiting', nowIso(), 'web-review');
      return true;
    }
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
      console.error('[gemini-store] Cannot persist state:', err.code || 'WRITE_FAILED');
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

  _ensureLivenessBucket(lane = 'scheduled') {
    if (lane === 'scheduled') return this.state.liveness;
    if (lane === 'agent') return this.state.agentLiveness;
    const row = this.state.channels?.find(c => c.id === lane);
    if (!row) throw new Error('UNKNOWN_CHANNEL');
    return row.liveness ||= { lastEmailWakeAt: null, pendingEmailSentAt: null };
  }

  getLiveness(lane = 'scheduled') {
    const bucket = this._ensureLivenessBucket(lane);
    return {
      lastEmailWakeAt: bucket?.lastEmailWakeAt || null,
      pendingEmailSentAt: bucket?.pendingEmailSentAt || null,
    };
  }

  recordPendingEmailSignal(iso = nowIso(), lane = 'scheduled') {
    const bucket = this._ensureLivenessBucket(lane);
    const nextMs = iso ? Date.parse(iso) : Date.now();
    if (Number.isFinite(nextMs) && nextMs > 0) {
      bucket.pendingEmailSentAt = new Date(nextMs).toISOString();
      void this.save();
    }
    return bucket.pendingEmailSentAt;
  }

  consumePendingEmailSignal(iso = nowIso(), lane = 'scheduled') {
    const bucket = this._ensureLivenessBucket(lane);
    if (!bucket?.pendingEmailSentAt) return false;
    bucket.pendingEmailSentAt = null;
    this.recordEmailWake(iso, lane);
    void this.save();
    return true;
  }

  recordEmailWake(iso = nowIso(), lane = 'scheduled') {
    const bucket = this._ensureLivenessBucket(lane);
    const prevMs = bucket.lastEmailWakeAt ? Date.parse(bucket.lastEmailWakeAt) : 0;
    const nextMs = iso ? Date.parse(iso) : Date.now();
    if (Number.isFinite(nextMs) && nextMs > 0 && (!Number.isFinite(prevMs) || nextMs >= prevMs)) {
      bucket.lastEmailWakeAt = new Date(nextMs).toISOString();
      void this.save();
    }
    return bucket.lastEmailWakeAt;
  }

  bumpDoorbellSeq() {
    this.state.doorbellSeq += 1;
    void this.save();
    return this.state.doorbellSeq;
  }

  getProfile() {
    return { ...this.state.profile };
  }

  updateProfile(patch = {}) {
    const cur = this.state.profile;
    if (typeof patch.name === 'string' && patch.name.trim()) cur.name = patch.name.trim().slice(0, 48);
    if (typeof patch.handle === 'string') cur.handle = patch.handle.trim().slice(0, 64);
    if (typeof patch.subtitle === 'string' && patch.subtitle.trim()) cur.subtitle = patch.subtitle.trim().slice(0, 80);
    if (typeof patch.statusNote === 'string') cur.statusNote = patch.statusNote.trim().slice(0, 140);
    cur.updatedAt = nowIso();
    void this.save();
    return this.getProfile();
  }

  listThreads({ includeInternal = false } = {}) {
    this.expireStaleWorking();
    const counts = new Map();
    const pendingByThread = new Map();
    const pendingTurnsByThread = new Map();
    for (const m of this.state.messages) {
      counts.set(m.thread_id, (counts.get(m.thread_id) || 0) + 1);
      if (m.role === 'user' && m.turn_status === 'pending') {
        pendingTurnsByThread.set(m.thread_id, (pendingTurnsByThread.get(m.thread_id) || 0) + 1);
      }
    }
    for (const i of this.state.interactions) {
      if (i.status === 'pending') {
        pendingByThread.set(i.thread_id, (pendingByThread.get(i.thread_id) || 0) + 1);
      }
    }
    return this.state.threads
      .filter((t) => includeInternal || !/^cweb_/i.test(String(t?.id || '')))
      .map((t) => ({
        ...t,
        channelId: this.channels.forThread(t.id).id,
        unreadCount: Number(t.unreadCount || 0),
        unreadProactiveCount: Number(t.unreadProactiveCount || 0),
        messageCount: counts.get(t.id) || 0,
        pendingInteractions: pendingByThread.get(t.id) || 0,
        pendingUserTurns: pendingTurnsByThread.get(t.id) || 0,
        activeRun: this.state.runs[t.id] || null,
      }))
      .sort((a, b) => {
        if (a.id === 'main') return -1;
        if (b.id === 'main') return 1;
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });
  }

  ensureThread(threadId = 'main', title = '') {
    const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    let thread = this.state.threads.find((t) => t.id === cleanId);
    if (!thread) {
      const now = nowIso();
      thread = {
        id: cleanId,
        title: String(title || '').trim().slice(0, 80) || (cleanId === 'main' ? '主对话' : `话题 ${cleanId.slice(-6)}`),
        createdAt: now,
        updatedAt: now,
        unreadCount: 0,
        unreadProactiveCount: 0,
      };
      this.state.threads.push(thread);
      void this.save();
    }
    return thread;
  }

  createThread(title = '', { persist = true } = {}) {
    const id = `gm_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const now = nowIso();
    const cleanTitle = String(title || '').trim().slice(0, 80) || '新话题';
    const thread = { id, title: cleanTitle, createdAt: now, updatedAt: now, unreadCount: 0, unreadProactiveCount: 0 };
    this.state.threads.push(thread);
    if (persist) void this.save();
    return thread;
  }

  renameThread(threadId, title) {
    const thread = this.state.threads.find((t) => t.id === threadId);
    if (!thread) return null;
    const cleanTitle = String(title || '').trim().slice(0, 80);
    if (!cleanTitle) return thread;
    thread.title = cleanTitle;
    thread.updatedAt = nowIso();
    void this.save();
    return thread;
  }

  deleteThread(threadId) {
    if (!threadId || threadId === 'main') return false;
    const before = this.state.threads.length;
    this.state.threads = this.state.threads.filter((t) => t.id !== threadId);
    if (this.state.threads.length === before) return false;
    this.channels.retire(threadId);
    const candidateMedia = new Set();
    for (const m of this.state.messages) {
      if (m.thread_id === threadId) {
        for (const a of m.attachments || []) {
          if (a?.stored_name && SAFE_MEDIA_NAME.test(a.stored_name)) candidateMedia.add(a.stored_name);
        }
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
          if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1) {
            fs.rmSync(path.join(this.mediaDir, name), { force: true });
          }
        } catch {}
      }
    }
    void this.save();
    return true;
  }

  markThreadRead(threadId) {
    const thread = this.state.threads.find((t) => t.id === threadId);
    if (thread && ((thread.unreadCount || 0) > 0 || (thread.unreadProactiveCount || 0) > 0)) {
      thread.unreadCount = 0;
      thread.unreadProactiveCount = 0;
      void this.save();
      return true;
    }
    return false;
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
    void this.save();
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
    void this.save();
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
    void this.save();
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
      void this.save();
    }
    return this.getHoldQueue(cleanId);
  }

  _pruneThreadMessages(threadId) {
    const threadMsgs = this.state.messages.filter((m) => m.thread_id === threadId);
    if (threadMsgs.length <= MAX_MESSAGES_PER_THREAD) return;
    const dropIds = new Set(chronologicalCompanionMessages(threadMsgs)
      .slice(0, threadMsgs.length - MAX_MESSAGES_PER_THREAD).map((m) => m.id));
    this.state.messages = this.state.messages.filter((m) => !dropIds.has(m.id));
  }

  getMessages(threadId = 'main', limit = 120) {
    this.expireStaleWorking();
    const list = this.state.messages.filter((m) => m.thread_id === threadId);
    const bounded = Math.max(1, Math.min(500, Number(limit) || 120));
    return chronologicalCompanionMessages(list).slice(-bounded);
  }

  getMessageById(messageId) {
    return this.state.messages.find((m) => m.id === messageId) || null;
  }

  addUserMessage({ threadId = 'main', boundSteer = false, text = '', attachments = [], replyTo = null, turnId = null, taskId = '', origin = 'owner', sender = '', providerLabel = '', deliveryMode = 'email' }) {
    const defaultTitle = threadId === 'worker' ? 'AI 协作 / Worker' : '';
    const thread = this.ensureThread(threadId, defaultTitle);
    const now = nowIso();
    const seq = this.bumpDoorbellSeq();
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
      id: `msg_gemini_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      thread_id: thread.id,
      turn_id: turnId || `turn_gemini_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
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
      doorbell_seq: seq,
      turn_status: boundSteer ? 'steered' : 'pending',
      picked_up_at: null,
      replied_at: null,
      delivery: {
        status: 'pending',
        deliveredCount: 0,
        failedCount: 0,
        eventId: null,
        lastError: null,
        deliveredAt: null,
      },
      created_at: now,
      updated_at: now,
    };
    this.state.messages.push(msg);
    this._pruneThreadMessages(thread.id);
    thread.updatedAt = now;
    if (thread.id !== 'main' && thread.id !== 'worker' && (thread.title === '新话题' || thread.title.startsWith('话题 ')) && msg.content) {
      thread.title = msg.content.replace(/\s+/g, ' ').slice(0, 36);
    }
    const activeRun = this.state.runs[thread.id];
    if (acceptsSteering(activeRun)) {
      appendSteering(activeRun, msg);
    } else if (deliveryMode === 'hot_standby') {
      this.state.runs[thread.id] = {
        thread_id: thread.id,
        turn_id: msg.turn_id,
        state: 'queued',
        status_text: 'Gemini 热态在线，正在通过 MCP 长连接秒级直通投递…',
        steps: [{ text: '消息已保存，正在通过 MCP 热态长连接直通唤醒在线会话（零邮件冷却）', at: now }],
        started_at: now,
        updated_at: now,
      };
    } else {
      const via = String(providerLabel || '').trim();
      this.state.runs[thread.id] = {
        thread_id: thread.id,
        turn_id: msg.turn_id,
        state: 'queued',
        status_text: '正在投递无痕唤醒信标…',
        steps: [{ text: via ? `消息已保存，正在通过 ${via} 发送唤醒信标` : '消息已保存，正在发送邮件唤醒信标', at: now }],
        started_at: now,
        updated_at: now,
      };
    }
    this.channels.pin(this.state.runs[thread.id]);
    void this.save();
    return msg;
  }

  withdrawPendingMessage(messageId) {
    const targetId = String(messageId || '').trim();
    if (!targetId) return { ok: false, error: 'MESSAGE_NOT_FOUND' };
    const idx = this.state.messages.findIndex((m) => m.id === targetId && m.role === 'user');
    if (idx === -1) return { ok: false, error: 'MESSAGE_NOT_FOUND' };
    const msg = this.state.messages[idx];
    if (msg.turn_status !== 'pending') {
      return { ok: false, error: 'ALREADY_PICKED_UP', message: msg };
    }
    this.state.messages.splice(idx, 1);
    const tid = msg.thread_id;
    const now = nowIso();
    const curRun = this.state.runs[tid];
    if (curRun && curRun.turn_id === msg.turn_id) {
      const nextPending = this.state.messages.find(
        (u) => u.thread_id === tid && u.role === 'user' && u.turn_status === 'pending',
      );
      if (nextPending) {
        const del = nextPending.delivery || {};
        if (del.status === 'cooldown_scheduled' && del.scheduledWakeAt) {
          this.state.runs[tid] = {
            thread_id: tid,
            turn_id: nextPending.turn_id,
            state: 'dispatched',
            cooldown_wake_at: del.scheduledWakeAt,
            status_text: del.statusText || '邮件唤醒冷却中，结束后自动投递…',
            steps: [{ text: del.stepText || '等待冷却归零自动唤醒', at: now, kind: 'cooldown_wake' }],
            started_at: nextPending.created_at || now,
            updated_at: now,
          };
        } else {
          this.state.runs[tid] = {
            thread_id: tid,
            turn_id: nextPending.turn_id,
            state: 'queued',
            status_text: '排队消息等待 Gemini 网页版接单…',
            steps: [{ text: '排队消息等待自动拉取', at: now }],
            started_at: nextPending.created_at || now,
            updated_at: now,
          };
        }
        this.channels.pin(this.state.runs[tid]);
      } else {
        delete this.state.runs[tid];
      }
    }
    const thread = this.state.threads.find((t) => t.id === tid);
    if (thread) {
      let lastTs = thread.createdAt || now;
      for (let i = this.state.messages.length - 1; i >= 0; i -= 1) {
        const m = this.state.messages[i];
        if (m.thread_id === tid) {
          lastTs = m.updated_at || m.created_at || now;
          break;
        }
      }
      thread.updatedAt = lastTs;
    }
    void this.save();
    return {
      ok: true,
      message: { ...msg, attachments: [...(msg.attachments || [])] },
      activeRun: this.state.runs[tid] || null,
    };
  }

  requeueMessage(messageId) {
    if (stoppedTurn(this.getMessageById(messageId))) return null;
    const msg = this.getMessageById(messageId);
    if (!msg || msg.role !== 'user' || !['pending', 'expired'].includes(msg.turn_status)) return null;
    const now = nowIso();
    const seq = this.bumpDoorbellSeq();
    msg.doorbell_seq = seq;
    msg.turn_status = 'pending';
    msg.picked_up_at = null;
    msg.updated_at = now;
    msg.delivery = {
      ...(msg.delivery || {}),
      status: 'pending',
      lastError: null,
    };
    msg.progress = { started_at: now };
    saveTurnRun(this.state, {
      approval_target: this.channels.forThread(msg.thread_id).target,
      thread_id: msg.thread_id,
      turn_id: msg.turn_id,
      state: 'queued',
      status_text: '正在重新投递唤醒信标…',
      steps: [{ text: '手动重推唤醒信标', at: now }],
      started_at: now,
      updated_at: now,
    });
    void this.save();
    return msg;
  }

  updateMessageDelivery(messageId, deliveryPatch = {}) {
    if (stoppedTurn(this.getMessageById(messageId))) return this.getMessageById(messageId);
    const msg = this.state.messages.find((m) => m.id === messageId);
    if (!msg) return null;
    msg.delivery = { ...(msg.delivery || {}), ...deliveryPatch };
    msg.updated_at = nowIso();
    const run = turnRun(this.state, msg.thread_id, msg.turn_id);
    if (run && run.turn_id === msg.turn_id && ['queued', 'dispatched', 'error'].includes(run.state)) {
      if (deliveryPatch.status === 'delivered' && deliveryPatch.provider === 'hot_standby') {
        delete run.cooldown_wake_at;
        run.state = 'dispatched';
        run.status_text = '已通过 MCP 热态长连接直通投递，等待 Gemini 秒级接单…';
        run.updated_at = msg.updated_at;
      } else if (deliveryPatch.status === 'cooldown_scheduled') {
        run.state = 'dispatched';
        run.cooldown_wake_at = deliveryPatch.scheduledWakeAt || null;
        run.status_text = deliveryPatch.statusText || '邮件唤醒冷却中，结束后自动投递…';
        if (deliveryPatch.stepText && run.steps[run.steps.length - 1]?.text !== deliveryPatch.stepText) {
          run.steps.push({ text: deliveryPatch.stepText, at: msg.updated_at, kind: 'cooldown_wake' });
        }
        run.updated_at = msg.updated_at;
      } else if (deliveryPatch.status === 'delivered') {
        delete run.cooldown_wake_at;
        const via = String(
          deliveryPatch.providerLabel
          || (deliveryPatch.provider === 'resend' ? 'Resend' : (deliveryPatch.provider === 'smtp' ? 'SMTP' : '')),
        ).trim();
        run.state = 'dispatched';
        run.status_text = '唤醒信标已送达，等待 Gemini 网页版接单…';
        const stepLine = via ? `${via} 无痕信标已送达 Gmail，等待 Gemini 自动拉取` : '无痕唤醒信标已送达 Gmail，等待 Gemini 自动拉取';
        if (run.steps[run.steps.length - 1]?.text !== stepLine) {
          run.steps.push({ text: stepLine, at: msg.updated_at });
        }
        run.updated_at = msg.updated_at;
      } else if (deliveryPatch.status === 'unconfigured') {
        run.state = 'waiting_subscription';
        run.status_text = '消息已入队，尚未配置邮件唤醒信标（SMTP / Resend）';
        run.updated_at = msg.updated_at;
      } else if (deliveryPatch.status === 'failed') {
        run.state = 'error';
        run.status_text = `唤醒信标发送失败：${deliveryPatch.lastError || '请点击重推'}`;
        run.updated_at = msg.updated_at;
      }
    }
    void this.save();
    return msg;
  }

  expireStaleWorking({ staleWorkingMs = 30 * 60 * 1000, persist = true } = {}) {
    if (!staleWorkingMs || staleWorkingMs <= 0) return 0;
    const nowMs = Date.now();
    const expired = reconcileTurns(this.state, 'gemini', { nowMs, staleWorkingMs, pendingCard: this.pendingCard });
    let expiredCount = expired.length;
    for (const message of expired) this.onTurnExpired?.(message);
    for (const [tid, run] of Object.entries(this.state.runs || {})) {
      if (!run || !['working', 'thinking'].includes(run.state)) continue;
      const hasWorkingUser = this.state.messages.some(
        (m) => m.thread_id === tid && m.role === 'user' && m.turn_status === 'working' && m.turn_id === run.turn_id,
      );
      if (hasWorkingUser) continue;
      const runMs = Date.parse(run.updated_at || run.started_at || '') || 0;
      if (runMs > 0 && (nowMs - runMs) > staleWorkingMs) {
        delete this.state.runs[tid];
        expiredCount += 1;
      }
    }
    if (expiredCount > 0 && persist) void this.save();
    return expiredCount;
  }

  getPendingItems({ afterSeq = 0, threadId = null, excludeThreadIds = null, lane = null, markPickedUp = true, consumeColdEmailWake = true, manualPeek = false, staleWorkingMs = 30 * 60 * 1000 } = {}) {
    lane ||= this.channels.forThread(threadId).id;
    const minSeq = Number.isSafeInteger(Number(afterSeq)) ? Number(afterSeq) : 0;
    const now = nowIso();
    let mutated = this.expireStaleWorking({ staleWorkingMs, persist: false }) > 0;
    const excludeSet = !threadId && excludeThreadIds
      ? (excludeThreadIds instanceof Set ? excludeThreadIds : new Set(excludeThreadIds))
      : null;

    const pendingMessages = this.state.messages.filter((m) => {
      if (m.role !== 'user') return false;
      if (threadId && m.thread_id !== threadId) return false;
      if (excludeSet && excludeSet.has(m.thread_id)) return false;
      if (lane && this.channels.forThread(m.thread_id).id !== lane) return false;
      if (m.turn_status !== 'pending' && m.turn_status !== 'working') return false;
      return minSeq <= 0 || (Number(m.doorbell_seq) || 0) > minSeq;
    });

    const pendingInteractionResponses = this.state.interactions.filter((item) => {
      if (item.status !== 'resolved') return false;
      if (threadId && item.thread_id !== threadId) return false;
      if (excludeSet && excludeSet.has(item.thread_id)) return false;
      if (lane && this.channels.forThread(item.thread_id).id !== lane) return false;
      if (item.acknowledged_by_gemini) return false;
      if (minSeq > 0) return (Number(item.response_doorbell_seq) || 0) > minSeq;
      return true;
    });

    if (markPickedUp && (pendingMessages.length || pendingInteractionResponses.length)) {
      let sawEmailWake = false;
      let latestEmailDeliveredMs = 0;
      for (const m of pendingMessages) {
        const wasPending = m.turn_status === 'pending';
        const cancelledWake = wasPending && m.delivery?.status === 'cooldown_scheduled';
        if (wasPending) {
          m.turn_status = 'working';
          m.picked_up_at = now;
          if (!m.steering_synced_at) delete m.steered_into_turn_id;
          if (m.delivery && m.delivery.status === 'cooldown_scheduled') {
            m.delivery = {
              ...m.delivery,
              status: 'delivered',
              provider: 'hot_standby',
              providerLabel: 'MCP 热态直连',
              scheduledWakeAt: null,
              deliveredAt: now,
              lastError: null,
            };
          } else if (m.delivery && m.delivery.provider !== 'hot_standby' && Number(m.delivery.deliveredCount) > 0) {
            sawEmailWake = true;
            const dMs = Date.parse(m.delivery.deliveredAt || m.created_at || '') || 0;
            if (dMs > latestEmailDeliveredMs) latestEmailDeliveredMs = dMs;
          }
        }
        const run = wasPending ? recordPickup(this.state, 'gemini', m, now) : turnRun(this.state, m.thread_id, m.turn_id);
        this.channels.pin(run);
        if (run && run.turn_id === m.turn_id && ['queued', 'dispatched', 'waiting_subscription'].includes(run.state)) {
          delete run.cooldown_wake_at;
          const isHot = m.delivery?.provider === 'hot_standby';
          run.state = 'working';
          run.status_text = isHot ? 'Gemini 已通过热态直连接单' : 'Gemini 已接单';
          run.updated_at = now;
          if (cancelledWake) {
            run.steps = run.steps.filter(s => s.kind !== 'cooldown_wake' && s.text !== m.delivery.stepText);
            run.steps.push({ text: '已取消备用邮件唤醒', at: now });
          }
          run.steps.push({
            text: isHot ? 'Gemini 已通过在线会话读取新消息' : 'Gemini 网页版已读取待办消息，开始处理',
            at: now,
          });
        }
      }
      if (sawEmailWake) {
        const bucket = this._ensureLivenessBucket(lane);
        if (consumeColdEmailWake && bucket) {
          bucket.pendingEmailSentAt = null;
        }
        const nowMs = Date.parse(now) || Date.now();
        // If picked up via manual peek (wait_seconds=0) or >120s after email delivery, anchor cooldown
        // to actual email delivery timestamp rather than inventing a fresh 15m future cooldown.
        const wakeIso = (latestEmailDeliveredMs > 0 && (manualPeek || (nowMs - latestEmailDeliveredMs) > 120_000))
          ? new Date(latestEmailDeliveredMs).toISOString()
          : now;
        this.recordEmailWake(wakeIso, lane);
      }
      for (const item of pendingInteractionResponses) {
        item.acknowledged_by_gemini = true;
        item.acknowledged_at = now;
      }
      mutated = true;
    }
    if (mutated) void this.save();

    return {
      doorbell_seq: this.state.doorbellSeq,
      messages: pendingMessages,
      interaction_responses: pendingInteractionResponses,
    };
  }

  countPending({ threadId = null, excludeThreadIds = null, lane = null } = {}) {
    const excludeSet = !threadId && excludeThreadIds
      ? (excludeThreadIds instanceof Set ? excludeThreadIds : new Set(excludeThreadIds))
      : null;
    const pendingMessages = this.state.messages.filter((m) => {
      if (m.role !== 'user' || (m.turn_status !== 'pending' && m.turn_status !== 'working')) return false;
      if (threadId && m.thread_id !== threadId) return false;
      if (excludeSet && excludeSet.has(m.thread_id)) return false;
      if (lane && this.channels.forThread(m.thread_id).id !== lane) return false;
      return true;
    }).length;
    const pendingResponses = this.state.interactions.filter((i) => {
      if (i.status !== 'resolved' || i.acknowledged_by_gemini) return false;
      if (threadId && i.thread_id !== threadId) return false;
      if (excludeSet && excludeSet.has(i.thread_id)) return false;
      if (lane && this.channels.forThread(i.thread_id).id !== lane) return false;
      return true;
    }).length;
    return pendingMessages + pendingResponses;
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
      (m) => m.role === 'assistant' && m.thread_id === tid && m.turn_id === (userMsg.covered_by_turn_id || userMsg.turn_id),
    );
    const finalMsg = assistants.findLast(isFinalReply) || null;
    const draftMsg = !finalMsg ? (assistants[assistants.length - 1] || null) : null;
    const pendingInteraction = this.state.interactions.find(
      (item) => item.thread_id === tid && item.status === 'pending' && (!item.turn_id || item.turn_id === userMsg.turn_id),
    ) || null;
    const activeRun = turnRun(this.state, tid, userMsg.turn_id);
    let status = 'queued';
    if (stoppedTurn(userMsg)) status = userMsg.turn_status;
    else if (finalMsg) status = 'completed';
    else if (['expired', 'unconfirmed', 'replied'].includes(userMsg.turn_status)) status = 'unconfirmed';
    else if (['failed', 'awaiting_reply'].includes(userMsg.turn_status)) status = userMsg.turn_status;
    else if (pendingInteraction || this.pendingCard?.(userMsg)) status = 'needs_approval';
    else if (userMsg.delivery?.status === 'failed') status = 'blocked';
    else if (userMsg.turn_status === 'working' || (activeRun && ['working', 'thinking', 'dispatched'].includes(activeRun.state))) status = 'running';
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
      delivery: userMsg.delivery || null,
      reply: finalMsg ? finalMsg.content : null,
      draft: draftMsg ? draftMsg.content : null,
      links: finalMsg?.links || [],
      media: finalMsg?.media || [],
      followups: finalMsg?.followups || [],
      interaction: pendingInteraction,
      run: activeRun,
    };
  }

  updateRunStatus({ threadId = 'main', turnId = '', state = 'working', statusText = '', step = '', approvalHint = false, approvalId, approvalUrl, draft }) {
    const thread = this.ensureThread(threadId);
    const now = nowIso();
    const cur = turnId ? turnRun(this.state, thread.id, turnId) : this.state.runs[thread.id];
    const resolvedTurnId = String(turnId || cur?.turn_id || `turn_gemini_${Date.now().toString(36)}`);
    const steps = cur && cur.turn_id === resolvedTurnId && Array.isArray(cur.steps) ? [...cur.steps] : [];
    const stepText = String(step || statusText || '').trim().slice(0, 240);
    if (stepText && steps[steps.length - 1]?.text !== stepText) {
      steps.push({ text: stepText, at: now });
      if (steps.length > 24) steps.splice(0, steps.length - 24);
    }
    const nextState = ['queued', 'dispatched', 'working', 'thinking', 'waiting_human', 'done', 'error'].includes(state) ? state : 'working';
    const resolvedStatusText = String(statusText || step || 'Gemini 正在处理…').trim().slice(0, 240);
    const nextRun = {
      thread_id: thread.id,
      turn_id: resolvedTurnId,
      state: nextState,
      status_text: resolvedStatusText,
      approval_hint: ['working', 'thinking', 'dispatched', 'waiting_human'].includes(nextState)
        && (Boolean(approvalHint) || isNativeApprovalHintText(resolvedStatusText) || isNativeApprovalHintText(stepText)),
      steps,
      ...(cur && cur.turn_id === resolvedTurnId && Array.isArray(cur.steered_turn_ids) && cur.steered_turn_ids.length
        ? { steered_turn_ids: [...cur.steered_turn_ids] }
        : {}),
      started_at: cur && cur.turn_id === resolvedTurnId ? cur.started_at : now,
      updated_at: now,
    };
    markApproval(nextRun, cur, 'gemini', { approvalId, approvalUrl });
    this.channels.pin(nextRun);
    statusForTurn(this.state, 'gemini', nextRun, draft);
    thread.updatedAt = now;
    void this.save();
    return nextRun;
  }

  upsertAssistantReply({
    threadId = 'main',
    turnId = '',
    content = '',
    final = true,
    coveredTurnIds = [],
    proactive = undefined,
    source = '',
    links = [],
    media = [],
    followups = [],
    statusText = '',
  }) {
    const thread = this.ensureThread(threadId);
    const now = nowIso();
    const cleanSource = String(source || '').trim().slice(0, 40);
    const activeRunTurnId = String(this.state.runs[thread.id]?.turn_id || '');
    const explicitTurnId = String(turnId || '').trim();
    const inferredProactive = Boolean(
      proactive
      || cleanSource
      || explicitTurnId.startsWith('proactive_')
      || (!explicitTurnId && !activeRunTurnId),
    );
    const isProactive = proactive === false ? false : inferredProactive;
    const activeRunHasUserMsg = Boolean(
      activeRunTurnId && this.state.messages.some((u) => u.role === 'user' && u.turn_id === activeRunTurnId),
    );
    const cleanTurnId = isProactive
      ? String(
          (explicitTurnId && (explicitTurnId !== activeRunTurnId || !activeRunHasUserMsg) ? explicitTurnId : '')
          || `proactive_gemini_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        )
      : String(explicitTurnId || activeRunTurnId || `turn_gemini_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);
    const cleanLinks = Array.isArray(links)
      ? links
          .filter((l) => l && companionResultUrl(l.url))
          .slice(0, 12)
          .map((l) => ({ title: String(l.title || l.label || l.url).trim().slice(0, 120), url: companionResultUrl(l.url) }))
      : [];
    const cleanMedia = Array.isArray(media)
      ? media
          .filter((m) => m && companionResultUrl(m.url))
          .slice(0, 8)
          .map((m) => ({
            url: companionResultUrl(m.url),
            alt: String(m.alt || m.caption || m.title || '').trim().slice(0, 120),
            kind: ['file', 'video'].includes(m.kind) ? m.kind : 'image',
          }))
      : [];
    const cleanFollowups = Array.isArray(followups)
      ? followups
          .filter((f) => f && (typeof f === 'string' || typeof f.label === 'string'))
          .slice(0, 6)
          .map((f) => (typeof f === 'string'
            ? { label: f.trim().slice(0, 60), prompt: f.trim().slice(0, 500) }
            : { label: String(f.label).trim().slice(0, 60), prompt: String(f.prompt || f.label).trim().slice(0, 500) }))
      : [];

    let existing = this.state.messages.find((m) => m.thread_id === thread.id && m.role === 'assistant' && m.turn_id === cleanTurnId);
    const isNew = !existing;
    const wasDraft = existing && (existing.streaming || existing.final === false);
    if (!existing) {
      existing = {
        id: `msg_gemini_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
        thread_id: thread.id,
        turn_id: cleanTurnId,
        role: 'assistant',
        content: String(content || ''),
        ...(isProactive ? { proactive: true } : {}),
        ...(cleanSource ? { source: cleanSource } : {}),
        links: cleanLinks,
        media: cleanMedia,
        followups: cleanFollowups,
        streaming: !final,
        created_at: now,
        updated_at: now,
      };
      this.state.messages.push(existing);
      this._pruneThreadMessages(thread.id);
    } else {
      existing.content = String(content || '');
      if (isProactive) existing.proactive = true;
      if (cleanSource) existing.source = cleanSource;
      if (cleanLinks.length) existing.links = cleanLinks;
      if (cleanMedia.length) existing.media = cleanMedia;
      if (cleanFollowups.length || final) existing.followups = cleanFollowups;
      existing.streaming = !final;
      existing.updated_at = now;
      moveUpdatedCompanionReplyToTail(this.state.messages, existing);
    }

    if (final) {
      delete existing.turn_status;
      delete existing.final;
      finishTurn(this.state, 'gemini', existing, coveredTurnIds);
      if (isNew || wasDraft) {
        thread.unreadCount = (thread.unreadCount || 0) + 1;
        if (isProactive) {
          thread.unreadProactiveCount = (thread.unreadProactiveCount || 0) + 1;
        }
      }
    } else if (!isProactive || !this.state.runs[thread.id] || this.state.runs[thread.id].turn_id === cleanTurnId) {
      this.updateRunStatus({
        threadId: thread.id,
        turnId: cleanTurnId,
        draft: existing,
        state: 'working',
        statusText: statusText || 'Gemini 正在实时输出回复…',
      });
    }
    thread.updatedAt = now;
    void this.save();
    return { message: existing, isNew, final: Boolean(final) };
  }

  createInteraction({
    threadId = 'main',
    turnId = '',
    proactive = undefined,
    kind = 'approval',
    title = '',
    prompt = '',
    url = '',
    buttons = [],
    interactionId = '',
  }) {
    const thread = this.ensureThread(threadId);
    const now = nowIso();
    const cleanKind = ['approval', 'actions', 'takeover', 'confirm'].includes(kind) ? kind : 'approval';
    const cleanButtons = Array.isArray(buttons) && buttons.length
      ? buttons.slice(0, 8).map((b, idx) => ({
          id: String(b.id || `btn_${idx + 1}`).trim().slice(0, 48),
          label: String(b.label || `选项 ${idx + 1}`).trim().slice(0, 64),
          style: ['primary', 'danger', 'secondary'].includes(b.style) ? b.style : (idx === 0 ? 'primary' : 'secondary'),
        }))
      : (cleanKind === 'takeover'
          ? [{ id: 'done', label: '已完成接管，请继续', style: 'primary' }, { id: 'cancel', label: '取消任务', style: 'danger' }]
          : [{ id: 'approve', label: '批准执行', style: 'primary' }, { id: 'reject', label: '拒绝', style: 'danger' }]);

    const id = String(interactionId || '').trim() || `int_gemini_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const existing = this.state.interactions.find((item) => item.id === id);
    if (existing) return existing;

    const activeRun = this.state.runs[thread.id];
    const activeRunTurnId = String(activeRun?.turn_id || '');
    const explicitTurnId = String(turnId || '').trim();
    const inferredProactive = Boolean(
      proactive
      || explicitTurnId.startsWith('proactive_')
      || (!explicitTurnId && !activeRunTurnId),
    );
    const isProactive = proactive === false ? false : inferredProactive;
    const resolvedTurnId = isProactive
      ? String(
          (explicitTurnId && explicitTurnId !== activeRunTurnId ? explicitTurnId : '')
          || `proactive_gemini_int_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        )
      : String(explicitTurnId || activeRunTurnId || `int_gemini_turn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);

    const item = {
      id,
      thread_id: thread.id,
      turn_id: resolvedTurnId,
      ...(isProactive ? { proactive: true } : {}),
      kind: cleanKind,
      title: String(title || (cleanKind === 'takeover' ? '需要你人工接管' : '需要你的确认')).trim().slice(0, 120),
      prompt: String(prompt || '').trim().slice(0, 2000),
      url: typeof url === 'string' && /^https?:\/\//i.test(url.trim()) ? url.trim().slice(0, 2048) : '',
      buttons: cleanButtons,
      status: 'pending',
      resolution: null,
      response_doorbell_seq: null,
      acknowledged_by_gemini: false,
      created_at: now,
      updated_at: now,
    };
    this.state.interactions.push(item);
    if (this.state.interactions.length > MAX_INTERACTIONS) {
      this.state.interactions = this.state.interactions.slice(-MAX_INTERACTIONS);
    }
    if (!isProactive || !activeRun || activeRun.turn_id === resolvedTurnId) {
      this.updateRunStatus({
        threadId: thread.id,
        turnId: item.turn_id,
        state: 'waiting_human',
        statusText: item.title,
        step: `等待人工交互：${item.title}`,
      });
    } else {
      thread.updatedAt = now;
    }
    void this.save();
    return item;
  }

  resolveInteraction(interactionId, { actionId = '', label = '', note = '', status = 'resolved', resolvedBy = 'owner' } = {}) {
    const item = this.state.interactions.find((i) => i.id === interactionId);
    if (!item || item.status !== 'pending') return item || null;
    const now = nowIso();
    const matchedBtn = item.buttons.find((b) => b.id === actionId || b.label === label);
    item.status = status === 'expired' ? 'expired' : 'resolved';
    item.resolution = {
      action_id: String(actionId || matchedBtn?.id || 'custom').slice(0, 64),
      label: String(label || matchedBtn?.label || actionId || '已确认').slice(0, 80),
      note: String(note || '').trim().slice(0, 1000),
      resolved_by: resolvedBy,
      responded_at: now,
    };
    item.updated_at = now;
    if (resolvedBy === 'owner') {
      item.response_doorbell_seq = this.bumpDoorbellSeq();
      item.acknowledged_by_gemini = false;
      const run = item.turn_id ? turnRun(this.state, item.thread_id, item.turn_id) : this.state.runs[item.thread_id];
      if (run && run.state === 'waiting_human' && (!item.turn_id || run.turn_id === item.turn_id)) {
        run.state = 'dispatched';
        run.status_text = `已提交选择「${item.resolution.label}」，正在唤醒 Gemini 继续…`;
        run.steps.push({ text: `人工确认：${item.resolution.label}`, at: now });
        run.updated_at = now;
        recordDecision(this.state, run, now);
      }
    } else {
      item.acknowledged_by_gemini = true;
    }
    void this.save();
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
        item.acknowledged_by_gemini = true;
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

    const staleRunsCleared = sweepStaleRuns(this, 'gemini', { now, staleRunMs, dryRun });
    if (staleRunsCleared && !dryRun) stateMutated = true;

    const keptInts = (this.state.interactions || []).filter((it) => {
      if (it?.status !== 'pending') {
        const ts = toMs(it?.updated_at || it?.created_at);
        if (Number.isFinite(ts) && (now - ts) > terminalInteractionRetentionMs) {
          prunedInteractions += 1;
          stateMutated = true;
          return false;
        }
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
      pruned_media: mediaRemoved,
      mediaRemoved,
      bytes_saved: bytesSaved,
      bytesSaved,
      expired_interactions: expiredInteractions,
      expiredInteractions,
      pruned_interactions: prunedInteractions,
      prunedInteractions,
      stale_runs_cleared: staleRunsCleared,
      staleRunsCleared,
      stale_tmp_removed: staleTmpRemoved,
      staleTmpRemoved,
    };
  }
}
