import { MAX_COMPANION_ATTACHMENTS } from './constants.mjs';
import { pruneCompanionFiles } from './file-maintenance.mjs';
import { acceptsSteering, appendSteering, finishTurn, isFinalReply, pruneParked, sweepStaleRuns, expireMissingReceipts, reconcileTurns, recordDecision, statusForTurn, turnRun } from './turn-state.mjs';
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
const MAX_EVENTS_LOG = 2000;
const MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MEDIA_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function deriveSubscriptionId(principal, callbackUrl, eventName, args = {}) {
  const input = `${String(principal)}\n${String(callbackUrl)}\n${String(eventName)}\n${canonicalJson(args || {})}`;
  return `sub_${crypto.createHash('sha256').update(input).digest('hex').slice(0, 24)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function callbackHost(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function createInitialState() {
  const now = nowIso();
  return {
    version: 1,
    seq: 0,
    profile: {
      name: 'Dots',
      handle: '',
      subtitle: 'OpenAI 云端智能体',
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
    subscriptions: [],
    verifiedCallbacks: {},
    eventsLog: [],
  };
}

export class DotsStore {
  constructor({ stateDir }) {
    this.stateDir = path.resolve(stateDir);
    this.statePath = path.join(this.stateDir, 'state.json');
    this.mediaDir = path.join(this.stateDir, 'media');
    this.state = createInitialState();
    this._writeQueue = Promise.resolve();
    this.disconnecting = false;
    this.subscriptionEpoch = 0;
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
          profile: { ...base.profile, ...(parsed.profile || {}) },
          threads: Array.isArray(parsed.threads) && parsed.threads.length ? parsed.threads : base.threads,
          messages: Array.isArray(parsed.messages) ? parsed.messages : [],
          runs: parsed.runs && typeof parsed.runs === 'object' ? parsed.runs : {},
          holdQueue: normalizeHoldQueueMap(parsed.holdQueue),
          interactions: Array.isArray(parsed.interactions) ? parsed.interactions : [],
          subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
          verifiedCallbacks: parsed.verifiedCallbacks && typeof parsed.verifiedCallbacks === 'object' ? parsed.verifiedCallbacks : {},
          eventsLog: Array.isArray(parsed.eventsLog) ? parsed.eventsLog : [],
          seq: Number.isFinite(Number(parsed.seq)) ? Number(parsed.seq) : 0,
        };
        if (!this.state.threads.some((t) => t.id === 'main')) {
          this.state.threads.unshift(base.threads[0]);
        }
        if (this.dedupeSubscriptions() > 0) {
          await this.save();
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        const backup = `${this.statePath}.corrupt-${Date.now()}`;
        try { await fsp.rename(this.statePath, backup); } catch {}
      }
      await this.save();
    }
    // Previous releases removed topics but could still replay their text for seven days.
    const retained = this.eventsForLiveThreads();
    const changed = retained.length !== this.state.eventsLog.length;
    if (changed) this.state.eventsLog = retained;
    if (reconcileTurns(this.state, 'dots', { startup: true }).length || changed) await this.save();
  }

  expireStaleWorking(options) {
    return expireMissingReceipts(this, 'dots', options);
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
      console.error('[dots-store] Cannot persist state:', err.code || 'WRITE_FAILED');
    });
    return this._writeQueue;
  }

  async flush({ verify = false } = {}) {
    await this._writeQueue;
    if (verify && this.writeFailed) throw new Error('STATE_WRITE_FAILED');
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
    const counts = new Map();
    const pendingByThread = new Map();
    for (const m of this.state.messages) {
      counts.set(m.thread_id, (counts.get(m.thread_id) || 0) + 1);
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
        unreadCount: Number(t.unreadCount || 0),
        unreadProactiveCount: Number(t.unreadProactiveCount || 0),
        messageCount: counts.get(t.id) || 0,
        pendingInteractions: pendingByThread.get(t.id) || 0,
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

  createThread(title = '') {
    const id = `th_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const now = nowIso();
    const cleanTitle = String(title || '').trim().slice(0, 80) || '新话题';
    const thread = { id, title: cleanTitle, createdAt: now, updatedAt: now, unreadCount: 0, unreadProactiveCount: 0 };
    this.state.threads.push(thread);
    void this.save();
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
    if (threadId === 'main') return false;
    const before = this.state.threads.length;
    this.state.threads = this.state.threads.filter((t) => t.id !== threadId);
    if (this.state.threads.length === before) return false;
    const candidateMedia = new Set();
    for (const m of this.state.messages) {
      if (m.thread_id === threadId) {
        for (const a of m.attachments || []) if (a?.stored_name && SAFE_MEDIA_NAME.test(a.stored_name)) candidateMedia.add(a.stored_name);
      }
    }
    for (const name of collectHoldQueueMediaNames(this.state.holdQueue, threadId)) candidateMedia.add(name);
    this.state.messages = this.state.messages.filter((m) => m.thread_id !== threadId);
    this.state.interactions = this.state.interactions.filter((i) => i.thread_id !== threadId);
    this.state.eventsLog = this.state.eventsLog.filter(e => e?.thread_id !== threadId);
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

  getMessages(threadId = 'main', limit = 120) {
    const list = this.state.messages.filter((m) => m.thread_id === threadId);
    const bounded = Math.max(1, Math.min(500, Number(limit) || 120));
    return chronologicalCompanionMessages(list).slice(-bounded);
  }

  getMessageById(messageId) {
    return this.state.messages.find((m) => m.id === messageId) || null;
  }

  addUserMessage({ threadId = 'main', boundSteer = false, text, attachments = [], replyTo = null, turnId = null, taskId = '', origin = 'owner', sender = '' }) {
    const defaultTitle = threadId === 'worker' ? 'AI 协作 / Worker' : '';
    const thread = this.ensureThread(threadId, defaultTitle);
    const now = nowIso();
    const cleanTaskId = String(taskId || '').trim().slice(0, 80);
    const cleanOrigin = origin === 'mcp_worker' ? 'mcp_worker' : 'owner';
    const cleanSender = String(sender || '').trim().slice(0, 80);
    const msg = {
      id: `msg_dots_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      thread_id: thread.id,
      turn_id: turnId || `turn_dots_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      ...(cleanTaskId ? { task_id: cleanTaskId } : {}),
      ...(cleanOrigin !== 'owner' ? { origin: cleanOrigin } : {}),
      ...(cleanSender ? { sender: cleanSender } : {}),
      turn_status: boundSteer ? 'steered' : 'pending',
      role: 'user',
      content: String(text || '').trim(),
      attachments: Array.isArray(attachments) ? attachments.slice(0, MAX_COMPANION_ATTACHMENTS) : [],
      reply_to: replyTo || null,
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
    } else {
      this.state.runs[thread.id] = {
        thread_id: thread.id,
        turn_id: msg.turn_id,
        state: 'queued',
        status_text: '正在推送给 Dots…',
        steps: [{ text: '消息已创建，准备通过 MCP Events 推送', at: now }],
        started_at: now,
        updated_at: now,
      };
    }
    void this.save();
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
    else if (userMsg.delivery?.status === 'no_subscription') status = 'no_subscription';
    else if (userMsg.delivery?.status === 'failed') status = 'blocked';
    else if (activeRun && ['working', 'thinking', 'dispatched'].includes(activeRun.state)) status = 'running';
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
      replied_at: finalMsg?.updated_at || null,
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

  updateMessageDelivery(messageId, deliveryPatch = {}) {
    const msg = this.state.messages.find((m) => m.id === messageId);
    if (!msg) return null;
    if (stoppedTurn(msg)) return msg;
    msg.delivery = { ...(msg.delivery || {}), ...deliveryPatch };
    msg.updated_at = nowIso();
    const run = turnRun(this.state, msg.thread_id, msg.turn_id);
    if (run && run.turn_id === msg.turn_id && run.state === 'queued') {
      if (deliveryPatch.status === 'delivered') {
        run.state = 'dispatched';
        run.status_text = '已送达 Dots，等待回应…';
        run.steps.push({ text: `MCP Event 已签发（${deliveryPatch.deliveredCount || 1} 个活跃订阅）`, at: msg.updated_at });
        run.updated_at = msg.updated_at;
      } else if (deliveryPatch.status === 'no_subscription') {
        run.state = 'waiting_subscription';
        run.status_text = '消息已保存，尚未绑定 OpenAI Dots MCP 订阅';
        run.updated_at = msg.updated_at;
      } else if (deliveryPatch.status === 'failed') {
        run.state = 'error';
        run.status_text = `Webhook 投递失败：${deliveryPatch.lastError || '请重试'}`;
        run.updated_at = msg.updated_at;
      }
    }
    void this.save();
    return msg;
  }

  updateRunStatus({ threadId = 'main', turnId = '', state = 'working', statusText = '', step = '', approvalHint = false, approvalId, approvalUrl, draft }) {
    const thread = this.ensureThread(threadId);
    const now = nowIso();
    const cur = turnId ? turnRun(this.state, thread.id, turnId) : this.state.runs[thread.id];
    const resolvedTurnId = String(turnId || cur?.turn_id || `turn_dots_${Date.now().toString(36)}`);
    const steps = cur && cur.turn_id === resolvedTurnId && Array.isArray(cur.steps) ? [...cur.steps] : [];
    const stepText = String(step || statusText || '').trim().slice(0, 240);
    if (stepText && steps[steps.length - 1]?.text !== stepText) {
      steps.push({ text: stepText, at: now });
      if (steps.length > 24) steps.splice(0, steps.length - 24);
    }
    const nextState = ['queued', 'dispatched', 'working', 'thinking', 'waiting_human', 'done', 'error'].includes(state) ? state : 'working';
    const resolvedStatusText = String(statusText || step || 'Dots 正在处理…').trim().slice(0, 240);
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
    markApproval(nextRun, cur, 'dots', { approvalId, approvalUrl });
    statusForTurn(this.state, 'dots', nextRun, draft);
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
    const cleanTurnId = isProactive
      ? String(
          (explicitTurnId && explicitTurnId !== activeRunTurnId ? explicitTurnId : '')
          || `proactive_dots_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        )
      : String(explicitTurnId || activeRunTurnId || `turn_dots_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);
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
        id: `msg_dots_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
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
      finishTurn(this.state, 'dots', existing, coveredTurnIds);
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
        statusText: statusText || 'Dots 正在实时输出回复…',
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

    const id = String(interactionId || '').trim() || `int_dots_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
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
          || `proactive_dots_int_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        )
      : String(explicitTurnId || activeRunTurnId || `int_dots_turn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);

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
      created_at: now,
      updated_at: now,
    };
    this.state.interactions.push(item);
    if (this.state.interactions.length > 200) {
      this.state.interactions = this.state.interactions.slice(-200);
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

  resolveInteraction(interactionId, { actionId = '', label = '', note = '', status = 'resolved' } = {}) {
    const item = this.state.interactions.find((i) => i.id === interactionId);
    if (!item || item.status !== 'pending') return item || null;
    const now = nowIso();
    const matchedBtn = item.buttons.find((b) => b.id === actionId || b.label === label);
    item.status = status === 'expired' ? 'expired' : 'resolved';
    item.resolution = {
      action_id: String(actionId || matchedBtn?.id || 'custom').slice(0, 64),
      label: String(label || matchedBtn?.label || actionId || '已确认').slice(0, 80),
      note: String(note || '').trim().slice(0, 1000),
      responded_at: now,
    };
    item.updated_at = now;
    const run = item.turn_id ? turnRun(this.state, item.thread_id, item.turn_id) : this.state.runs[item.thread_id];
    if (run && run.state === 'waiting_human' && (!item.turn_id || run.turn_id === item.turn_id)) {
      run.state = 'dispatched';
      run.status_text = `已提交选择「${item.resolution.label}」，正在通知 Dots…`;
      run.steps.push({ text: `人工确认：${item.resolution.label}`, at: now });
      run.updated_at = now;
      recordDecision(this.state, run, now);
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

  // --- Official MCP Events Subscriptions & Replay Log ---
  isCallbackVerified(principal, callbackUrl, maxAgeMs = 12 * 60 * 60 * 1000) {
    const key = `${principal}::${callbackUrl}`;
    const ts = Number(this.state.verifiedCallbacks[key] || 0);
    return ts > 0 && (Date.now() - ts) < maxAgeMs;
  }

  markCallbackVerified(principal, callbackUrl) {
    const key = `${principal}::${callbackUrl}`;
    this.state.verifiedCallbacks[key] = Date.now();
    void this.save();
  }

  dedupeSubscriptions() {
    if (!Array.isArray(this.state.subscriptions) || this.state.subscriptions.length <= 1) return 0;
    const latestBySlot = new Map();
    const orderKey = (s) => Math.max(Date.parse(s.updated_at || '') || 0, Date.parse(s.created_at || '') || 0);
    for (const s of this.state.subscriptions) {
      const host = callbackHost(s.callback_url);
      if (!host) continue;
      const slot = `${String(s.principal || '')}\n${String(s.name || '')}\n${String(s.canonical_args || canonicalJson(s.arguments || {}))}\n${host}`;
      const prev = latestBySlot.get(slot);
      if (!prev || orderKey(s) >= orderKey(prev)) {
        latestBySlot.set(slot, s);
      }
    }
    const keepIds = new Set(Array.from(latestBySlot.values(), (s) => s.id));
    const before = this.state.subscriptions.length;
    this.state.subscriptions = this.state.subscriptions.filter((s) => !callbackHost(s.callback_url) || keepIds.has(s.id));
    return before - this.state.subscriptions.length;
  }

  upsertSubscription({ principal, name, args = {}, callbackUrl, secret, ttlMs, defaultTtlMs = 30 * 24 * 60 * 60 * 1000, minTtlMs = 5 * 60 * 1000 }) {
    const canonicalArgs = canonicalJson(args || {});
    const id = deriveSubscriptionId(principal, callbackUrl, name, args);
    const now = Date.now();
    const nowStr = new Date(now).toISOString();

    let refreshBefore = null;
    if (ttlMs === null) {
      refreshBefore = null;
    } else {
      const requested = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : defaultTtlMs;
      const granted = Math.max(minTtlMs, Math.min(30 * 24 * 60 * 60 * 1000, requested));
      refreshBefore = new Date(now + granted).toISOString();
    }

    // Supersede any stale subscription from an older connector on the same provider host for the exact same slot.
    const host = callbackHost(callbackUrl);
    if (host) {
      this.state.subscriptions = this.state.subscriptions.filter((s) => !(
        s.id !== id
        && String(s.principal || '') === String(principal || '')
        && String(s.name || '') === String(name || '')
        && String(s.canonical_args || canonicalJson(s.arguments || {})) === canonicalArgs
        && callbackHost(s.callback_url) === host
      ));
    }

    let sub = this.state.subscriptions.find((s) => s.id === id);
    if (!sub) {
      sub = {
        id,
        principal,
        name,
        arguments: args || {},
        canonical_args: canonicalArgs,
        callback_url: callbackUrl,
        secret,
        prev_secret: null,
        prev_secret_until: 0,
        created_at: nowStr,
        updated_at: nowStr,
        refresh_before: refreshBefore,
        last_delivered_at: null,
        last_status: null,
        failure_count: 0,
      };
      this.state.subscriptions.push(sub);
    } else {
      if (sub.secret && sub.secret !== secret) {
        sub.prev_secret = sub.secret;
        sub.prev_secret_until = now + 5 * 60 * 1000;
      }
      sub.secret = secret;
      sub.arguments = args || {};
      sub.canonical_args = canonicalArgs;
      sub.callback_url = callbackUrl;
      sub.refresh_before = refreshBefore;
      sub.updated_at = nowStr;
      sub.failure_count = 0;
    }
    void this.save();
    return sub;
  }

  removeSubscription({ principal, name, args = {}, callbackUrl }) {
    const id = deriveSubscriptionId(principal, callbackUrl, name, args);
    const before = this.state.subscriptions.length;
    this.state.subscriptions = this.state.subscriptions.filter((s) => !(s.id === id && s.principal === principal));
    if (this.state.subscriptions.length !== before) {
      void this.save();
      return true;
    }
    return false;
  }

  removeSubscriptionById(id) {
    const before = this.state.subscriptions.length;
    this.state.subscriptions = this.state.subscriptions.filter((s) => s.id !== id);
    if (this.state.subscriptions.length !== before) void this.save();
  }

  subscriptionRevision() {
    const versions = this.state.subscriptions.map(s => [s.id, s.updated_at, s.created_at]);
    return crypto.createHash('sha256').update(JSON.stringify(versions)).digest('hex');
  }

  async disconnectSubscriptions() {
    const { subscriptions, verifiedCallbacks } = this.state;
    this.disconnecting = true;
    this.subscriptionEpoch++;
    this.state.subscriptions = [];
    this.state.verifiedCallbacks = {};
    try {
      await this.save();
      await this.flush({ verify: true });
      return subscriptions.length;
    } catch (error) {
      this.state.subscriptions = subscriptions;
      this.state.verifiedCallbacks = verifiedCallbacks;
      throw error;
    } finally {
      this.disconnecting = false;
    }
  }

  listActiveSubscriptions(eventName = null, filterMatch = null) {
    // refresh_before is an advisory renewal hint returned to OpenAI (events/subscribe).
    // Never locally kill a working webhook subscription just because the remote scheduler
    // missed a refresh window; only remove on explicit events/unsubscribe or HTTP 410 Gone.
    return this.state.subscriptions.filter((s) => {
      if (eventName && s.name !== eventName) return false;
      if (typeof filterMatch === 'function' && !filterMatch(s)) return false;
      return true;
    });
  }

  eventsForLiveThreads() {
    const ids = new Set(this.state.threads.map(t => t.id));
    return this.state.eventsLog.filter(e => ids.has(e?.thread_id || 'main'));
  }

  recordEvent({ name, threadId, data }) {
    this.state.seq += 1;
    const seq = this.state.seq;
    const cursor = `cur_${seq}`;
    const eventId = `evt_${Date.now().toString(36)}_${seq}_${crypto.randomBytes(3).toString('hex')}`;
    const timestamp = nowIso();
    const envelope = {
      eventId,
      name,
      timestamp,
      data,
      cursor,
    };
    this.state.eventsLog.push({
      seq,
      cursor,
      eventId,
      name,
      thread_id: threadId || 'main',
      envelope,
      created_at: Date.now(),
    });
    if (this.state.eventsLog.length > MAX_EVENTS_LOG) {
      this.state.eventsLog = this.state.eventsLog.slice(-MAX_EVENTS_LOG);
    }
    void this.save();
    return envelope;
  }

  getLatestCursor() {
    return this.state.seq > 0 ? `cur_${this.state.seq}` : null;
  }

  getEventsAfterCursor(cursor, eventName, filterFn) {
    if (!cursor) return { events: [], truncated: false, latestCursor: this.getLatestCursor() };
    const m = /^cur_(\d+)$/.exec(String(cursor));
    if (!m) return { events: [], truncated: true, latestCursor: this.getLatestCursor() };
    const afterSeq = Number(m[1]);
    const oldest = this.state.eventsLog[0];
    const truncated = Boolean(oldest && afterSeq < oldest.seq - 1);
    const events = this.state.eventsLog
      .filter((entry) => entry.seq > afterSeq && entry.name === eventName && (!filterFn || filterFn(entry)))
      .map((entry) => entry.envelope);
    return { events, truncated, latestCursor: this.getLatestCursor() };
  }

  recordDeliveryOutcome(subId, { accepted, status }) {
    const sub = this.state.subscriptions.find((s) => s.id === subId);
    if (!sub) return;
    sub.last_status = status;
    if (accepted) {
      sub.last_delivered_at = nowIso();
      sub.failure_count = 0;
    } else {
      sub.failure_count = (sub.failure_count || 0) + 1;
    }
    void this.save();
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
    let expiredSubs = 0;
    let prunedEvents = 0;
    let expiredInteractions = 0;
    let prunedInteractions = 0;
    let stateMutated = false;

    const keptSubs = [...this.state.subscriptions];
    const keptEvents = this.eventsForLiveThreads().filter((e) => (now - (e.created_at || 0)) <= MAX_EVENT_AGE_MS);
    prunedEvents = this.state.eventsLog.length - keptEvents.length;

    const expiredIso = new Date(now).toISOString();
    for (const item of this.state.interactions) {
      if (item?.status !== 'pending') continue;
      const ts = toMs(item.updated_at || item.created_at);
      if (!Number.isFinite(ts) || (now - ts) <= interactionRetentionMs) continue;
      expiredInteractions += 1;
      if (!dryRun) {
        item.status = 'expired';
        item.updated_at = expiredIso;
        item.resolution = {
          action_id: 'timeout_expired',
          label: '已超时过期',
          note: '超过保留期自动关闭',
          responded_at: expiredIso,
        };
        stateMutated = true;
      }
    }

    const staleRunsCleared = sweepStaleRuns(this, 'dots', { now, staleRunMs, dryRun });
    if (staleRunsCleared && !dryRun) stateMutated = true;

    let expiredCallbacks = 0;
    for (const [k, ts] of Object.entries(this.state.verifiedCallbacks || {})) {
      if (now - Number(ts || 0) > 24 * 60 * 60 * 1000) {
        expiredCallbacks += 1;
        if (!dryRun) {
          delete this.state.verifiedCallbacks[k];
          stateMutated = true;
        }
      }
    }

    const keptInts = (this.state.interactions || []).filter((it) => {
      if (it?.status !== 'pending') {
        const ts = toMs(it?.updated_at || it?.created_at);
        if (Number.isFinite(ts) && (now - ts) > terminalInteractionRetentionMs) { prunedInteractions += 1; stateMutated = true; return false; }
      }
      return true;
    });
    if (!dryRun && (expiredSubs > 0 || prunedEvents > 0 || stateMutated)) {
      this.state.subscriptions = keptSubs;
      this.state.eventsLog = keptEvents;
      this.state.interactions = keptInts;
      await this.save();
    }

    const { mediaRemoved, staleTmpRemoved, bytesSaved, fileErrors } = await pruneCompanionFiles(
      this, { now, mediaRetentionMs, staleTmpMs, dryRun },
    );

    return {
      ok: fileErrors === 0,
      file_errors: fileErrors,
      dry_run: Boolean(dryRun),
      expired_subscriptions: expiredSubs,
      pruned_events: prunedEvents,
      pruned_media: mediaRemoved,
      bytes_saved: bytesSaved,
      bytesSaved,
      expired_interactions: expiredInteractions,
      pruned_interactions: prunedInteractions,
      stale_runs_cleared: staleRunsCleared,
      stale_tmp_removed: staleTmpRemoved,
      expired_callbacks: expiredCallbacks,
    };
  }

  _pruneThreadMessages(threadId) {
    const threadMsgs = this.state.messages.filter((m) => m.thread_id === threadId);
    if (threadMsgs.length <= MAX_MESSAGES_PER_THREAD) return;
    const dropSet = new Set(chronologicalCompanionMessages(threadMsgs)
      .slice(0, threadMsgs.length - MAX_MESSAGES_PER_THREAD));
    this.state.messages = this.state.messages.filter((message) => !dropSet.has(message));
  }
}
