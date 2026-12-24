import { discoveryEndpoint, discoveryHeaders } from './engines/harness-catalog.mjs';
import { companionTaskThread } from './companions/gemini-channels.mjs';
import { companions } from '../public/companion-identity.js';
import { isAwaitingCompanionReply } from '../public/companion-content.js';
import { companionDeadline } from './companions/deadline.mjs';
import { statusSignal } from './companions/progress.mjs';
import { approvalDelay, approvalTurn, markApproval } from './companions/approval.mjs';
import { companionFrame } from './companions/stream.mjs';
import { taskUploadPath, taskImagePath, stageTaskAttachments, taskReply } from './companions/result-media.mjs';
import { isSafeLocalPath, loadForbiddenMounts } from './lifecycle-maintenance.mjs';
import { DatabaseSync } from 'node:sqlite';
import { ledgerReceiptFile } from './ledger-reference-scan.mjs';
import {
  CWEB_HANDOFF_START, CWEB_HANDOFF_END, stripHandoffBlocks, stripHandoffSnippet, extractUserItemText,
  extractTurnConversationSummary, historyText,
} from './handoff-context.mjs';
import { archivedTurns, selectHistory, summarizeHistory, summarizeReadyHistory, turnKey } from './handoff-history.mjs';
export { CWEB_HANDOFF_START, CWEB_HANDOFF_END, stripHandoffBlocks };
import { terminalTurnEvent } from './terminal-turn-event.mjs';
import { removeOwnedLocalTree, inspectOwnedLocalTree } from './local-tree-removal.mjs';
import { readAgyFinalReply, readTranscriptDelta } from './transcript-delta.mjs';
import { SharedJsonReader } from './shared-json-reader.mjs';
import { ColdTurnArchive } from './cold-turn-archive.mjs';
import { timestampMs, conversationActivityTime, externalTurnUpdatedAt, compareThreadRecency } from '../public/thread-recency.js';
import fs from 'node:fs';
import { agyFailureMessage } from './external-live-status.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { chmod, mkdir, open as openFile, readdir, rename, rm, readFile, stat as statFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomUUID } from 'node:crypto';
import { sanitizedCodexEnv } from './codex-client.mjs';
import { mergeTurnPage, encodeCursor, decodeCursor } from './external-history.mjs';
import { SHARED_MCP_NAME } from './shared-mcp.mjs';
import { ensureSharedMcpConfig, sharedMcpScript } from './shared-mcp-config.mjs';
import { CustomProviderStore, buildDshCompactionConfig, dshApiKeyEnvForProvider, dshColabPolicy, dshModelEfforts, resolveDshModelEffort, isCustomModel } from './custom-providers.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dshHasBackgroundWork } from './dsh-background.mjs';
import {
  AGY_MODELS,
  COMPANION_ENGINES,
  COMPANION_MODELS,
  DEFAULT_REASONING_EFFORTS,
  buildModelEntry,
  isCompanionEngine,
  isCompanionModel,
  isExternalModel,
  parseExternalModel,
  engineIdForModel,
} from './engines/catalog.mjs';
export {
  AGY_MODELS,
  COMPANION_ENGINES,
  COMPANION_MODELS,
  isCompanionEngine,
  isCompanionModel,
  DEFAULT_REASONING_EFFORTS,
  buildModelEntry,
  isExternalModel,
  parseExternalModel,
  engineIdForModel,
};
import {
  AgyAcpSessionPool,
  estimateCronExtraStallMs,
  normalizeAgyElicitationQuestions,
  buildAgyElicitationContent,
  pickAgyPermissionOutcome,
  buildAgyPromptBlocks,
  detectSupportedImageMimeType,
  isSupportedRasterImageFile,
  sanitizeAgyConversationMedia,
  inferAgyAcpToolIdentity,
  extractAgyAutoReview,
  extractAgyAcpToolOutput,
  buildEditArgsPreviewDiffs,
  isAgySessionNotFoundError,
  compactLegacyAgyWholeFileDiff,
  ownedProcessGroups,
  signalOwnedProcessGroup,
  terminateChildProcessTree,
  inspectChildTreeActivity,
} from './agy-acp-client.mjs';
import {
  readSharedOperationalRulesSync,
  resolveAgySkillRoots,
  resolveDshSkillRoots,
  scanSkillsFromRootsSync,
} from './shared-skills.mjs';
import {
  EngineFingerprintTracker,
  inspectInstalledDshRuntimeSync,
} from './engines/discovery.mjs';
import { buildDshCordisPatchEntries } from './engines/dsh-runtime.mjs';
const MEMORYBRIDGE_SPOOL_MODULE_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'memorybridge-spool.mjs')).href;
const DSH_UPSTREAM_MODULE_URL = new URL('./dsh-upstream.mjs', import.meta.url).href;
const DSH_BACKGROUND_MODULE_URL = new URL('./dsh-background.mjs', import.meta.url).href;
const DSH_HTTP_TIMEOUT_MODULE_URL = new URL('./dsh-http-timeout.mjs', import.meta.url).href;
const DSH_RESPONSES_HISTORY_URL = new URL('./dsh-responses-history.mjs', import.meta.url).href;

const queueLockScope = new AsyncLocalStorage();
const ledgerLocations = new WeakMap();
const RECOVERABLE_AGY_IMAGE_ERROR_RE = /(?:^|\b)INVALID_ARGUMENT(?:\s*\(code\s*400\))?\s*:\s*Unable to process input (?:image|media|audio|video|document|pdf)\b|Invalid prompt:\s*prompt\[\d+\]:\s*(?:image|audio|resource)\b/i;

const PLAN_APPROVAL_NEGATIVE_RE = /(?:先别|不要|不用|别执行|别改|暂缓|等一下|等等|先等|先查|先看|先不|不行|不对|修改|改一下|改一改|调整一下|调整|重写|重新规划|补充一下|换个|换一|为什么|怎么|为何|是否|[?？]|\b(?:no|nope|wait|hold|stop|don'?t|do\s+not|change|revise|modify|rethink|but|except)\b)/i;
const PLAN_APPROVAL_TOKEN_RE = /^(?:(?:好|好的|好嘞|好哒|行|行吧|可以|没问题|同意|批准|确认|就这么办|就按这个|按计划|按此计划|按这个|全做了|都做了|直接做|直接改|直接执行|开始执行|立即执行|开始|执行|开干|动手|推进|落地|继续|ok+|okay|yes|yep|yeah|sure|lgtm|approve(?:d)?|proceed|go\s+ahead|execute|implement|do\s+it|run\s+it|ship\s+it)(?:(?:该|这个|此|这份)?计划)?(?:[\s，,。！!、~～]*(?:吧|啦|呀|啊|了|执行|直接执行|开始执行|直接开始|开始|直接做|直接改|按计划执行|按计划|按此计划|全做了|都做了|继续|动手|开干|推进|落地|并验证|验证|去吧|就好|即可|同意|批准|确认|(?:该|这个|此|这份)?计划|ok+|yes|please|now|it|all|and|verify|execute|implement|proceed))*[\s，,。！!、~～]*)$/i;

export function isAgyPlanArtifactPath(filePath, geminiHome = '') {
  const raw = String(filePath || '').trim().replace(/\\/g, '/');
  if (!raw) return false;
  if (/(?:^|\/)antigravity-cli\/brain\/[^/]+\//i.test(raw)) return true;
  if (geminiHome) {
    const brainRoot = path.resolve(String(geminiHome), 'antigravity-cli', 'brain').replace(/\\/g, '/');
    const resolved = path.isAbsolute(raw) ? path.resolve(raw).replace(/\\/g, '/') : '';
    if (resolved && resolved.startsWith(`${brainRoot}/`)) return true;
  }
  return false;
}

export function isPlanApprovalConfirmation(text) {
  const stripped = String(text || '')
    .replace(/^\[Workspace Snapshot[^\n]*\](?:\n[^\n]+)*\n\n/, '')
    .trim();
  if (!stripped || stripped.length > 80 || stripped.startsWith('/')) return false;
  if (PLAN_APPROVAL_NEGATIVE_RE.test(stripped)) return false;
  return PLAN_APPROVAL_TOKEN_RE.test(stripped);
}


function finitePosInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

function queueInputFingerprint(item) {
  return createHash('sha256').update(JSON.stringify([Array.isArray(item?.input) ? item.input : [], String(item?.text || '')])).digest('hex');
}

function normalizeAgyStepChecklist(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const out = [];
  for (const raw of rawSteps) {
    if (!raw || typeof raw !== 'object') continue;
    const step = String(raw.title || raw.step || raw.content || raw.text || '').trim();
    if (!step) continue;
    const st = String(raw.status?.type || raw.status || 'pending').trim().toLowerCase();
    let status = 'pending';
    if (st === 'done' || st === 'completed' || st === 'complete') status = 'completed';
    else if (st === 'in_progress' || st === 'inprogress' || st === 'running' || st === 'active') status = 'inProgress';
    else if (st === 'skipped') status = 'skipped';
    else if (st === 'failed' || st === 'error') status = 'failed';
    out.push({ step, status });
  }
  return out;
}

export function createAgyLegStreamState() {
  return {
    messageSegIndex: 0,
    activeMessageId: null,
    activeMessageStepKey: null,
    needNewMessageSeg: false,
    reasoningSegIndex: 0,
    activeReasoningId: null,
    activeReasoningStepKey: null,
    needNewReasoningSeg: false,
    sawTerminalResult: false,
    sawAsyncWaitInTurn: false,
    sawPotentialAsyncToolInTurn: false,
    pendingBackgroundTasks: new Map(),
    activeAsyncWaits: new Map(),
    acpToolCalls: new Map(),
    acpUsageStepSeq: 0,
    lastBackgroundLogActivityAt: 0,
  };
}

export function normalizeAgyTimerCondition(rawValue) {
  const val = String(rawValue ?? '').replace(/^"|"$/g, '').trim();
  if (!val) return '';
  const lower = val.toLowerCase();
  if (lower === 'never') return 'never';
  if (lower === 'any') return 'any';
  return val;
}

function matchesAgyTaskOrSender(targetId, candidate) {
  const a = String(targetId || '').trim();
  const b = String(candidate || '').trim();
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

export function expireElapsedAgyAsyncWaits(state, now = Date.now(), onExpire = null) {
  if (!state?.activeAsyncWaits?.size) return;
  for (const [waitId, waitInfo] of [...state.activeAsyncWaits.entries()]) {
    if (waitInfo.expiresAtMs > 0 && now >= waitInfo.expiresAtMs) {
      state.activeAsyncWaits.delete(waitId);
      if (typeof onExpire === 'function') onExpire(waitId, waitInfo);
    }
  }
}

function clearAgyAsyncWaitsByTaskId(state, completedTaskId) {
  const target = String(completedTaskId || '').trim();
  if (!target || !state?.activeAsyncWaits?.size) return;
  for (const [waitId, waitInfo] of [...state.activeAsyncWaits.entries()]) {
    if (waitInfo.taskId && matchesAgyTaskOrSender(waitInfo.taskId, target)) {
      state.activeAsyncWaits.delete(waitId);
    }
  }
}

function stripAgyGenericHeader(text) {
  let out = String(text || '');
  for (;;) {
    const next = out.replace(/^(?:Created At:[^\r\n]*\r?\n(?:Completed At:[^\r\n]*\r?\n)?)/, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Match an authentic AGY background-task launch envelope at output start, ignoring completed/arbitrary stdout. */
export function extractAgyBackgroundTaskLaunch(rawText) {
  const src = String(rawText || '');
  if (!src) return null;
  if (/^Created At:[^\r\n]*\r?\nCompleted At:/i.test(src)) return null;
  const body = src.replace(/^(?:Created At:[^\r\n]*\r?\n)+/i, '');
  if (/^(?:Completed At:|Command exited with code\s+-?\d+\b)/i.test(body)) return null;
  const match = body.match(/^Tool is running as a background task with task id:\s*([^\s\r\n"]+)/i);
  return match ? match[1] : null;
}

export function recordAgyAsyncToolWait(
  state,
  { toolId, rawName, rawArgs, rawOutStr = '', failed = false, stepNum = null, defaultToolStallMs = 900_000, now = Date.now() },
) {
  if (!state?.activeAsyncWaits) return;
  if (failed) {
    state.activeAsyncWaits.delete(toolId);
    return;
  }
  const toolLower = String(rawName || '').toLowerCase();
  if (!/^(schedule|invoke_subagent|swarm|swarm_wait)$/.test(toolLower)) return;
  const existing = state.activeAsyncWaits.get(toolId);
  const parsedArgs = parseToolObjectArgs(rawArgs);
  const durSec = Number(parsedArgs.DurationSeconds ?? parsedArgs.duration_seconds ?? 0);
  const hasExplicitDuration = toolLower === 'schedule' && Number.isFinite(durSec) && durSec > 0;
  const cronExpr = String(parsedArgs.CronExpression ?? parsedArgs.cron_expression ?? '').trim();
  let extraStallMs = 0;
  if (toolLower === 'schedule') {
    if (parsedArgs.IsDaemon === true || parsedArgs.is_daemon === true) return;
    if (hasExplicitDuration) extraStallMs = durSec * 1000 + 60_000;
    else if (cronExpr) extraStallMs = estimateCronExtraStallMs(cronExpr);
    else if (existing?.extraStallMs) extraStallMs = existing.extraStallMs;
  } else if (toolLower === 'swarm') {
    if (String(parsedArgs.action || '').trim().toLowerCase() !== 'add') return;
    extraStallMs = 3_600_000;
  } else if (toolLower === 'swarm_wait') {
    extraStallMs = 3_600_000;
  } else if (toolLower === 'invoke_subagent') {
    extraStallMs = 1_800_000;
  }
  const rawMaxIter = parsedArgs.MaxIterations ?? parsedArgs.max_iterations;
  const maxIterations = toolLower === 'schedule'
    ? (hasExplicitDuration ? 1 : (rawMaxIter !== undefined ? finitePosInt(rawMaxIter, 1) : (existing?.maxIterations || 1)))
    : 1;
  const launchedTaskId = extractAgyBackgroundTaskLaunch(rawOutStr);
  const taskId = launchedTaskId || (existing?.taskId || '');
  const promptText = String(parsedArgs.Prompt ?? parsedArgs.prompt ?? '').replace(/^"|"$/g, '').trim();
  const parsedTimerCond = toolLower === 'schedule'
    ? normalizeAgyTimerCondition(parsedArgs.TimerCondition ?? parsedArgs.timer_condition)
    : '';
  const timerCondition = parsedTimerCond || (existing?.timerCondition || '');
  const argSig = toolLower === 'schedule'
    ? JSON.stringify([hasExplicitDuration ? durSec : 0, cronExpr, promptText])
    : '';
  const createdAtMs = existing?.createdAtMs || now;
  const isOneShotSchedule = toolLower === 'schedule' && (hasExplicitDuration || Boolean(existing?.isOneShotSchedule)) && !cronExpr;
  const expiresAtMs = isOneShotSchedule && extraStallMs > 0
    ? createdAtMs + extraStallMs
    : now + Math.max(defaultToolStallMs, extraStallMs) + 60_000;
  state.sawAsyncWaitInTurn = true;
  state.activeAsyncWaits.set(toolId, {
    toolId,
    toolName: toolLower,
    taskId,
    timerCondition,
    argSig: argSig || existing?.argSig || '',
    stepNum,
    createdAtMs,
    expiresAtMs,
    extraStallMs,
    isOneShotSchedule,
    maxIterations,
    triggersSeen: existing?.triggersSeen || 0,
  });
}

function reconcileAgyAsyncToolManagement(
  state,
  { rawName, rawArgs, rawOutStr = '', isDone = false, completePendingBackgroundTask = null },
) {
  if (!state) return;
  const nameLower = String(rawName || '').toLowerCase();
  const outCancelMatch = isDone ? String(rawOutStr || '').match(/Task\s+"([^"]+)"\s+(?:cancelled|killed)\.?/i) : null;
  const outTerminalStatusMatch = isDone
    ? String(rawOutStr || '').match(/Task:\s*(\S+)[\s\S]*?Status:\s*(?:COMPLETED|DONE|FAILED|CANCELLED|EXITED)\b/i)
    : null;
  if (nameLower === 'manage_task' || outCancelMatch || outTerminalStatusMatch) {
    const parsedArgs = parseToolObjectArgs(rawArgs);
    const argTaskId = String(parsedArgs.TaskId ?? parsedArgs.task_id ?? '').replace(/^"|"$/g, '').trim();
    const targetTaskId = argTaskId || outCancelMatch?.[1] || outTerminalStatusMatch?.[1] || '';
    const action = String(parsedArgs.Action ?? parsedArgs.action ?? '').replace(/^"|"$/g, '').trim().toLowerCase();
    const isKill = action === 'kill' || Boolean(outCancelMatch);
    const isTerminal = isDone && (isKill || Boolean(outTerminalStatusMatch) || /cancelled|killed|Status:\s*(?:COMPLETED|DONE|FAILED|CANCELLED|EXITED)/i.test(rawOutStr));
    const matchesTask = (tid) => !targetTaskId || (Boolean(tid) && (tid === targetTaskId || tid.endsWith(`/${targetTaskId}`) || targetTaskId.endsWith(`/${tid}`)));
    if (state.pendingBackgroundTasks?.size > 0) {
      for (const bg of [...state.pendingBackgroundTasks.values()]) {
        if (matchesTask(bg.taskId)) {
          bg.managedExplicitly = true;
          if (isTerminal) completePendingBackgroundTask?.(bg, isKill ? 130 : 0);
        }
      }
    }
    if (isTerminal && state.activeAsyncWaits?.size > 0) {
      for (const [waitId, waitInfo] of [...state.activeAsyncWaits.entries()]) {
        if (waitInfo.taskId && matchesTask(waitInfo.taskId)) {
          state.activeAsyncWaits.delete(waitId);
        }
      }
    }
  } else if (nameLower === 'manage_subagents' && isDone && state.activeAsyncWaits?.size > 0) {
    const parsedArgs = parseToolObjectArgs(rawArgs);
    const action = String(parsedArgs.Action ?? parsedArgs.action ?? '').replace(/^"|"$/g, '').trim().toLowerCase();
    if (action === 'kill_all' || action === 'kill' || /no active (?:direct )?subagents/i.test(rawOutStr)) {
      for (const [waitId, waitInfo] of [...state.activeAsyncWaits.entries()]) {
        if (waitInfo.toolName === 'invoke_subagent') {
          state.activeAsyncWaits.delete(waitId);
        }
      }
    }
  }
}

function computeAgyEffectiveStallMs(state, { procActivity, hasActiveToolItem, streamStallMs, toolStallMs, now = Date.now() }) {
  expireElapsedAgyAsyncWaits(state, now);
  let maxAsyncWaitMs = 0;
  if (state?.activeAsyncWaits?.size > 0) {
    for (const w of state.activeAsyncWaits.values()) {
      maxAsyncWaitMs = Math.max(maxAsyncWaitMs, w.extraStallMs || toolStallMs);
    }
  }
  const hasActiveToolOrAsync = Boolean(
    procActivity?.hasToolSubprocess
    || hasActiveToolItem
    || state?.pendingBackgroundTasks?.size > 0
    || state?.activeAsyncWaits?.size > 0,
  );
  return hasActiveToolOrAsync ? Math.max(toolStallMs, maxAsyncWaitMs) : streamStallMs;
}

function completeAgyPendingBackgroundTask(state, bg, { itemsById, completedItemIds, upsertItem, exitCode = 0 }) {
  if (!bg || !state?.pendingBackgroundTasks?.has(bg.cmdId)) return;
  syncAgyBackgroundTaskLogSync(bg, itemsById, upsertItem);
  const rem = bg.decoder.end();
  const cmdItem = itemsById.get(bg.cmdId);
  state.pendingBackgroundTasks.delete(bg.cmdId);
  clearAgyAsyncWaitsByTaskId(state, bg.taskId);
  if (cmdItem) {
    const nextOut = rem ? `${cmdItem.aggregatedOutput || ''}${rem}` : cmdItem.aggregatedOutput;
    const nextItem = {
      ...cmdItem,
      aggregatedOutput: nextOut,
      status: exitCode === 0 ? 'completed' : 'failed',
      exitCode,
    };
    if (!completedItemIds?.has(cmdItem.id)) {
      upsertItem(nextItem, true);
    }
  }
}

function isAgyScheduleTaskOutput(cleanOut) {
  return /(?:^|\r?\n)Task Description:\s*(?:Timer|Cron)\s*:/i.test(String(cleanOut || ''));
}

function takeMatchingBaselineAgyTool(queue, { cleanOut = '', isShellBg = false, isScheduleBg = false } = {}) {
  if (!Array.isArray(queue) || queue.length === 0) return null;
  if (isScheduleBg) {
    const schedIdx = queue.findIndex((t) => String(t?.name || '').toLowerCase() === 'schedule');
    if (schedIdx >= 0) return queue.splice(schedIdx, 1)[0];
  }
  if (isShellBg) {
    const descMatch = String(cleanOut || '').match(/Task Description:\s*([^\r\n]+)/i);
    const expectedCmd = descMatch ? descMatch[1].trim() : '';
    const isShellTool = (t) => /^(run_command|bash|sh|execute_command)$/i.test(String(t?.name || ''));
    if (expectedCmd) {
      const exactIdx = queue.findIndex((t) => {
        if (!isShellTool(t)) return false;
        const cmd = String(t?.args?.CommandLine || t?.args?.command_line || t?.args?.command || '').trim();
        return Boolean(cmd && (cmd === expectedCmd || cmd.includes(expectedCmd) || expectedCmd.includes(cmd)));
      });
      if (exactIdx >= 0) return queue.splice(exactIdx, 1)[0];
    }
    const shellIdx = queue.findIndex(isShellTool);
    if (shellIdx >= 0) return queue.splice(shellIdx, 1)[0];
  }
  return queue.shift() || null;
}

function findOrReopenAgyBgCommandItem(
  state,
  { legTurnId, expectedCmd = '', cwd = '', fallbackStep = 'step', taskId = '', cleanOut = '', itemsById, completedItemIds, upsertItem },
) {
  const prefix = `${legTurnId}:`;
  const candidates = [...itemsById.values()]
    .filter((item) => item?.type === 'commandExecution' && item.id.startsWith(prefix) && !state?.pendingBackgroundTasks?.has(item.id))
    .reverse();
  const cmdMatches = (item) => Boolean(
    expectedCmd && item.command && (item.command === expectedCmd || item.command.includes(expectedCmd) || expectedCmd.includes(item.command)),
  );
  const picked = candidates.find((item) => item.status === 'inProgress' && cmdMatches(item))
    || candidates.find((item) => item.status === 'inProgress')
    || candidates.find((item) => item.status === 'completed' && !item.aggregatedOutput && cmdMatches(item))
    || candidates.find((item) => item.status === 'completed' && cmdMatches(item))
    || candidates.find((item) => item.status === 'completed' && !item.aggregatedOutput)
    || null;
  if (picked) {
    if (picked.status !== 'inProgress') {
      completedItemIds?.delete(picked.id);
      return upsertItem({
        ...picked,
        status: 'inProgress',
        exitCode: null,
        aggregatedOutput: cleanOut || picked.aggregatedOutput || null,
      }, false);
    }
    return picked;
  }
  const safeTaskSuffix = String(taskId || '').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(-24) || 'task';
  return upsertItem({
    type: 'commandExecution',
    id: `${legTurnId}:bg-cmd:${fallbackStep}:${safeTaskSuffix}`,
    pluginId: null,
    scriptPath: null,
    command: expectedCmd || 'run_command',
    cwd,
    processId: null,
    source: 'agent',
    status: 'inProgress',
    commandActions: [],
    aggregatedOutput: cleanOut || null,
    exitCode: null,
    durationMs: null,
  }, false);
}

function registerAgyBackgroundTask(state, { cmdId, outputText, taskId, logPath = '', stepNum = null, itemsById, upsertItem }) {
  if (!state?.pendingBackgroundTasks || !cmdId || !taskId || state.pendingBackgroundTasks.has(cmdId)) return;
  const partialMatch = String(outputText || '').match(/(?:Partial output \(\d+ lines\)|Log output):\r?\n([\s\S]*)$/i);
  const initialOffset = partialMatch ? Buffer.byteLength(partialMatch[1], 'utf8') : 0;
  const bgEntry = {
    cmdId,
    taskId,
    logPath,
    offset: initialOffset,
    decoder: new StringDecoder('utf8'),
    stepNum,
    managedExplicitly: false,
  };
  state.sawAsyncWaitInTurn = true;
  state.pendingBackgroundTasks.set(cmdId, bgEntry);
  if (syncAgyBackgroundTaskLogSync(bgEntry, itemsById, upsertItem)) {
    state.lastBackgroundLogActivityAt = Date.now();
  }
}

function createAgySegmentEmitter({ turnId, state, itemsById, completedItemIds, upsertItem, emit }) {
  const closeActiveReasoning = () => {
    if (!state.activeReasoningId) return;
    const prevReasoning = itemsById.get(state.activeReasoningId);
    if (prevReasoning && !completedItemIds?.has(prevReasoning.id)) {
      upsertItem(prevReasoning, true);
    }
    state.activeReasoningId = null;
    state.activeReasoningStepKey = null;
    state.needNewReasoningSeg = true;
  };

  let leadingWhitespace = '';
  const closeActiveMessageAsCommentary = () => {
    leadingWhitespace = '';
    if (!state.activeMessageId) return;
    const prevMsg = itemsById.get(state.activeMessageId);
    if (prevMsg) {
      prevMsg.phase = 'commentary';
      upsertItem(prevMsg, !completedItemIds?.has(prevMsg.id));
    }
    state.activeMessageId = null;
    state.activeMessageStepKey = null;
    state.needNewMessageSeg = true;
  };

  const appendReasoningDelta = (delta, stepKey = null) => {
    if (!delta) return;
    const reasonId = (state.activeReasoningId && !state.needNewReasoningSeg)
      ? state.activeReasoningId
      : (() => {
          const idx = state.activeReasoningId || state.needNewReasoningSeg ? (state.reasoningSegIndex + 1) : state.reasoningSegIndex;
          state.reasoningSegIndex = idx;
          state.activeReasoningId = idx === 0 ? `${turnId}:reasoning` : `${turnId}:reasoning:${idx}`;
          state.activeReasoningStepKey = stepKey;
          state.needNewReasoningSeg = false;
          return state.activeReasoningId;
        })();
    const existing = itemsById.get(reasonId) || { type: 'reasoning', id: reasonId, summary: [''], content: [] };
    existing.summary = [(existing.summary?.[0] || '') + delta];
    upsertItem(existing, false);
    emit('item/reasoning/summaryTextDelta', { itemId: reasonId, delta });
  };

  const appendMessageDelta = (delta, stepKey = null) => {
    if (!delta) return;
    // Buffer a leading newline until a visible chunk actually starts a message.
    if (!state.activeMessageId || state.needNewMessageSeg) {
      if (!delta.trim()) {
        leadingWhitespace = (leadingWhitespace + delta).slice(-4096);
        return;
      }
      delta = leadingWhitespace + delta;
      leadingWhitespace = '';
    }
    const msgId = (state.activeMessageId && !state.needNewMessageSeg)
      ? state.activeMessageId
      : (() => {
          const idx = state.activeMessageId || state.needNewMessageSeg ? (state.messageSegIndex + 1) : state.messageSegIndex;
          state.messageSegIndex = idx;
          state.activeMessageId = idx === 0 ? `${turnId}:message` : `${turnId}:message:${idx}`;
          state.activeMessageStepKey = stepKey;
          state.needNewMessageSeg = false;
          return state.activeMessageId;
        })();
    const existing = itemsById.get(msgId) || {
      type: 'agentMessage',
      id: msgId,
      text: '',
      phase: null,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    existing.text += delta;
    upsertItem(existing, false);
    emit('item/agentMessage/delta', { itemId: msgId, delta });
  };

  return { closeActiveReasoning, closeActiveMessageAsCommentary, appendReasoningDelta, appendMessageDelta,
    discardBlankPrefix() { leadingWhitespace = ''; } };
}

function agySubagentStatus(value) {
  const status = String(value || '').toLowerCase();
  if (/kill|cancel|abort|interrupt/.test(status)) return 'cancelled';
  if (/fail|err/.test(status)) return 'failed';
  if (/(?:^|[_\s-])(?:done|completed?|succeeded|success)(?:$|[_\s-])/.test(status)) return 'completed';
  if (/run|progress|pending|queue|wait/.test(status)) return 'running';
  // Missing/unknown child state is not a final report from that child.
  return 'running';
}

function terminalExternalCollabItem(item, turnStatus) {
  if (item?.type !== 'collabAgentToolCall' || !['completed', 'failed', 'interrupted'].includes(turnStatus)) return item;
  const active = status => ['inProgress', 'in_progress', 'running', 'pending'].includes(status);
  // Ending the owning turn establishes that this execution is no longer live,
  // not that a child succeeded (or failed). Only its own final report does that.
  const status = active(item.status) ? (turnStatus === 'failed' ? 'failed' : 'interrupted') : item.status;
  const childStatus = turnStatus === 'interrupted' ? 'cancelled' : 'shutdown';
  const reason = `${turnStatus === 'interrupted' ? '父轮已中断' : '父轮已结束'}；未收到子任务最终报告，子任务结果未知。`;
  let agentsStates = item.agentsStates;
  for (const [id, state] of Object.entries(item.agentsStates || {})) {
    if (!state || !active(state.status)) continue;
    if (agentsStates === item.agentsStates) agentsStates = { ...agentsStates };
    agentsStates[id] = { ...state, status: childStatus, completionUnknown: true, message: [state.message, reason].filter(Boolean).join('\n') };
  }
  return status !== item.status || agentsStates !== item.agentsStates
    ? { ...item, status, agentsStates, error: item.error || { code: 'EXTERNAL_CHILD_COMPLETION_UNCONFIRMED', message: reason } }
    : item;
}

function syncAgyBackgroundTaskLogSync(bgTask, itemsById, upsertItem) {
  if (!bgTask?.logPath) return false;
  const cmdItem = itemsById.get(bgTask.cmdId);
  if (!cmdItem) return false;
  let updated = false;
  try {
    const st = fs.statSync(bgTask.logPath);
    if (st.isFile() && st.size > bgTask.offset) {
      const toRead = st.size - bgTask.offset;
      const fd = fs.openSync(bgTask.logPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(toRead);
        let pos = 0;
        while (pos < toRead) {
          const n = fs.readSync(fd, buf, pos, toRead - pos, bgTask.offset + pos);
          if (!n) break;
          pos += n;
        }
        if (pos > 0) {
          bgTask.offset += pos;
          const chunk = bgTask.decoder.write(buf.subarray(0, pos));
          if (chunk) {
            const prev = cmdItem.aggregatedOutput || '';
            const sep = prev && !prev.endsWith('\n') && !chunk.startsWith('\n') ? '\n' : '';
            upsertItem({ ...cmdItem, aggregatedOutput: `${prev}${sep}${chunk}` }, false);
            updated = true;
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // ignore missing or transient log file errors
  }
  return updated;
}

function parseToolObjectArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  return {};
}

function classifyExternalToolItem({
  itemId,
  rawName,
  serverName = '',
  rawArgs = {},
  structuredResult = null,
  outputText = '',
  errorObj = null,
  failed = false,
  isDone = false,
  isMcpExplicit = false,
  defaultNamespace = 'external',
  durationMs = null,
}) {
  const status = failed ? 'failed' : (isDone ? 'completed' : 'inProgress');
  const args = parseToolObjectArgs(rawArgs);
  let toolName = String(rawName || 'tool').trim() || 'tool';
  let effectiveServer = String(serverName || '').trim();
  let effectiveArgs = rawArgs && typeof rawArgs === 'object' ? rawArgs : args;

  if (toolName === 'call_mcp_tool') {
    effectiveServer = String(args.ServerName || args.serverName || effectiveServer || SHARED_MCP_NAME);
    toolName = String(args.ToolName || args.toolName || toolName);
    effectiveArgs = args.Arguments ?? args.arguments ?? args;
    const innerArgs = parseToolObjectArgs(effectiveArgs);
    if (effectiveServer === SHARED_MCP_NAME && toolName === 'call_tool' && typeof innerArgs.name === 'string' && innerArgs.name.trim()) {
      toolName = innerArgs.name.trim().replace(/_[0-9a-f]{10}$/, '');
      effectiveArgs = innerArgs.arguments ?? innerArgs;
    }
    return {
      type: 'mcpToolCall',
      id: itemId,
      server: effectiveServer || SHARED_MCP_NAME,
      tool: toolName,
      status,
      arguments: effectiveArgs ?? {},
      appContext: null,
      mcpAppUi: null,
      pluginId: null,
      readOnlyHint: null,
      result: structuredResult,
      error: errorObj,
      durationMs,
    };
  }

  if ((effectiveServer === SHARED_MCP_NAME || /^(?:mcp__?)?cweb_chatgpt__?/.test(toolName)) && (/(?:^|__)call_tool$/.test(toolName) || /_cweb_chatgpt_call_tool$/.test(toolName)) && typeof args.name === 'string' && args.name.trim()) {
    effectiveServer = SHARED_MCP_NAME;
    toolName = args.name.trim().replace(/_[0-9a-f]{10}$/, '');
    effectiveArgs = args.arguments ?? args;
    isMcpExplicit = true;
  } else {
    const cwebSingleMatch = /^mcp_cweb_chatgpt_(.+)$/.exec(toolName);
    if (cwebSingleMatch) {
      effectiveServer = effectiveServer || SHARED_MCP_NAME;
      toolName = cwebSingleMatch[1];
      isMcpExplicit = true;
    } else {
      const dshMcpMatch = /^mcp__([A-Za-z0-9_-]+)__(.+)$/.exec(toolName);
      if (dshMcpMatch) {
        effectiveServer = effectiveServer || dshMcpMatch[1];
        toolName = dshMcpMatch[2];
        isMcpExplicit = true;
      }
    }
  }

  const isMcp = Boolean(
    isMcpExplicit
    || /^mcp[_:]/i.test(toolName)
    || toolName === 'call_tool'
    || toolName === 'search_tools'
    || (effectiveServer && !['antigravity', 'dsh', defaultNamespace].includes(effectiveServer)),
  );

  if (!isMcp && /^(write_file|edit_file|replace_file_content|multi_replace_file_content|write|edit|multi_edit|apply_patch|delete_file)$/i.test(toolName)) {
    const targetPath = String(args.Path || args.TargetFile || args.path || args.file_path || args.filePath || '');
    const kind = /write|create/i.test(toolName) ? { type: 'add' } : (/delete/i.test(toolName) ? { type: 'delete' } : { type: 'update' });
    const previewChanges = buildEditArgsPreviewDiffs(args, { toolName, kind: kind.type });
    const changes = previewChanges.length > 0
      ? previewChanges
      : [{ path: targetPath || toolName, kind, diff: outputText || '' }];
    return {
      type: 'fileChange',
      id: itemId,
      status,
      changes,
    };
  }

  if (!isMcp && /^(search_web|web_search|google_search|web_fetch)$/i.test(toolName)) {
    return {
      type: 'webSearch',
      id: itemId,
      query: String(args.query || args.q || args.search_term || args.Query || args.url || ''),
      status,
      results: [],
      action: effectiveArgs ?? {},
    };
  }

  if (!isMcp && /^(read_file|view_file|view_file_outline|view_code_item|grep_search|find_by_name|list_dir|list_resources|read_resource|read|glob|grep|ls|todo_write|ask_question|ask_user_question|enter_plan_mode|exit_plan_mode|goal_tracker|task_create|task_get|task_update|task_list|task_output|task_stop|agent|skill|load_deferred_tools|enter_worktree|exit_worktree|notebook_edit|manage_task|schedule|invoke_subagent|define_subagent|manage_subagents|send_message|swarm|post_message|read_board|swarm_wait|swarm_post_message|swarm_read_board|swarm_board_head)$/i.test(toolName)) {
    return {
      type: 'dynamicToolCall',
      id: itemId,
      namespace: defaultNamespace,
      tool: toolName,
      status,
      arguments: effectiveArgs ?? {},
      result: structuredResult,
      error: errorObj,
      contentItems: null,
      durationMs,
    };
  }

  return {
    type: 'mcpToolCall',
    id: itemId,
    server: effectiveServer || defaultNamespace,
    tool: toolName,
    status,
    arguments: effectiveArgs ?? {},
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: null,
    result: structuredResult,
    error: errorObj,
    durationMs,
  };
}

export function isUnmaterializedNativeHistory(error) {
  return /is not materialized yet; (?:includeTurns|thread\/(?:turns\/list|searchOccurrences)) is unavailable before first user message/.test(error?.message || '');
}
function isLegacyOrUnsupportedHistoryError(error) {
  const msg = String(error?.rpc?.message || error?.message || '');
  const code = Number(error?.rpc?.code ?? error?.code);
  return code === -32601 || /(?:legacy|paginated|historyMode|not supported yet|method not found)/i.test(msg);
}
function isMissingNativeRolloutError(error) {
  const msg = String(error?.rpc?.message || error?.message || '');
  return /no rollout found|thread .* not found|does not exist/i.test(msg);
}
function extractSearchableItemText(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.type === 'userMessage') return stripHandoffBlocks(extractUserItemText(item));
  if (item.type === 'agentMessage' || item.type === 'plan') return stripHandoffBlocks(String(item.text || ''));
  if (item.type === 'reasoning') {
    const parts = [
      ...(Array.isArray(item.summary) ? item.summary : [item.summary || '']),
      ...(Array.isArray(item.content) ? item.content : [item.content || '']),
      String(item.text || ''),
    ].filter(Boolean);
    return stripHandoffBlocks(parts.join('\n'));
  }
  if (item.type === 'commandExecution') {
    return stripHandoffBlocks([String(item.command || ''), String(item.aggregatedOutput || item.output || '')].filter(Boolean).join('\n'));
  }
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    const argsStr = typeof item.arguments === 'string' ? item.arguments : (item.arguments ? JSON.stringify(item.arguments) : '');
    const resStr = typeof item.result === 'string' ? item.result : (item.result ? JSON.stringify(item.result) : '');
    return stripHandoffBlocks([String(item.server || ''), String(item.tool || item.name || ''), argsStr, resStr, String(item.error?.message || '')].filter(Boolean).join('\n'));
  }
  if (item.type === 'fileChange' && Array.isArray(item.changes)) {
    return stripHandoffBlocks(item.changes.map((c) => `${c?.path || ''}\n${c?.diff || ''}`).join('\n'));
  }
  if (item.type === 'webSearch') {
    return stripHandoffBlocks(String(item.query || ''));
  }
  return '';
}
function collectTurnsSearchOccurrences(turns, query, { turnCursorPrefix = 'cweb-turn:' } = {}) {
  const cleanQuery = String(query || '').trim();
  const lowerQuery = cleanQuery.toLowerCase();
  if (!lowerQuery) return [];
  const occurrences = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    const turnId = String(turn?.turnId || turn?.id || '');
    if (!turnId) continue;
    const items = dedupeExternalTurnItems(Array.isArray(turn?.items) ? turn.items : []);
    for (const item of items) {
      const text = extractSearchableItemText(item);
      if (!text) continue;
      const lowerText = text.toLowerCase();
      let fromIdx = 0;
      let perItem = 0;
      while (perItem < 3) {
        const matchIdx = lowerText.indexOf(lowerQuery, fromIdx);
        if (matchIdx < 0) break;
        const snippetStart = Math.max(0, matchIdx - 40);
        const snippetEnd = Math.min(text.length, matchIdx + cleanQuery.length + 80);
        const snippet = text.slice(snippetStart, snippetEnd);
        const startUnit = matchIdx - snippetStart;
        occurrences.push({
          turnId,
          itemId: String(item?.id || ''),
          snippet,
          snippetMatchRange: { start: startUnit, end: startUnit + cleanQuery.length },
          turnCursor: `${turnCursorPrefix}${turnId}`,
        });
        perItem += 1;
        fromIdx = matchIdx + Math.max(1, cleanQuery.length);
      }
    }
  }
  return occurrences;
}
async function nativeHistoryPage(codex, method, params, { allowMissingRollout = false } = {}) {
  if (!codex || typeof codex.request !== 'function') {
    return { data: [], nextCursor: null };
  }
  try { return await codex.request(method, params); }
  catch (error) {
    if (isUnmaterializedNativeHistory(error) || (allowMissingRollout && isMissingNativeRolloutError(error))) {
      return { data: [], nextCursor: null };
    }
    if (method === 'thread/turns/list' && params?.threadId && isLegacyOrUnsupportedHistoryError(error)) {
      try {
        const readRes = await codex.request('thread/read', { threadId: params.threadId, includeTurns: true });
        const thread = readRes?.thread || readRes;
        const rawTurns = Array.isArray(thread?.turns) ? thread.turns : [];
        const ordered = String(params.sortDirection || 'desc').toLowerCase() === 'asc' ? rawTurns : [...rawTurns].reverse();
        const offset = typeof params.cursor === 'string' && params.cursor.startsWith('legacy:')
          ? Math.max(0, Number(params.cursor.slice(7)) || 0)
          : 0;
        const limit = Math.max(1, Number(params.limit) || 10);
        const slice = ordered.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        return {
          data: slice,
          nextCursor: nextOffset < ordered.length ? `legacy:${nextOffset}` : null,
        };
      } catch (readErr) {
        if (isUnmaterializedNativeHistory(readErr) || (allowMissingRollout && isMissingNativeRolloutError(readErr))) {
          return { data: [], nextCursor: null };
        }
      }
    }
    if (method === 'thread/searchOccurrences' && params?.threadId && (isLegacyOrUnsupportedHistoryError(error) || isMissingNativeRolloutError(error))) {
      if (isMissingNativeRolloutError(error)) {
        return { data: [], nextCursor: null };
      }
      try {
        const readRes = await codex.request('thread/read', { threadId: params.threadId, includeTurns: true });
        const thread = readRes?.thread || readRes;
        const rawTurns = Array.isArray(thread?.turns) ? thread.turns : [];
        const all = collectTurnsSearchOccurrences(rawTurns, params.searchTerm, { turnCursorPrefix: 'legacy-turn:' });
        const offset = typeof params.cursor === 'string' && params.cursor.startsWith('legacy-occ:')
          ? Math.max(0, Number(params.cursor.slice('legacy-occ:'.length)) || 0)
          : 0;
        const limit = Math.max(1, Number(params.limit) || 25);
        const slice = all.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        return {
          data: slice,
          nextCursor: nextOffset < all.length ? `legacy-occ:${nextOffset}` : null,
        };
      } catch (readErr) {
        if (isUnmaterializedNativeHistory(readErr) || isMissingNativeRolloutError(readErr)) {
          return { data: [], nextCursor: null };
        }
      }
    }
    throw error;
  }
}
const SAFE_THREAD_ID_RE = /^[A-Za-z0-9._-]+$/;

async function ensurePrivateDir(dirPath) {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dirPath, 0o700).catch(() => {});
  }
}

async function writePrivateFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  await ensurePrivateDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await openFile(tmpPath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

// Model catalogs (AGY_MODELS, DEFAULT_REASONING_EFFORTS)
// now live in ./engines/catalog.mjs and are re-exported above.

function finiteNonNegInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function normalizeExternalStepUsage(raw, { engine = '' } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const input = finiteNonNegInt(raw.input_tokens ?? raw.inputTokens ?? raw.promptTokenCount ?? raw.prompt_tokens ?? raw.input);
  const cachedInput = finiteNonNegInt(
    raw.input_tokens_details?.cached_tokens
    ?? raw.prompt_tokens_details?.cached_tokens
    ?? raw.cachedReadTokens
    ?? raw.cache_read_tokens
    ?? raw.cacheReadTokens
    ?? raw.cache_read_input_tokens
    ?? raw.cached_input_tokens
    ?? raw.cachedInputTokens
    ?? raw.cachedContentTokenCount
    ?? raw.cacheRead,
  );
  const cacheWriteInput = finiteNonNegInt(
    raw.cachedWriteTokens
    ?? raw.cache_creation_input_tokens
    ?? raw.cache_write_tokens
    ?? raw.cacheWriteTokens
    ?? raw.cache_write_input_tokens
    ?? raw.cacheWriteInputTokens
    ?? raw.cacheWrite,
  ) ?? 0;
  const explicitTotalInput = finiteNonNegInt(raw.total_input_tokens ?? raw.totalInputTokens);
  const output = finiteNonNegInt(raw.output_tokens ?? raw.outputTokens ?? raw.candidatesTokenCount ?? raw.completion_tokens ?? raw.output) ?? 0;
  const reasoning = finiteNonNegInt(
    raw.output_tokens_details?.reasoning_tokens
    ?? raw.output_tokens_details?.thinking_tokens
    ?? raw.completion_tokens_details?.reasoning_tokens
    ?? raw.thoughtTokens
    ?? raw.thinking_tokens
    ?? raw.thinkingTokens
    ?? raw.reasoning_tokens
    ?? raw.reasoningTokens
    ?? raw.thoughtsTokenCount
    ?? raw.reasoning_output_tokens
    ?? raw.reasoningOutputTokens,
  ) ?? 0;
  const explicitTotal = finiteNonNegInt(raw.total_tokens ?? raw.totalTokens ?? raw.totalTokenCount);
  if (input === null && explicitTotalInput === null) return null;
  // OpenAI/Gemini input includes cache. Official ACP v1 usage
  // (`cachedReadTokens`/`cachedWriteTokens`), Native Harness,
  // Anthropic and pi-ai report disjoint input + cache counters. Gemini candidates
  // excludes thoughts; OpenAI output includes reasoning. Preserve unknown cache
  // instead of inventing 0% hits.
  const hasAcpDisjointCacheFields = raw.cachedReadTokens !== undefined || raw.cachedWriteTokens !== undefined;
  let includesCache;
  if (raw.inputIncludesCache === true) {
    includesCache = true;
  } else if (hasAcpDisjointCacheFields) {
    const cacheSum = (cachedInput ?? 0) + cacheWriteInput;
    if (explicitTotal !== null && explicitTotal === input + output + cacheSum) {
      includesCache = false;
    } else if (explicitTotal !== null && explicitTotal === input + output && (cachedInput ?? 0) <= input) {
      includesCache = true;
    } else {
      includesCache = engine !== 'dsh';
    }
  } else {
    includesCache = engine !== 'dsh' && (
      raw.input_tokens_details !== undefined
      || raw.prompt_tokens !== undefined
      || raw.promptTokenCount !== undefined
      || raw.inputTokens !== undefined
    );
  }
  const inputTokens = explicitTotalInput ?? input + (includesCache ? 0 : (cachedInput ?? 0) + cacheWriteInput);
  const outputTokens = output + (raw.candidatesTokenCount !== undefined ? reasoning : 0);
  return { inputTokens, inputIncludesCache: true, ...(cachedInput === null ? {} : { cachedInputTokens: cachedInput }), cacheWriteInputTokens: cacheWriteInput,
    outputTokens, reasoningOutputTokens: reasoning, totalTokens: explicitTotal ?? inputTokens + outputTokens };
}

// Repair old persisted Harness snapshots only when their exact call total
// proves that cached input was omitted. Do not modify native session files.
export function normalizeStoredTokenUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  if (!['dsh', 'custom'].includes(usage.engine) || usage.last?.inputIncludesCache === true) return usage;
  usage = { ...usage, cumulativeVerified: false };
  const last = usage.last;
  const input = finiteNonNegInt(last?.inputTokens), output = finiteNonNegInt(last?.outputTokens), total = finiteNonNegInt(last?.totalTokens);
  const cache = (finiteNonNegInt(last?.cachedInputTokens) || 0) + (finiteNonNegInt(last?.cacheWriteInputTokens) || 0);
  if (!cache || input === null || output === null || total === null) return usage;
  if (total === input + cache + output) {
    const corrected = input + cache;
    return { ...usage, last: { ...last, inputTokens: corrected, inputIncludesCache: true },
      total: { ...usage.total, inputTokens: corrected } };
  }
  // Already-inclusive legacy data is valid; ambiguous data waits for a fresh
  // upstream measurement instead of guessing a context percentage.
  return total === input + output && cache <= input ? usage : null;
}

function createEmptyAgyTranscriptTracker(sessionId = '') {
  return {
    sessionId,
    filePath: '',
    offset: 0,
    partial: '',
    decoder: new StringDecoder('utf8'),
    stepTotals: new Map(),
    lastPlannerStep: null,
    lastCompactionCheckpointStep: -1,
    syntheticStepIndex: 1_000_000_000,
    completedBackgroundTasks: new Map(),
  };
}

function parseAgyTranscriptLine(line, tracker) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!obj || typeof obj !== 'object') return;
  const entryType = String(obj.type || '').toUpperCase();
  if (typeof obj.content === 'string' && obj.content) {
    const doneMatch = obj.content.match(/Task id "([^"]+)" finished with result:[\s\S]*?Command exited with code (-?\d+)/i);
    if (doneMatch) {
      tracker.completedBackgroundTasks.set(doneMatch[1], Number(doneMatch[2]) || 0);
    }
    const cancelMatch = obj.content.match(/Task "([^"]+)" cancelled\./i);
    if (cancelMatch) {
      tracker.completedBackgroundTasks.set(cancelMatch[1], 130);
    }
  }
  const rawIdx = obj.step_index ?? obj.stepIndex;
  const normalized = normalizeExternalStepUsage(obj);
  if (entryType === 'CHECKPOINT') {
    const cpIdx = Number.isInteger(rawIdx) ? rawIdx : tracker.syntheticStepIndex++;
    if (String(obj.status || '').toUpperCase() !== 'ERROR') {
      tracker.lastCompactionCheckpointStep = Math.max(tracker.lastCompactionCheckpointStep, cpIdx);
    }
    if (normalized) tracker.stepTotals.set(cpIdx, normalized.totalTokens);
    return;
  }
  if (!normalized) return;
  const stepIdx = Number.isInteger(rawIdx) ? rawIdx : tracker.syntheticStepIndex++;
  tracker.stepTotals.set(stepIdx, normalized.totalTokens);
  if (entryType === 'PLANNER_RESPONSE') {
    if (!tracker.lastPlannerStep || stepIdx >= tracker.lastPlannerStep.stepIndex) {
      tracker.lastPlannerStep = { stepIndex: stepIdx, usage: normalized };
    }
  }
}

function summarizeAgyTranscriptTracker(tracker) {
  let cumulativeTokens = 0;
  for (const total of tracker.stepTotals.values()) cumulativeTokens += total;
  const activeWindowStep = (tracker.lastPlannerStep && tracker.lastPlannerStep.stepIndex > tracker.lastCompactionCheckpointStep)
    ? tracker.lastPlannerStep
    : null;
  return {
    activeWindowStep,
    lastPlannerStep: tracker.lastPlannerStep,
    lastCompactionCheckpointStep: tracker.lastCompactionCheckpointStep,
    cumulativeTokens,
    hasSteps: tracker.stepTotals.size > 0,
    completedBackgroundTasks: tracker.completedBackgroundTasks,
  };
}

function extractAttachedPathsFromPrompt(promptText, media = null) {
  const paths = [];
  for (const line of String(promptText || '').split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+(\/[^\r\n]+)$/);
    if (match) {
      const candidate = match[1].trim();
      if (media) {
        if (taskUploadPath(candidate, media.cwd, media.mounts)) paths.push(candidate);
        else if (candidate.includes('/.cweb-uploads/upload-')) throw new Error('伴侣附件不在当前工作区或路径不可安全读取，请重新上传。');
        continue;
      }
      try {
        if (fs.statSync(candidate).isFile()) paths.push(candidate);
      } catch {}
    }
  }
  return paths;
}

const IMAGE_MIME_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

async function materializeInputAttachments(cleanInput, promptText, stateDir, tag, media = null) {
  const existingPaths = extractAttachedPathsFromPrompt(promptText, media);
  const existingImagePaths = existingPaths.filter((p) => isSupportedRasterImageFile(p));
  const files = [...existingPaths];
  const imageFiles = [...existingImagePaths];
  const materializedPaths = [];
  let seenInlineImages = 0;
  for (let i = 0; i < cleanInput.length; i += 1) {
    const part = cleanInput[i];
    if (!part || typeof part !== 'object') continue;
    const kind = String(part.type || '').toLowerCase();
    if (kind === 'localimage' && typeof part.path === 'string' && part.path.trim()) {
      const resolved = path.resolve(part.path.trim());
      if (media) {
        if (!taskImagePath(resolved, media.cwd, media.mounts)) throw new Error('请从当前工作区上传伴侣参考图。');
        media.trustedFiles.add(resolved);
      }
      if (media && !fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
        throw new Error('伴侣参考图不存在，请重新上传。');
      }
      try {
        if (fs.statSync(resolved).isFile()) {
          if (!files.includes(resolved)) files.push(resolved);
          if (isSupportedRasterImageFile(resolved) && !imageFiles.includes(resolved)) {
            imageFiles.push(resolved);
          }
        }
      } catch {}
      continue;
    }
    if (kind === 'image' || kind === 'input_image') {
      const inlineIndex = seenInlineImages;
      seenInlineImages += 1;
      // Uploaded raster images already appear in existingImagePaths and in the prompt;
      // non-image file attachments (e.g. .xlsx, .pdf) must not suppress inline images.
      if (inlineIndex < existingImagePaths.length) continue;
      const rawUrl = String(part.url || part.image_url || '');
      const match = rawUrl.match(/^data:image\/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=\s]+)$/i);
      if (media && !match) throw new Error('请将参考图作为 PNG、JPEG、WebP 或 GIF 附件上传。');
      if (match) {
        const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
        const mimeType = detectSupportedImageMimeType(buf);
        const ext = IMAGE_MIME_EXTENSIONS[mimeType];
        if (media && !ext) throw new Error('无法识别伴侣参考图，请重新上传。');
        if (!ext) continue;
        const dir = path.join(path.resolve(String(stateDir)), 'external-images');
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const target = path.join(dir, `${tag}-${i}.${ext}`);
        await writeFile(target, buf, { mode: 0o600 });
        files.push(target);
        imageFiles.push(target);
        materializedPaths.push(target);
        media?.trustedFiles.add(target);
      }
    }
  }
  return { files, imageFiles, materializedPaths };
}

function inferAgyModelContextWindow(rawKey = '') {
  const key = String(rawKey || '').trim().toLowerCase();
  if (!key) return null;
  if (/^gemini-|^gemini\b|orchestrator/.test(key)) return 1_048_576;
  if (/^claude-/.test(key)) return 1_000_000;
  if (/^gpt-oss-/.test(key)) return 131_072;
  return null;
}

export function parseAgyModelsCliOutput(stdout = '', rawMetaMap = {}) {
  const effortOrder = ['low', 'medium', 'high', 'xhigh', 'max'];
  const effortsByModel = {};
  const specsMap = new Map();
  const contextWindows = {};
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const tabIdx = rawLine.indexOf('\t');
    if (tabIdx <= 0) continue;
    const rawKey = rawLine.slice(0, tabIdx).trim();
    const rawLabel = rawLine.slice(tabIdx + 1).trim();
    if (!rawKey || !rawLabel || !/^[A-Za-z0-9._-]+$/.test(rawKey)) continue;
    const meta = rawMetaMap[rawKey];
    const inferredWin = inferAgyModelContextWindow(rawKey);
    if (inferredWin) contextWindows[rawKey] = inferredWin;
    const match = /^(.*)-(low|medium|high|xhigh|max)$/i.exec(rawKey);
    if (match) {
      const baseKey = match[1];
      const eff = match[2].toLowerCase();
      if (inferredWin && !contextWindows[baseKey]) contextWindows[baseKey] = inferredWin;
      if (!effortsByModel[baseKey]) effortsByModel[baseKey] = new Set();
      effortsByModel[baseKey].add(eff);
      if (!specsMap.has(baseKey)) {
        const cleanName = rawLabel.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim() || baseKey;
        const img = meta && typeof meta.supportsImages === 'boolean' ? meta.supportsImages : !/^gpt-oss/i.test(baseKey);
        specsMap.set(baseKey, { id: `agy/${baseKey}`, model: `agy/${baseKey}`, displayName: `${cleanName} (Antigravity)`, description: `Google Antigravity CLI — ${cleanName}`, inputModalities: img ? ['text', 'image'] : ['text'] });
      }
    } else {
      effortsByModel[rawKey] = new Set();
      if (!specsMap.has(rawKey)) {
        const img = meta && typeof meta.supportsImages === 'boolean' ? meta.supportsImages : !/^gpt-oss/i.test(rawKey);
        specsMap.set(rawKey, { id: `agy/${rawKey}`, model: `agy/${rawKey}`, displayName: `${rawLabel} (Antigravity)`, description: `Google Antigravity CLI — ${rawLabel}`, inputModalities: img ? ['text', 'image'] : ['text'], supportedReasoningEfforts: [], defaultReasoningEffort: null });
      }
    }
  }
  const efforts = {};
  for (const [baseKey, set] of Object.entries(effortsByModel)) efforts[baseKey] = effortOrder.filter((e) => set.has(e));
  return { specs: [...specsMap.values()], efforts, contextWindows };
}

function parseJsonCommandOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(raw.slice(start, end + 1)); } catch {}
    }
    return null;
  }
}

export function parseAgyCreditsPayload(payload) {
  const data = payload?.command?.data && typeof payload.command.data === 'object' ? payload.command.data : payload;
  if (!data || typeof data !== 'object') return null;
  const rawRemaining = data.remaining_credits ?? data.remainingCredits;
  if (rawRemaining == null || !Number.isFinite(Number(rawRemaining))) return null;
  const remainingCredits = Math.max(0, Number(rawRemaining));
  const rawUpgrade = String(data.upgrade_uri ?? data.upgradeUri ?? '').trim();
  const upgradeUrl = /^https:\/\//i.test(rawUpgrade) ? rawUpgrade : null;
  return { remainingCredits, upgradeUrl };
}

function execAgyJsonCommand(agyBin, args, env, timeoutMs = 12_000) {
  return new Promise((resolve) => {
    let stdout = '', settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try { child = spawn(agyBin, args, { stdio: ['ignore', 'pipe', 'ignore'], env }); } catch { return done(null); }
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} done(null); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (c) => { if (stdout.length < 131072) stdout += c.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); done(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return done(null);
      done(parseJsonCommandOutput(stdout));
    });
  });
}

// Never return CLI stderr, raw account output, callback data or exec errors
// to notifications, logs or persisted state.
function runAgyAccountCommand(binary, args, env) {
  return new Promise(resolve => {
    const child = execFile(binary, args, { env, timeout: 6000, maxBuffer: 65536 }, (err, stdout, stderr) => {
      const code = err ? err.code : 0;
      if (args[0] === 'logout') return resolve(code === 0);
      const match = /^Signed in as ([^\s@]+@[^\s@]+) \(Google OAuth\)\.?$/mi.exec(stdout);
      if (code === 0 && (match || /^Signed in\b/im.test(stdout))) {
        return resolve({ authenticated: true, email: match?.[1] || null });
      }
      if (code === 1 && /not signed in/i.test(stderr + stdout)) {
        return resolve({ authenticated: false, email: null });
      }
      resolve(null);
    });
    child.stdin?.end();
  });
}

function execAgyUsageJson(agyBin, env, timeoutMs = 12_000) {
  return execAgyJsonCommand(agyBin, ['usage', '--json'], env, timeoutMs);
}

function execAgyCreditsJson(agyBin, env, timeoutMs = 12_000) {
  return execAgyJsonCommand(agyBin, ['-p', '/credits', '--output-format', 'json'], env, timeoutMs);
}

function execAgyModelsList(agyBin, env, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let stdout = '', settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try { child = spawn(agyBin, ['models'], { stdio: ['ignore', 'pipe', 'ignore'], env }); } catch { return done(''); }
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} done(''); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (c) => { if (stdout.length < 65536) stdout += c.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); done(''); });
    child.on('close', (code) => { clearTimeout(timer); done(code === 0 ? stdout : ''); });
  });
}

function findExecutable(command, envPath = process.env.PATH || '') {
  if (!command) return '';
  if (path.isAbsolute(command)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return command;
    } catch {
      return '';
    }
  }
  const dirs = String(envPath).split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return '';
}

export function stripHandoffFromItem(item) {
  if (!item || typeof item !== 'object') return item;
  if (item.type !== 'userMessage') return item;
  let changed = false;
  const next = { ...item };
  if (typeof next.text === 'string' && next.text.includes(CWEB_HANDOFF_START)) {
    next.text = stripHandoffBlocks(next.text);
    changed = true;
  }
  if (Array.isArray(next.content)) {
    const nextContent = next.content.map((part) => {
      if (typeof part === 'string' && part.includes(CWEB_HANDOFF_START)) {
        changed = true;
        return stripHandoffBlocks(part);
      }
      if (part && typeof part === 'object') {
        let partChanged = false;
        const copy = { ...part };
        for (const field of ['text', 'input_text', 'output_text']) {
          if (typeof copy[field] === 'string' && copy[field].includes(CWEB_HANDOFF_START)) {
            copy[field] = stripHandoffBlocks(copy[field]);
            partChanged = true;
          }
        }
        if (partChanged) {
          changed = true;
          return copy;
        }
      }
      return part;
    });
    if (changed) next.content = nextContent;
  }
  return changed ? next : item;
}

export function stripHandoffFromTurn(turn) {
  if (!turn || typeof turn !== 'object') return turn;
  if (!Array.isArray(turn.items)) return turn;
  let changed = false;
  const items = turn.items.map((item) => {
    const stripped = stripHandoffFromItem(item);
    if (stripped !== item) changed = true;
    return stripped;
  });
  return changed ? { ...turn, items } : turn;
}

function normalizeActivityEpochMs(value) {
  const ms = timestampMs(value);
  return ms > 0 ? Math.round(ms) : null;
}

function normalizeActivityTitle(value) {
  return stripHandoffBlocks(String(value || '')).replace(/\s+/g, ' ').trim().slice(0, 80);
}

function ledgerColdTurnOffset(ledger) {
  const raw = Number(ledger?.coldTurnCount || 0);
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

function estimateTokensFromText(text) {
  const len = String(text || '').length;
  if (!len) return 0;
  return Math.max(1, Math.ceil(len / 3.5));
}

function summarizeTurnView(turn, itemsView = 'full', { hasAuthoritativeFullItems = false } = {}) {
  const view = String(itemsView || 'full').toLowerCase();
  const stripped = stripHandoffFromTurn(turn);
  const fullItems = Array.isArray(stripped.items) ? stripped.items : [];
  if (view === 'notloaded') {
    return {
      ...stripped,
      items: [],
      itemsView: 'notLoaded',
    };
  }
  if (view === 'summary') {
    const summaryItems = fullItems.filter((item) => (
      item?.type === 'userMessage' || item?.type === 'agentMessage' || item?.type === 'contextCompaction'
    ));
    return {
      ...stripped,
      items: summaryItems,
      itemsView: (hasAuthoritativeFullItems && summaryItems.length === fullItems.length) ? 'full' : 'summary',
    };
  }
  return {
    ...stripped,
    items: fullItems,
    itemsView: 'full',
  };
}

function turnSortTimestampSec(turn, fallbackIndex = 0) {
  const started = Number(turn?.startedAt);
  if (Number.isFinite(started) && started > 0) {
    return started > 1e12 ? started / 1000 : started;
  }
  const completed = Number(turn?.completedAt);
  if (Number.isFinite(completed) && completed > 0) {
    return completed > 1e12 ? completed / 1000 : completed;
  }
  return fallbackIndex;
}

export function dedupeExternalTurnItems(items) {
  if (!Array.isArray(items) || items.length < 2) return Array.isArray(items) ? items : [];
  const msgIndicesByLeg = new Map();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item?.type !== 'agentMessage') continue;
    const id = String(item.id || '');
    const legPrefix = id.replace(/:message(?::\d+)?$/, ':message');
    let list = msgIndicesByLeg.get(legPrefix);
    if (!list) {
      list = [];
      msgIndicesByLeg.set(legPrefix, list);
    }
    list.push(i);
  }
  let removeIndices = null;
  let promoteIndices = null;
  for (const indices of msgIndicesByLeg.values()) {
    if (indices.length < 2) continue;
    const lastIdx = indices.at(-1);
    const lastMsg = items[lastIdx];
    const lastText = String(lastMsg?.text || '');
    if (!lastText.trim()) continue;
    let rem = lastText;
    let matched = 0;
    for (let k = 0; k < indices.length - 1; k += 1) {
      const earlierMsg = items[indices[k]];
      const seg = String(earlierMsg?.text || '');
      if (!seg) continue;
      if (rem.startsWith(seg)) {
        rem = rem.slice(seg.length);
        matched += 1;
      } else {
        const trimmedRem = rem.replace(/^[\r\n\s]+/, '');
        const trimmedSeg = seg.trim();
        if (trimmedSeg && trimmedRem.startsWith(trimmedSeg)) {
          rem = trimmedRem.slice(trimmedSeg.length);
          matched += 1;
        } else {
          matched = -1;
          break;
        }
      }
    }
    if (matched >= 1 && !rem.trim()) {
      if (!removeIndices) removeIndices = new Set();
      if (!promoteIndices) promoteIndices = new Set();
      removeIndices.add(lastIdx);
      promoteIndices.add(indices[indices.length - 2]);
    }
  }
  if (!removeIndices) return items;
  const nextItems = [];
  for (let i = 0; i < items.length; i += 1) {
    if (removeIndices.has(i)) continue;
    const item = items[i];
    if (promoteIndices.has(i) && item && typeof item === 'object') {
      nextItems.push({ ...item, phase: 'final_answer' });
    } else {
      nextItems.push(item);
    }
  }
  return nextItems;
}

const INLINE_DATA_IMAGE_RE = /data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{16384,}/g;

function truncateExternalToolText(value, maxBytes = 4096, headTail = 1024) {
  if (typeof value !== 'string' || value.includes('[已无损归档瘦身 · 原长 ')) return { value, changed: false };
  const byteLen = Buffer.byteLength(value, 'utf8');
  if (byteLen <= maxBytes || value.length <= headTail * 2 + 128) return { value, changed: false };
  const kb = (byteLen / 1024).toFixed(1);
  const slimmed = `${value.slice(0, headTail)}\n...[已无损归档瘦身 · 原长 ${kb} KB · 已随上下文压缩归档]...\n${value.slice(-headTail)}`;
  if (Buffer.byteLength(slimmed, 'utf8') >= byteLen) return { value, changed: false };
  return { value: slimmed, changed: true };
}

function dehydrateExternalBlocks(blocks, { isTool = false, maxBytes = 4096, headTail = 1024, maxImg = 16384 } = {}) {
  if (!Array.isArray(blocks)) return { blocks, changed: false };
  let changed = false;
  const out = blocks.map((block) => {
    if (!block || typeof block !== 'object') return block;
    const btype = String(block.type || '');
    if (['image', 'input_image', 'image_url'].includes(btype)) {
      const raw = JSON.stringify(block);
      if (raw.length > maxImg) {
        changed = true;
        const kb = (Buffer.byteLength(raw, 'utf8') / 1024).toFixed(1);
        return { type: btype === 'input_image' ? 'input_text' : 'text', text: `[历史内联图片已归档瘦身 · 原大小 ${kb} KB]` };
      }
    }
    let copy = { ...block };
    for (const k of ['url', 'image_url', 'data']) {
      const v = copy[k];
      if (typeof v === 'string' && v.length > maxImg && (v.startsWith('data:image/') || btype === 'image' || btype === 'input_image')) {
        changed = true;
        const kb = (Buffer.byteLength(v, 'utf8') / 1024).toFixed(1);
        copy = { type: btype === 'input_image' ? 'input_text' : 'text', text: `[历史内联图片已归档瘦身 · 原大小 ${kb} KB]` };
        break;
      }
    }
    if (isTool && typeof copy.text === 'string') {
      const r = truncateExternalToolText(copy.text, maxBytes, headTail);
      if (r.changed) { copy.text = r.value; changed = true; }
    } else if (typeof copy.text === 'string' && copy.text.length >= maxImg && copy.text.includes('data:image/')) {
      const next = copy.text.replace(INLINE_DATA_IMAGE_RE, (m) => `[历史内联图片已归档瘦身 · 原大小 ${(m.length / 1024).toFixed(1)} KB]`);
      if (next !== copy.text) { copy.text = next; changed = true; }
    }
    return copy;
  });
  return changed ? { blocks: out, changed: true } : { blocks, changed: false };
}

function dehydrateNestedToolValue(val, maxBytes = 4096, headTail = 1024, maxImg = 16384, depth = 0) {
  if (depth > 6 || val === null || val === undefined) return { value: val, changed: false };
  if (typeof val === 'string') {
    let cur = val;
    let changed = false;
    if (cur.length >= maxImg && cur.includes('data:image/')) {
      const scrubbed = cur.replace(INLINE_DATA_IMAGE_RE, (m) => `[历史内联图片已归档瘦身 · 原大小 ${(m.length / 1024).toFixed(1)} KB]`);
      if (scrubbed !== cur) { cur = scrubbed; changed = true; }
    }
    const r = truncateExternalToolText(cur, maxBytes, headTail);
    if (r.changed) return { value: r.value, changed: true };
    return changed ? { value: cur, changed: true } : { value: val, changed: false };
  }
  if (Array.isArray(val)) {
    let changed = false;
    const out = val.map((elem) => {
      const r = dehydrateNestedToolValue(elem, maxBytes, headTail, maxImg, depth + 1);
      if (r.changed) changed = true;
      return r.value;
    });
    return changed ? { value: out, changed: true } : { value: val, changed: false };
  }
  if (typeof val === 'object') {
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      const r = dehydrateNestedToolValue(v, maxBytes, headTail, maxImg, depth + 1);
      if (r.changed) changed = true;
      out[k] = r.value;
    }
    return changed ? { value: out, changed: true } : { value: val, changed: false };
  }
  return { value: val, changed: false };
}

const PROSE_EXTERNAL_ITEM_TYPES = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction']);
const FOLD_PROTECTED_EXTERNAL_ITEM_TYPES = new Set(['userMessage', 'agentMessage', 'plan', 'contextCompaction']);

function isNativeCompactionExternalItem(item) {
  if (!item || typeof item !== 'object') return false;
  const raw = String(item.type || '');
  return (raw ? raw[0].toLowerCase() + raw.slice(1) : '') === 'contextCompaction';
}

function findLastNativeCompactionTurnIndex(turns = []) {
  if (!Array.isArray(turns)) return -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (t && typeof t === 'object' && Array.isArray(t.items) && t.items.some(isNativeCompactionExternalItem)) return i;
  }
  return -1;
}

function foldExcessExternalWorkItems(items, turnIdHint, { threshold = 24, keepEdge = 8 } = {}) {
  if (!Array.isArray(items)) return { items, changed: false };
  const toolPos = [];
  const workPos = [];
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!it || typeof it !== 'object') continue;
    const raw = String(it.type || '');
    const norm = raw ? raw[0].toLowerCase() + raw.slice(1) : '';
    if (!PROSE_EXTERNAL_ITEM_TYPES.has(norm)) toolPos.push(i);
    if (!FOLD_PROTECTED_EXTERNAL_ITEM_TYPES.has(norm)) workPos.push(i);
  }
  if (toolPos.length <= threshold || workPos.length <= threshold) return { items, changed: false };
  const dropSet = new Set(workPos.slice(keepEdge, -keepEdge));
  if (!dropSet.size) return { items, changed: false };
  const insertAfter = workPos[keepEdge - 1];
  const marker = {
    type: 'commandExecution',
    id: `slimmed-work-${turnIdHint}`,
    command: `[历史工作过程已归档折叠 · 共 ${dropSet.size} 项中间工具调用]`,
    status: 'completed',
    exitCode: 0,
    aggregatedOutput: `已完整保留本轮全部对话正文及首尾各 ${keepEdge} 项工具记录；中间 ${dropSet.size} 项历史过程已随上下文压缩折叠瘦身。`,
  };
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    if (dropSet.has(i)) continue;
    out.push(items[i]);
    if (i === insertAfter) out.push(marker);
  }
  return { items: out, changed: true };
}

export function dehydrateCompactedExternalTurns(
  turns = [],
  {
    keepRecentTurns = 15,
    maxToolBytes = 4096,
    headTailChars = 1024,
    maxInlineImageChars = 16384,
    foldWorkItemsBeforeIndex = 0,
    respectNativeCompaction = true,
  } = {},
) {
  if (!Array.isArray(turns) || turns.length === 0) return turns;
  const protectFrom = keepRecentTurns > 0 ? Math.max(0, turns.length - keepRecentTurns) : turns.length;
  const lastNativeCompactTurn = respectNativeCompaction ? findLastNativeCompactionTurnIndex(turns) : -1;
  if (protectFrom <= 0 && lastNativeCompactTurn < 0) return turns;
  const effFoldBefore = Math.max(foldWorkItemsBeforeIndex, lastNativeCompactTurn >= 0 ? lastNativeCompactTurn : 0);
  return turns.map((turn, idx) => {
    const isPreNativeCompact = lastNativeCompactTurn >= 0 && idx <= lastNativeCompactTurn;
    if ((idx >= protectFrom && !isPreNativeCompact) || !turn || typeof turn !== 'object' || turn.status === 'inProgress' || !Array.isArray(turn.items)) {
      return turn;
    }
    let lastCompPos = -1;
    if (idx === lastNativeCompactTurn && idx >= protectFrom) {
      for (let pi = 0; pi < turn.items.length; pi += 1) {
        if (isNativeCompactionExternalItem(turn.items[pi])) lastCompPos = pi;
      }
    }
    let turnChanged = false;
    const items = turn.items.map((item, itemIdx) => {
      if (lastCompPos >= 0 && itemIdx >= lastCompPos) return item;
      if (!item || typeof item !== 'object') return item;
      const rawType = String(item.type || '');
      const itype = rawType ? rawType[0].toLowerCase() + rawType.slice(1) : '';
      if (['agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(itype)) return item;
      let itemChanged = false;
      const next = { ...item };
      if (itype === 'userMessage') {
        if (Array.isArray(next.content)) {
          const r = dehydrateExternalBlocks(next.content, { isTool: false, maxBytes: maxToolBytes, headTail: headTailChars, maxImg: maxInlineImageChars });
          if (r.changed) { next.content = r.blocks; itemChanged = true; }
        }
        if (typeof next.text === 'string' && next.text.length >= maxInlineImageChars && next.text.includes('data:image/')) {
          const scrubbed = next.text.replace(INLINE_DATA_IMAGE_RE, (m) => `[历史内联图片已归档瘦身 · 原大小 ${(m.length / 1024).toFixed(1)} KB]`);
          if (scrubbed !== next.text) { next.text = scrubbed; itemChanged = true; }
        }
        if (itemChanged) turnChanged = true;
        return itemChanged ? next : item;
      }
      if (['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'collabAgentToolCall', 'fileChange'].includes(itype)) {
        const strKeys = itype === 'fileChange'
          ? ['stdout', 'stderr', 'output', 'diff', 'patch']
          : ['aggregatedOutput', 'aggregated_output', 'formattedOutput', 'formatted_output', 'output', 'stdout', 'stderr', 'text'];
        for (const k of strKeys) {
          if (typeof next[k] === 'string') {
            const r = truncateExternalToolText(next[k], maxToolBytes, headTailChars);
            if (r.changed) { next[k] = r.value; itemChanged = true; }
          }
        }
        if (itype === 'fileChange' && Array.isArray(next.changes)) {
          let chChanged = false;
          const nextChanges = next.changes.map((ch) => {
            if (!ch || typeof ch !== 'object') return ch;
            let one = false;
            const chCopy = { ...ch };
            for (const dk of ['diff', 'patch', 'content', 'oldText', 'newText']) {
              if (typeof chCopy[dk] === 'string') {
                const r = truncateExternalToolText(chCopy[dk], maxToolBytes, headTailChars);
                if (r.changed) { chCopy[dk] = r.value; one = true; }
              }
            }
            if (one) chChanged = true;
            return one ? chCopy : ch;
          });
          if (chChanged) { next.changes = nextChanges; itemChanged = true; }
        }
        if (itype !== 'fileChange') {
          for (const ak of ['arguments', 'input']) {
            const aval = next[ak];
            if (typeof aval === 'string') {
              const r = dehydrateNestedToolValue(aval, maxToolBytes, headTailChars, maxInlineImageChars);
              if (r.changed) { next[ak] = r.value; itemChanged = true; }
            } else if (aval && typeof aval === 'object' && Buffer.byteLength(JSON.stringify(aval), 'utf8') > maxToolBytes) {
              const r = dehydrateNestedToolValue(aval, maxToolBytes, headTailChars, maxInlineImageChars);
              if (r.changed) { next[ak] = r.value; itemChanged = true; }
            }
          }
          for (const ok of ['result', 'response']) {
            const val = next[ok];
            if (typeof val === 'string') {
              const r = truncateExternalToolText(val, maxToolBytes, headTailChars);
              if (r.changed) { next[ok] = r.value; itemChanged = true; }
            } else if (val && typeof val === 'object' && Array.isArray(val.content)) {
              const r = dehydrateExternalBlocks(val.content, { isTool: true, maxBytes: maxToolBytes, headTail: headTailChars, maxImg: maxInlineImageChars });
              if (r.changed) { next[ok] = { ...val, content: r.blocks }; itemChanged = true; }
            } else if (val && typeof val === 'object' && Buffer.byteLength(JSON.stringify(val), 'utf8') > maxToolBytes) {
              const r = dehydrateNestedToolValue(val, maxToolBytes, headTailChars, maxInlineImageChars);
              if (r.changed) { next[ok] = r.value; itemChanged = true; }
            }
          }
          if (Array.isArray(next.contentItems)) {
            const r = dehydrateExternalBlocks(next.contentItems, { isTool: true, maxBytes: maxToolBytes, headTail: headTailChars, maxImg: maxInlineImageChars });
            if (r.changed) { next.contentItems = r.blocks; itemChanged = true; }
          }
        }
        if (itemChanged) turnChanged = true;
        return itemChanged ? next : item;
      }
      return item;
    });
    let finalItems = items;
    if (idx < effFoldBefore && (idx < protectFrom || idx < lastNativeCompactTurn)) {
      const folded = foldExcessExternalWorkItems(finalItems, String(turn.turnId || turn.id || idx));
      if (folded.changed) { finalItems = folded.items; turnChanged = true; }
    }
    return turnChanged ? { ...turn, items: finalItems } : turn;
  });
}

export function mergeChronologicalTurns(officialTurns = [], externalTurns = [], itemsView = 'full') {
  const byId = new Map();
  const combined = [];
  let seq = 0;
  const hasExternal = Array.isArray(externalTurns) && externalTurns.length > 0;
  for (const turn of Array.isArray(officialTurns) ? officialTurns : []) {
    if (!turn || typeof turn !== 'object') continue;
    if (
      hasExternal
      && (!Array.isArray(turn.items) || turn.items.length === 0)
      && /^Error running remote compact task:/i.test(String(turn.error?.message || ''))
    ) {
      continue;
    }
    const id = String(turn.id || '');
    const record = { turn: summarizeTurnView(turn, itemsView), seq: ++seq, source: 'official' };
    if (id) byId.set(id, record);
    combined.push(record);
  }
  for (const ext of Array.isArray(externalTurns) ? externalTurns : []) {
    if (!ext || typeof ext !== 'object') continue;
    const normalized = {
      id: String(ext.turnId || ext.id || ''),
      rootTurnId: ext.rootTurnId ?? null,
      clientUserMessageId: ext.clientUserMessageId ?? null,
      model: ext.model ?? null,
      engine: ext.engine ?? null,
      effort: ext.effort ?? null,
      items: dedupeExternalTurnItems(ext.items).map(item => terminalExternalCollabItem(item, ext.status || 'completed')),
      itemsView: ext.itemsView || 'full',
      status: ext.status || 'completed',
      error: ext.error ?? null,
      startedAt: ext.startedAt ?? null,
      completedAt: ext.completedAt ?? null,
      durationMs: ext.durationMs ?? null,
      ...(ext.isAuthFlowTurn ? { isAuthFlowTurn: true } : {}),
    };
    const id = normalized.id;
    const record = { turn: summarizeTurnView(normalized, itemsView, { hasAuthoritativeFullItems: true }), seq: ++seq, source: 'external' };
    if (id && byId.has(id)) {
      const idx = combined.indexOf(byId.get(id));
      if (idx >= 0) combined[idx] = record;
      byId.set(id, record);
    } else {
      if (id) byId.set(id, record);
      combined.push(record);
    }
  }
  combined.sort((a, b) => {
    const timeA = turnSortTimestampSec(a.turn, 0);
    const timeB = turnSortTimestampSec(b.turn, 0);
    if (timeA > 0 && timeB > 0 && timeA !== timeB) return timeA - timeB;
    return a.seq - b.seq;
  });
  return combined.map((entry) => entry.turn);
}

function looksLikeAgyOAuthCodeOrCallback(text, hasPendingLogin = false) {
  const trimmed = String(text || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^https?:\/\/[^\s]+(?:code=|oauth-callback)/i.test(trimmed)) return true;
  if (/^4\/[A-Za-z0-9_-]{10,}/.test(trimmed)) return true;
  if (hasPendingLogin && !trimmed.startsWith('/') && /^[A-Za-z0-9/_=-]{16,}$/.test(trimmed)) {
    return true;
  }
  return false;
}

function isExplicitLoginCommand(text) {
  const trimmed = String(text || '').trim();
  return /^\/?(?:login|oauth|auth|登录|重新登录)(?:\s+(cn|global|en|io))?$/i.test(trimmed);
}

function agyUsageSnapshot(usage, model, sessionId) {
  return {
    engine: 'agy', source: 'agy-acp-usage', sessionId, model, estimated: false, cumulativeVerified: true,
    last: { inputTokens: usage.used, totalTokens: usage.used },
    total: { ...usage.total }, modelContextWindow: usage.size,
  };
}

/**
 * Antigravity's retrieveUserQuotaSummary reports one group per model family, each with its own 5-hour and weekly
 * bucket (today "Gemini Models" with gemini-5h/gemini-weekly and "Claude and GPT models" with 3p-5h/3p-weekly).
 * Every group becomes its own pair of windows; Gemini keeps the historical `primary`/`secondary` keys.
 * @param {any} data
 * @returns {Array<{key: string, group: string, groupLabel: string, groupDescription: string|null, usedPercent: number|null, remainingPercent: number|null, windowDurationMins: number, resetsAt: number|null}>}
 */
export function agyQuotaWindowsFromSummary(data) {
  const windows = [];
  const seen = new Set();
  const payload = data?.command?.data && typeof data.command.data === 'object' ? data.command.data : data;
  const groups = Array.isArray(payload?.groups) ? payload.groups : [];
  groups.forEach((group, index) => {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const groupDisplayName = group?.displayName || group?.name || '';
    const text = `${groupDisplayName} ${group?.description || ''} ${buckets.map((b) => b?.bucketId || b?.id || '').join(' ')}`.toLowerCase();
    let id;
    let label;
    if (/gemini/.test(text) && !/claude/.test(text)) {
      id = 'gemini';
      label = 'Gemini';
    } else if (/claude|\b3p-/.test(text)) {
      id = 'claude';
      label = 'Claude';
    } else {
      id = `group${index + 1}`;
      label = String(groupDisplayName || `Group ${index + 1}`).replace(/\s*models?$/i, '').trim() || `Group ${index + 1}`;
    }
    if (seen.has(id)) id = `${id}${index + 1}`;
    seen.add(id);
    const description = typeof group?.description === 'string' && group.description.trim()
      ? group.description.trim().replace(/^Models within this group:\s*/i, '')
      : null;
    const pick = (window) => buckets.find((b) => b?.window === window || String(b?.bucketId || b?.id || '').endsWith(`-${window}`));
    for (const [window, slot, mins] of [['5h', 'primary', 300], ['weekly', 'secondary', 10080]]) {
      const bucket = pick(window);
      if (!bucket) continue;
      const disabled = bucket.disabled === true;
      const rawFraction = bucket.remainingFraction ?? bucket.remaining_fraction;
      const hasFraction = (typeof rawFraction === 'number' || (typeof rawFraction === 'string' && rawFraction.trim() !== ''))
        && Number.isFinite(Number(rawFraction));
      if (!hasFraction && !disabled) continue;
      const remPct = hasFraction ? Math.round(Math.min(100, Math.max(0, Number(rawFraction) * 100))) : null;
      const rawResetTime = bucket.resetTime ?? bucket.reset_time ?? null;
      const resetMs = rawResetTime ? Date.parse(rawResetTime) : null;
      const disabledReason = disabled && typeof bucket.description === 'string' && bucket.description.trim()
        ? bucket.description.trim()
        : null;
      const win = {
        key: id === 'gemini' ? slot : `${id}-${slot}`,
        group: id,
        groupLabel: label,
        groupDescription: description,
        usedPercent: remPct == null ? null : 100 - remPct,
        remainingPercent: remPct,
        windowDurationMins: mins,
        resetsAt: Number.isFinite(resetMs) ? resetMs : null,
      };
      if (disabled) {
        win.disabled = true;
        if (disabledReason) win.disabledReason = disabledReason;
      }
      windows.push(win);
    }
  });
  return windows;
}


export function resolveExternalStreamStallMs({ envStallMs, effort = '', hasResumableSession = false, model = '' } = {}) {
  const explicit = finitePosInt(envStallMs, 0);
  if (explicit > 0) return explicit;
  const localPolicy = isCustomModel(model) ? dshColabPolicy(model) : null;
  if (localPolicy) return localPolicy.outerStallMs;
  const normEffort = String(effort || '').trim().toLowerCase();
  if (['xhigh', 'max', 'ultra'].includes(normEffort)) return 360_000;
  if (normEffort === 'high' || !hasResumableSession) return 300_000;
  return 240_000;
}

export class ExternalAgentBridge {
  constructor({
    getStateDir,
    getContextPolicy = () => ({ enabled: false, thresholdTokens: 200_000 }),
    publishNotification = () => {},
    publishServerRequest = () => {},
    publishServerRequestsCleared = () => {},
    createSharedMcp = null,
    onTurnSettled = null,
    onQueueCommitted = null,
    onAgyAvailableCommands = null,
    fetchImpl = null,
    env = process.env,
    customProvidersFile = null,
    getNeutralThread = null,
  } = {}) {
    this.getStateDir = typeof getStateDir === 'function' ? getStateDir : () => String(getStateDir || '');
    this.getNeutralThread = typeof getNeutralThread === 'function' ? getNeutralThread : null;
    this.getContextPolicy = typeof getContextPolicy === 'function' ? getContextPolicy : () => ({ enabled: false, thresholdTokens: 200_000 });
    this.publishNotification = publishNotification;
    this.publishServerRequest = typeof publishServerRequest === 'function' ? publishServerRequest : () => {};
    this.publishServerRequestsCleared = typeof publishServerRequestsCleared === 'function' ? publishServerRequestsCleared : () => {};
    this.createSharedMcp = createSharedMcp;
    this.onTurnSettled = typeof onTurnSettled === 'function' ? onTurnSettled : null;
    this.onQueueCommitted = typeof onQueueCommitted === 'function' ? onQueueCommitted : null;
    this.onAgyAvailableCommands = typeof onAgyAvailableCommands === 'function' ? onAgyAvailableCommands : null;
    this._hasCustomFetch = typeof fetchImpl === 'function';
    this._customFetch = this._hasCustomFetch ? fetchImpl : null;
    this.env = env;
    this.customProviders = new CustomProviderStore({
      file: () => customProvidersFile || this.env.CWEB_CUSTOM_PROVIDERS_FILE || path.join(this.getStateDir(), 'custom-providers.json'),
      fetchImpl: this._hasCustomFetch ? fetchImpl : null,
      dshBin: () => this.resolveBinaries().dshBin,
      colabKeyFile: this.env.CWEB_COLAB_INFER_CHANNEL_SECRET_FILE,
    });
    this.shuttingDown = false;
    this.activeRuns = new Map();
    this.pendingServerRequestsMap = new Map();
    this.activeQueueClaims = new Map();
    this.queueDeliveryReceipts = new Map();
    this.recentSignalInterruptedQueueRuns = new Map();
    this.writeQueues = new Map();
    this.queueLocks = new Map();
    this.ledgerDocuments = new SharedJsonReader();
    this.coldArchives = new Map();
    this.pendingAgyLogin = null;
    this.lastAgyOAuthError = null;
    this._agyModelCatalogCache = null;
    this._agyModelCatalogInFlight = null;
    this._agyQuotaInFlight = null;
    this._agyCreditsCache = null;
    this._agyCreditsInFlight = null;
    this._dshRuntimeCache = null;
    this.engineFingerprints = new EngineFingerprintTracker();
    this.agyAcpPool = new AgyAcpSessionPool({
      getContextPolicy: this.getContextPolicy,
      env: this.env,
      onAvailableCommands: (commands, info) => {
        try {
          this.onAgyAvailableCommands?.({ commands, ...info });
        } catch {}
      },
    });
    this.companionsHub = null;
    this.companionTurnWaiters = new Map();
    this._companionUnsubscribers = [];
  }

  getAgyAvailableCommands() {
    return this.agyAcpPool?.getAvailableCommands?.() || [];
  }

  #shouldUseAgyAcp({ outputSchema = '' } = {}) {
    if (outputSchema && String(outputSchema).trim()) return false;
    const explicit = String(this.env.CWEB_AGY_ACP ?? '').trim();
    if (explicit === '0' || explicit.toLowerCase() === 'false') return false;
    if (explicit === '1' || explicit.toLowerCase() === 'true') return true;
    // Preserve legacy stream-json test compatibility when tests inject CWEB_AGY_BIN.
    return !this.env.CWEB_AGY_BIN;
  }

  /**
   * Check per-engine CLI binary + config fingerprints independently.
   * When an official CLI is upgraded, invalidate ONLY that engine's caches and
   * idle ACP workers — never impacting any other engine.
   */
  checkEngineFingerprints() {
    const { agyBin, dshBin } = this.resolveBinaries();
    const invalidated = [];
    if (agyBin) {
      this.engineFingerprints.check('agy', [agyBin], () => {
        this._agyAuthStatus = null;
        this._agyModelCatalogCache = null;
        this._agyQuotaCache = null;
        this._agyCreditsCache = null;
        this.agyAcpPool?.clearAvailableCommands?.();
        invalidated.push('agy');
      });
    }
    if (dshBin) {
      const dshHome = this.getDshHome();
      this.engineFingerprints.check('dsh', [
        dshBin,
        path.join(dshHome, 'profiles', 'sdk', 'package.json'),
      ], () => {
        this._dshRuntimeCache = null;
        invalidated.push('dsh');
      });
    }
    return invalidated;
  }

  get fetchImpl() {
    return this._customFetch || globalThis.fetch;
  }

  isEnabled() {
    const explicit = this.env.CWEB_EXTERNAL_AGENTS;
    if (explicit !== undefined && explicit !== '') {
      return !['0', 'false', 'no', 'off'].includes(String(explicit).toLowerCase());
    }
    if (this.env.CI || this.env.GITHUB_ACTIONS || this.env.NODE_TEST_CONTEXT || process.execArgv.includes('--test')) {
      return Boolean(this.env.CWEB_AGY_BIN || this.env.CWEB_DSH_BIN);
    }
    return true;
  }

  getGeminiHome() {
    if (this.env.CWEB_GEMINI_HOME) return path.resolve(String(this.env.CWEB_GEMINI_HOME));
    const home = this.env.HOME || process.env.HOME || '/root';
    return path.join(home, '.gemini');
  }

  getDshHome() {
    if (this.env.CWEB_DSH_HOME) return path.resolve(String(this.env.CWEB_DSH_HOME));
    if (this.env.DSH_HOME) return path.resolve(String(this.env.DSH_HOME));
    const home = this.env.HOME || process.env.HOME || '/root';
    return path.join(home, '.dsh');
  }

  getDshApiKey() {
    return this.customProviders.officialKey();
  }

  setCompanionsHub(hub) {
    for (const unsub of this._companionUnsubscribers) {
      try { unsub(); } catch {}
    }
    this._companionUnsubscribers = [];
    this.companionsHub = hub || null;
    if (!hub) return;
    for (const companion of COMPANION_ENGINES) {
      const adapter = hub[companion];
      if (!adapter?.enabled || typeof adapter.subscribe !== 'function') continue;
      let ready = false;
      const unsub = adapter.subscribe((event) => {
        if (!ready) return;
        this.#handleCompanionEvent(companion, event);
      });
      ready = true;
      if (typeof unsub === 'function') this._companionUnsubscribers.push(unsub);
    }
  }

  getCompanionHealth(companion) {
    const id = String(companion || '').trim().toLowerCase();
    const adapter = this.companionsHub?.[id];
    if (!adapter?.enabled) {
      return { enabled: false, available: false, authenticated: false, online: false };
    }
    const status = typeof adapter.isOnline === 'function' ? adapter.isOnline() : { online: true };
    return {
      enabled: true,
      available: true,
      authenticated: true,
      online: Boolean(status?.online),
    };
  }

  hasModelAuth(parsed) {
    if (parsed.platform === 'custom') return true;
    if (isCompanionEngine(parsed.engine)) return Boolean(this.companionsHub?.[parsed.engine]?.enabled);
    if (parsed.engine === 'dsh') return this.isDshAuthenticated();
    return parsed.engine === 'agy' && this.isAgyAuthenticated();
  }

  isDshAuthenticated() {
    return Boolean(this.getDshApiKey());
  }

  pendingServerRequests({ threadId } = {}) {
    const out = [];
    for (const entry of this.pendingServerRequestsMap.values()) {
      if (threadId && entry.threadId !== threadId) continue;
      const msg = entry.wireRequest || entry.message;
      if (msg) out.push(msg);
    }
    return out;
  }

  hasPendingServerRequest(id) {
    return this.pendingServerRequestsMap.has(String(id));
  }

  respondToServerRequest(id, payload = {}) {
    const key = String(id);
    const entry = this.pendingServerRequestsMap.get(key);
    if (!entry) return null;
    try {
      let normalized = payload && typeof payload === 'object' ? payload : {};
      if (
        normalized
        && !('answers' in normalized)
        && !('decision' in normalized)
        && !('cancelled' in normalized)
        && ('result' in normalized || 'error' in normalized)
      ) {
        normalized = normalized.error
          ? { cancelled: true, error: normalized.error }
          : (normalized.result && typeof normalized.result === 'object' ? normalized.result : {});
      }
      if (entry.accepts && !entry.accepts(normalized)) return null;
      this.pendingServerRequestsMap.delete(key);
      entry.resolve(normalized);
    } catch {}
    return entry.wireRequest || entry.message || null;
  }

  #clearPendingServerRequestsForTurn(turnId) {
    const prefix = `${turnId}:`;
    for (const [key, entry] of [...this.pendingServerRequestsMap.entries()]) {
      if (entry.turnId === turnId || String(entry.turnId || '').startsWith(prefix)) {
        this.pendingServerRequestsMap.delete(key);
        try { entry.resolve({ cancelled: true, error: { message: 'Turn ended' } }); } catch {}
      }
    }
  }

  #agyCliEnv() {
    const env = this.#buildCleanOAuthEnv();
    // Top-level account commands have no --gemini-dir flag.
    const home = this.getGeminiHome();
    if (path.basename(home) === '.gemini') env.HOME = path.dirname(home);
    return env;
  }

  async refreshAgyAuthStatus({ force = false } = {}) {
    const { agyBin } = this.resolveBinaries();
    if (!force && this.env.CWEB_AGY_AUTH != null && this.env.CWEB_AGY_AUTH !== '') return null;
    if (!agyBin || path.basename(this.getGeminiHome()) !== '.gemini') return null;
    if (!force && this._agyAuthStatus?.binary === agyBin && Date.now() - this._agyAuthStatus.at < 15_000) {
      return this._agyAuthStatus.value;
    }
    if (this._agyAuthPending) {
      if (!force) return this._agyAuthPending;
      await this._agyAuthPending;
      if (this._agyAuthPending) return this._agyAuthPending;
    }
    const task = runAgyAccountCommand(agyBin, ['login', '--status'], this.#agyCliEnv());
    this._agyAuthPending = task;
    try {
      const value = await task;
      const previous = this._agyAuthStatus?.value;
      if (previous && value && (previous.email !== value.email || previous.authenticated !== value.authenticated)) {
        this.#clearAgyAccountCaches();
      }
      this._agyAuthStatus = { binary: agyBin, at: Date.now(), value };
      return value;
    } finally {
      if (this._agyAuthPending === task) this._agyAuthPending = null;
    }
  }

  #clearAgyAccountCaches() {
    this._agyModelCatalogCache = null;
    this._agyQuotaCache = null;
    this._agyCreditsCache = null;
    this._agyQuotaFailed = false;
    this._agyQuotaSource = null;
    this.agyAcpPool.clearAvailableCommands();
  }

  isAgyAuthenticated() {
    const explicit = this.env.CWEB_AGY_AUTH;
    if (explicit !== undefined && explicit !== '') {
      return !['0', 'false', 'no', 'off'].includes(String(explicit).toLowerCase());
    }
    if (this._agyAuthStatus?.value) return this._agyAuthStatus.value.authenticated;
    const tokenFile = path.join(this.getGeminiHome(), 'antigravity-cli', 'antigravity-oauth-token');
    try {
      const st = fs.statSync(tokenFile);
      if (st.isFile() && st.size > 0) return true;
    } catch {
      // not found
    }
    // In unit tests with a custom CWEB_AGY_BIN where CWEB_GEMINI_HOME and CWEB_AGY_AUTH are not set, default to true
    if (this.env.CWEB_AGY_BIN && !this.env.CWEB_GEMINI_HOME) {
      return true;
    }
    return false;
  }

  resolveBinaries() {
    if (!this.isEnabled()) return { agyBin: '', dshBin: '' };
    const agyOverride = this.env.CWEB_AGY_BIN;
    const dshOverride = this.env.CWEB_DSH_BIN;
    const agyBin = agyOverride !== undefined
      ? (agyOverride ? findExecutable(agyOverride, this.env.PATH) : '')
      : findExecutable('agy', this.env.PATH);
    let dshBin = '';
    if (dshOverride !== undefined) {
      dshBin = dshOverride ? findExecutable(dshOverride, this.env.PATH) : '';
    } else if (
      (this.env.CI || this.env.GITHUB_ACTIONS || this.env.NODE_TEST_CONTEXT || process.execArgv.includes('--test'))
      && agyOverride !== undefined
    ) {
      // In isolated unit tests that explicitly mock agy without specifying CWEB_DSH_BIN, do not auto-discover system dsh unless requested
      dshBin = '';
    } else {
      dshBin = findExecutable('dsh', this.env.PATH);
    }
    return { agyBin, dshBin };
  }

  getAgyDistillContext() {
    if (!this.isAgyAuthenticated()) return null;
    const { agyBin } = this.resolveBinaries();
    if (!agyBin) return null;
    return {
      agyBin,
      env: this.#buildCleanOAuthEnv(),
      agyDataDir: path.join(this.getGeminiHome(), 'antigravity-cli'),
    };
  }

  #shouldUseOfficialAgyQuotaCli(agyBin) {
    return Boolean(agyBin);
  }

  async #readAgyUsage(key, sessionId) {
    if (!sessionId) return null;
    const usage = await this.agyAcpPool.readUsage(key, sessionId);
    if (!usage) return null;
    const windows = agyQuotaWindowsFromSummary(usage);
    if (windows.length) {
      this._agyQuotaCache = { at: Date.now(), windows };
      this._agyQuotaFailed = false;
      this._agyQuotaSource = 'official-acp';
      usage.quota = { ...this._agyQuotaCache, authenticated: true, source: this._agyQuotaSource, stale: false };
    }
    return usage;
  }

  async #fetchRealAgyQuotaWindows({ force = false, stateDir } = {}) {
    if (!this.isAgyAuthenticated()) return [];
    const { agyBin } = this.resolveBinaries();
    if (!this.#shouldUseOfficialAgyQuotaCli(agyBin)) {
      return [];
    }
    const now = Date.now();
    if (!force && this._agyQuotaCache && (now - this._agyQuotaCache.at) < 30_000) {
      return this._agyQuotaCache.windows;
    }
    if (this._agyQuotaInFlight) return this._agyQuotaInFlight;

    const task = (async () => {
      this._agyQuotaFailed = true;
      try {
        const prefix = this.runKey('', stateDir);
        for (const [key, entry] of [...this.agyAcpPool.entries].reverse()) {
          if (!key.startsWith(prefix) || this.activeRuns.has(key) || !entry.availableCommands?.some(c => c.name === 'usage')) continue;
          const usage = await this.#readAgyUsage(key, entry.agySessionId);
          if (usage?.quota) return usage.quota.windows;
          break;
        }
        // Strictly official CLI path: never extract Antigravity OAuth tokens to call private HTTP APIs.
        const payload = await execAgyUsageJson(agyBin, this.#agyCliEnv());
        const windows = payload && payload.status === 'SUCCESS' ? agyQuotaWindowsFromSummary(payload) : [];
        if (!windows.length) return this._agyQuotaCache?.windows || [];
        this._agyQuotaCache = { at: Date.now(), windows };
        this._agyQuotaFailed = false;
        this._agyQuotaSource = 'official-cli';
        return windows;
      } catch {
        return this._agyQuotaCache?.windows || [];
      } finally {
        this._agyQuotaInFlight = null;
      }
    })();
    this._agyQuotaInFlight = task;
    return task;
  }

  async #fetchRealAgyCredits({ force = false } = {}) {
    if (!this.isAgyAuthenticated()) return null;
    const { agyBin } = this.resolveBinaries();
    if (!this.#shouldUseOfficialAgyQuotaCli(agyBin)) {
      return this._agyCreditsCache?.credits || null;
    }
    const now = Date.now();
    if (!force && this._agyCreditsCache && (now - this._agyCreditsCache.at) < 300_000) {
      return this._agyCreditsCache.credits;
    }
    if (this._agyCreditsInFlight) return this._agyCreditsInFlight;

    const task = (async () => {
      try {
        const payload = await execAgyCreditsJson(agyBin, this.#agyCliEnv());
        const parsed = payload && payload.status === 'SUCCESS' ? parseAgyCreditsPayload(payload) : null;
        if (!parsed) return this._agyCreditsCache?.credits || null;
        this._agyCreditsCache = { at: Date.now(), credits: parsed };
        return parsed;
      } catch {
        return this._agyCreditsCache?.credits || null;
      } finally {
        this._agyCreditsInFlight = null;
      }
    })();
    this._agyCreditsInFlight = task;
    return task;
  }

  async ensureOfficialAgyModelCatalog({ force = false } = {}) {
    await this.refreshAgyAuthStatus();
    if (!this.isAgyAuthenticated()) {
      return this._agyModelCatalogCache?.models || null;
    }
    const { agyBin } = this.resolveBinaries();
    if (!agyBin) {
      return this._agyModelCatalogCache?.models || null;
    }
    const tokenFile = path.join(this.getGeminiHome(), 'antigravity-cli', 'antigravity-oauth-token');
    const tokenStat = await statFile(tokenFile).catch(() => null);
    const tokenMtimeMs = tokenStat?.mtimeMs || 0;
    const now = Date.now();
    const cached = this._agyModelCatalogCache;
    if (!force && cached) {
      const hasSpecs = Array.isArray(cached.discoveredSpecs) && cached.discoveredSpecs.length > 0;
      if (hasSpecs && (now - cached.at) < 600_000) return cached.models;
      if (!hasSpecs && cached.tokenMtimeMs === tokenMtimeMs && (now - cached.at) < 3_000) return cached.models;
    }
    if (this._agyModelCatalogInFlight) return this._agyModelCatalogInFlight;
    const task = (async () => {
      try {
        // Strictly official CLI path: query `agy models` directly instead of calling private cloudcode-pa HTTP endpoints.
        const cliStdout = await execAgyModelsList(agyBin, this.#agyCliEnv());
        const cliParsed = cliStdout ? parseAgyModelsCliOutput(cliStdout) : { specs: [], efforts: {}, contextWindows: {} };
        const cliAuthoritative = cliParsed.specs.length > 0;
        const finalModels = Object.keys(cliParsed.contextWindows || {}).length > 0
          ? { ...(cached?.models || {}), ...cliParsed.contextWindows }
          : (cached?.models || {});
        const finalEfforts = cliAuthoritative
          ? cliParsed.efforts
          : (cached?.efforts || {});
        const finalDiscoveredSpecs = cliAuthoritative
          ? cliParsed.specs
          : (cached?.discoveredSpecs || []);
        this._agyModelCatalogCache = {
          at: Date.now(),
          tokenMtimeMs,
          models: finalModels,
          efforts: finalEfforts,
          discoveredSpecs: finalDiscoveredSpecs,
          cliAuthoritative: cliAuthoritative || Boolean(cached?.cliAuthoritative),
        };
        return finalModels;
      } catch {
        const fallbackModels = cached?.models || {};
        this._agyModelCatalogCache = {
          at: Date.now(),
          tokenMtimeMs,
          models: fallbackModels,
          efforts: cached?.efforts || {},
          discoveredSpecs: cached?.discoveredSpecs || [],
          cliAuthoritative: Boolean(cached?.cliAuthoritative),
        };
        return fallbackModels;
      } finally {
        this._agyModelCatalogInFlight = null;
      }
    })();
    this._agyModelCatalogInFlight = task;
    return task;
  }

  resolveOfficialAgyContextWindow(modelId, effort = '') {
    const parsed = parseExternalModel(modelId);
    if (!parsed || parsed.engine !== 'agy') return null;
    const modelsMap = this._agyModelCatalogCache?.models;
    if (!modelsMap || typeof modelsMap !== 'object') return null;
    const raw = parsed.rawModel;
    const eff = String(effort || '').trim().toLowerCase();
    const candidates = [
      eff ? `${raw}-${eff}` : '',
      raw,
      `${raw}-max`,
      `${raw}-xhigh`,
      `${raw}-high`,
      `${raw}-medium`,
      `${raw}-low`,
      `${raw}-tiered`,
      ...(/orchestrator/i.test(raw)
        ? (/neon/i.test(raw)
          ? ['gemini-4-neon-high', 'gemini-4-neon-medium']
          : (/argon/i.test(raw) ? ['gemini-4-argon-high', 'gemini-4-argon-medium'] : ['gemini-4-carbon-high', 'gemini-4-carbon-medium']))
        : []),
    ].filter(Boolean);
    for (const key of candidates) {
      const val = modelsMap[key];
      if (Number.isFinite(val) && val > 0) return val;
    }
    return null;
  }

  supportsAgyModelEffort(modelId) {
    const dyn = this.resolveOfficialAgyEfforts(modelId);
    if (Array.isArray(dyn)) return dyn.length > 0;
    const parsed = parseExternalModel(modelId);
    if (!parsed || parsed.engine !== 'agy') return true;
    const spec = [...AGY_MODELS, ...(this._agyModelCatalogCache?.discoveredSpecs || [])].find((s) => s.id === parsed.fullModel || s.model === parsed.fullModel);
    if (Array.isArray(spec?.supportedReasoningEfforts)) return spec.supportedReasoningEfforts.length > 0;
    return !/orchestrator/i.test(parsed.rawModel);
  }

  resolveOfficialAgyEfforts(modelId) {
    const parsed = parseExternalModel(modelId);
    if (!parsed || parsed.engine !== 'agy') return null;
    const effortsMap = this._agyModelCatalogCache?.efforts;
    if (!effortsMap || typeof effortsMap !== 'object') return null;
    const list = effortsMap[parsed.rawModel];
    if (!Array.isArray(list)) return null;
    return list.map((effort) => ({ reasoningEffort: effort, description: `${effort} reasoning effort` }));
  }

  resolveCustomContextWindow(modelId) {
    const actual = this.customProviders.liveColabWindow(modelId);
    if (actual) return actual;
    const resolved = this.customProviders.resolveModel(modelId);
    const win = finiteNonNegInt(resolved?.model?.contextWindow);
    return win && win > 0 ? win : null;
  }

  resolveDshContextWindow(modelId) {
    if (isCustomModel(modelId)) {
      return this.resolveCustomContextWindow(modelId);
    }
    const configured = this.customProviders.get('deepseek')?.models.find(m => m.id === String(modelId || '').replace(/^dsh\//, ''));
    return configured?.contextWindow ?? null;
  }

  resolveAgyTranscriptPath(sessionId, { collectionScope } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || !SAFE_THREAD_ID_RE.test(sid)) return '';
    const candidateHomes = [
      this.getGeminiHome(),
      collectionScope?.client?.collectionPaths?.geminiHome,
    ].filter((dir) => typeof dir === 'string' && dir.trim());
    const seen = new Set();
    for (const home of candidateHomes) {
      const resolvedHome = path.resolve(home);
      if (seen.has(resolvedHome)) continue;
      seen.add(resolvedHome);
      const candidate = path.join(resolvedHome, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // try next candidate
      }
    }
    return '';
  }

  resolveAgyFullTranscriptPath(sessionId, { collectionScope, extraGeminiDir = '' } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || !SAFE_THREAD_ID_RE.test(sid)) return '';
    const homes = [
      this.getGeminiHome(),
      collectionScope?.client?.collectionPaths?.geminiHome,
      extraGeminiDir,
    ].filter((d) => typeof d === 'string' && d.trim());
    const seen = new Set();
    for (const h of homes) {
      const rh = path.resolve(h);
      if (seen.has(rh)) continue;
      seen.add(rh);
      for (const rel of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const candidate = path.join(rh, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs', rel);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {}
      }
    }
    return '';
  }

  resolveAgySwarmDir(sessionId, { collectionScope } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || !SAFE_THREAD_ID_RE.test(sid)) return '';
    const homes = [this.getGeminiHome(), collectionScope?.client?.collectionPaths?.geminiHome].filter((d) => typeof d === 'string' && d.trim());
    const seen = new Set();
    for (const h of homes) {
      const rh = path.resolve(h);
      if (seen.has(rh)) continue;
      seen.add(rh);
      const dir = path.join(rh, 'antigravity-cli', 'brain', sid, '.system_generated', 'swarm');
      try {
        if (fs.statSync(path.join(dir, 'members.json')).isFile()) return dir;
      } catch {}
    }
    return '';
  }

  async readAgySwarmSnapshot(sessionId, { collectionScope } = {}) {
    const swarmDir = this.resolveAgySwarmDir(sessionId, { collectionScope });
    if (!swarmDir) return null;
    const brainRoot = path.resolve(swarmDir, '..', '..', '..');
    let membersRaw;
    try { membersRaw = JSON.parse(await readFile(path.join(swarmDir, 'members.json'), 'utf8')); } catch { return null; }
    if (!membersRaw || typeof membersRaw !== 'object') return null;
    const title = String(membersRaw.title || '').trim() || 'Antigravity Swarm';
    const membersObj = (membersRaw.members && typeof membersRaw.members === 'object') ? membersRaw.members : {};
    let boardMessages = [], boardSize = 0;
    try {
      const bp = path.join(swarmDir, 'board.jsonl');
      const bst = await statFile(bp).catch(() => null);
      if (bst?.isFile() && bst.size > 0) {
        boardSize = bst.size;
        const maxRead = Math.min(bst.size, 512 * 1024), startOffset = bst.size - maxRead;
        const fh = await openFile(bp, 'r');
        try {
          const buf = Buffer.allocUnsafe(maxRead);
          let pos = 0;
          while (pos < maxRead) {
            const { bytesRead } = await fh.read(buf, pos, maxRead - pos, startOffset + pos);
            if (!bytesRead) break;
            pos += bytesRead;
          }
          const lines = buf.subarray(0, pos).toString('utf8').split(/\r?\n/);
          if (startOffset > 0 && lines.length > 1) lines.shift();
          for (const line of lines) {
            if (!line.trim()) continue;
            try { const p = JSON.parse(line); if (p && typeof p === 'object') boardMessages.push(p); } catch {}
          }
        } finally { await fh.close().catch(() => {}); }
      }
    } catch { boardMessages = []; }
    const donePosted = boardMessages.some((m) => String(m?.agent || '') === 'coordinator' && /^\[done\]/i.test(String(m?.text || '').trim()));
    const latestByAgent = new Map();
    for (const m of boardMessages) if (m?.agent) latestByAgent.set(String(m.agent).trim(), m);
    const agentsStates = {}, memberRows = [], sigParts = [`t:${title}`, `b:${boardSize}:${boardMessages.length}`, `d:${donePosted ? 1 : 0}`];
    for (const [name, info] of Object.entries(membersObj)) {
      if (!info || typeof info !== 'object') continue;
      const role = String(info.role || (/^(narrator|monitor)(?:-\d+)?$/i.test(name) ? name.replace(/-\d+$/, '') : 'worker'));
      const killed = Boolean(info.killed), waitSince = Number(info.wait_since) || 0, lastRead = Number(info.last_read_seq) || 0;
      const modelLabel = String(info.model || '').trim(), mConv = String(info.conversation_id || '').trim();
      let trSize = 0;
      if (mConv && SAFE_THREAD_ID_RE.test(mConv)) {
        const tst = await statFile(path.join(brainRoot, mConv, '.system_generated', 'logs', 'transcript.jsonl')).catch(() => null);
        if (tst?.isFile()) trSize = tst.size;
      }
      const status = killed ? 'cancelled' : (donePosted ? 'completed' : 'running');
      const stateTag = killed ? '已终止' : (donePosted ? '已完成' : (waitSince > 0 ? '待命休眠 (0 Token)' : '工作中'));
      const lp = latestByAgent.get(name);
      const snippet = lp?.text ? `#${lp.seq ?? '?'} ${String(lp.text).replace(/\s+/g, ' ').trim().slice(0, 220)}` : '';
      const meta = `[${role}${modelLabel ? ` · ${modelLabel}` : ''} · ${stateTag}]`;
      agentsStates[name] = { status, message: snippet ? `${meta} ${snippet}` : meta };
      memberRows.push({ name, role, model: modelLabel || 'default', stateTag, snippet });
      sigParts.push(`${name}:${status}:${waitSince}:${lastRead}:${trSize}`);
    }
    if (boardMessages.length > 0) {
      const feed = boardMessages.slice(-12).map((m) => `#${m.seq ?? '?'} @${String(m.agent || 'agent')}: ${String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 260)}`).join('\n');
      agentsStates['shared-board'] = { status: donePosted ? 'completed' : 'running', message: `[共享留言板 · 共 ${boardMessages.length} 条]\n${feed}` };
    }
    const md = [`**Swarm 协同看板：${title}**（状态：${donePosted ? '已完成' : '运行中'} · 成员 ${memberRows.length} · 留言 ${boardMessages.length} 条）`, ''];
    if (memberRows.length) {
      md.push('| 成员 | 角色 | 模型 | 当前状态 | 最近进展 |', '| :--- | :--- | :--- | :--- | :--- |');
      for (const r of memberRows) md.push(`| \`${r.name}\` | ${r.role} | \`${r.model}\` | ${r.stateTag} | ${(r.snippet || '—').replace(/\|/g, '\\|')} |`);
      md.push('');
    }
    if (boardMessages.length) {
      md.push('**最近共享留言板动态：**');
      for (const m of boardMessages.slice(-10)) md.push(`- \`#${m.seq ?? '?'}\` **${String(m.agent || 'agent')}**: ${String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 300)}`);
    }
    const allWorkersIdle = memberRows.length > 0 && memberRows.every((r) => r.stateTag !== '工作中');
    return { swarmDir, title, donePosted, allWorkersIdle, agentsStates, markdown: md.join('\n'), activitySignature: sigParts.join('|'), renderSignature: JSON.stringify({ title, donePosted, agentsStates }) };
  }

  createAgyTranscriptTailer({ getSessionId, collectionScope } = {}) {
    let tracker = createEmptyAgyTranscriptTracker('');
    return {
      hasFile: () => Boolean(tracker.filePath),
      getByteOffset: () => tracker.offset,
      sync: async () => {
        const sid = String(typeof getSessionId === 'function' ? getSessionId() : (getSessionId || '')).trim();
        if (!sid || !SAFE_THREAD_ID_RE.test(sid)) {
          return summarizeAgyTranscriptTracker(tracker);
        }
        if (tracker.sessionId !== sid) {
          tracker = createEmptyAgyTranscriptTracker(sid);
        }
        const filePath = tracker.filePath || this.resolveAgyTranscriptPath(sid, { collectionScope });
        if (!filePath) return summarizeAgyTranscriptTracker(tracker);
        tracker.filePath = filePath;
        const st = await statFile(filePath).catch(() => null);
        if (!st?.isFile()) return summarizeAgyTranscriptTracker(tracker);
        if (st.size < tracker.offset) {
          tracker = createEmptyAgyTranscriptTracker(sid);
          tracker.filePath = filePath;
        }
        if (st.size > tracker.offset) {
          const toRead = st.size - tracker.offset;
          const handle = await openFile(filePath, 'r');
          try {
            const buf = Buffer.allocUnsafe(toRead);
            let pos = 0;
            while (pos < toRead) {
              const { bytesRead } = await handle.read(buf, pos, toRead - pos, tracker.offset + pos);
              if (!bytesRead) break;
              pos += bytesRead;
            }
            if (pos > 0) {
              tracker.offset += pos;
              const chunkText = tracker.partial + tracker.decoder.write(buf.subarray(0, pos));
              const parts = chunkText.split(/\r?\n/);
              tracker.partial = parts.pop() ?? '';
              for (const line of parts) parseAgyTranscriptLine(line, tracker);
            }
          } finally {
            await handle.close().catch(() => {});
          }
        }
        return summarizeAgyTranscriptTracker(tracker);
      },
    };
  }

  async readAgyTranscriptUsage(sessionId, { collectionScope } = {}) {
    const tailer = this.createAgyTranscriptTailer({ getSessionId: () => sessionId, collectionScope });
    return tailer.sync();
  }

  async getPlatformUsageSummary(_stateDir, { force = false } = {}) {
    // Share the entire refresh, including the asynchronous account check.
    // Two simultaneous forced reads must not invoke both CLI commands twice.
    if (!force) return this.#platformUsageSummary(_stateDir, false);
    const key = _stateDir || this.getStateDir() || '';
    this._usageRefreshes ??= new Map();
    if (this._usageRefreshes.has(key)) return this._usageRefreshes.get(key);
    const task = this.#platformUsageSummary(_stateDir, true);
    this._usageRefreshes.set(key, task);
    try {
      return await task;
    } finally {
      if (this._usageRefreshes.get(key) === task) this._usageRefreshes.delete(key);
    }
  }

  async #platformUsageSummary(_stateDir, force) {
    await this.refreshAgyAuthStatus({ force });
    const nowMs = Date.now();
    const [agyWindows, agyCredits] = await Promise.all([
      this.#fetchRealAgyQuotaWindows({ force, stateDir: _stateDir }),
      this.#fetchRealAgyCredits({ force }),
    ]);
    const auth = this.getExternalAuthStatus();

    return {
      at: nowMs,
      agy: {
        engine: 'agy',
        label: 'Google Antigravity',
        installed: Boolean(auth.agy?.installed),
        authenticated: Boolean(auth.agy?.authenticated),
        email: auth.agy?.email || null,
        windows: agyWindows,
        ...(agyCredits ? { credits: agyCredits } : {}),
        ...(this._agyQuotaSource ? { source: this._agyQuotaSource } : {}),
        at: this._agyQuotaCache?.at ?? null,
        stale: Boolean(this._agyQuotaFailed),
      },
      dsh: {
        engine: 'dsh',
        label: 'DeepSeek Harness',
        installed: Boolean(auth.dsh?.installed),
        authenticated: Boolean(auth.dsh?.authenticated),
        customProviderCount: Array.isArray(auth.custom?.providers) ? auth.custom.providers.length : 0,
        windows: [],
        at: nowMs,
        stale: false,
      },
    };
  }

  async getPlatformCapabilities({ codexHome = '', workspace = '', force = false } = {}) {
    const auth = this.getExternalAuthStatus();
    const { dshBin } = this.resolveBinaries();
    const liveModels = await this.listModelsAsync();
    const agyMcpMap = new Map();
    const readMcp = (file, target, platform, installed = true) => {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const [name, cfg] of Object.entries(parsed?.mcpServers || {})) {
          if (!cfg || typeof cfg !== 'object' || (!cfg.command && !cfg.url && !cfg.serverUrl)) continue;
          const enabled = cfg.enabled !== false && !cfg.disabled;
          const ready = Boolean(installed && enabled);
          const transport = cfg.command ? 'stdio' : (cfg.url || cfg.serverUrl ? 'http' : 'config');
          target.set(name, {
            id: name,
            name: name === SHARED_MCP_NAME ? 'cweb_chatgpt 统一 MCP 网关' : name,
            platform,
            transport,
            ready,
            statusKey: ready ? 'capabilityEnabled' : 'capabilityInactive',
            description: name === SHARED_MCP_NAME
              ? '由 Codex Web 自动挂载的统一 MCP 聚合网关，实时路由服务器直连上游与授权连接器。'
              : `本机 ${transport.toUpperCase()} MCP 配置`,
            technical: file,
          });
        }
      } catch {}
    };
    const geminiHome = this.getGeminiHome();
    const agyUserHome = path.basename(geminiHome) === '.gemini'
      ? path.dirname(geminiHome)
      : (this.env.HOME || os.homedir());
    readMcp(path.join(geminiHome, 'settings.json'), agyMcpMap, 'agy', Boolean(auth.agy.installed));
    readMcp(path.join(geminiHome, 'config', 'mcp_config.json'), agyMcpMap, 'agy', Boolean(auth.agy.installed));

    this.checkEngineFingerprints();
    const agySkillScan = scanSkillsFromRootsSync(
      resolveAgySkillRoots({ env: { ...this.env, HOME: agyUserHome }, geminiHome, workspace }),
      { platform: 'agy', ready: Boolean(auth.agy.installed) },
    );
    const agySkills = agySkillScan.skills;
    const agySkillSources = agySkillScan.sources;

    const stripUnauthedSuffix = (value) => String(value || '')
      .replace(/\s*\((?:未登录|Unauthenticated)\)\s*$/i, '')
      .replace(/\s*·\s*未登录\)$/, ')')
      .trim();

    const agyTools = liveModels
      .filter((m) => String(m.id || '').startsWith('agy/'))
      .map((m) => ({
        name: stripUnauthedSuffix(m.displayName || m.id.slice(4)),
        platform: 'agy',
        kind: 'model',
        ready: Boolean(auth.agy.authenticated),
        statusKey: auth.agy.authenticated ? 'capabilityActive' : 'capabilityNotLoggedIn',
        description: m.description,
        technical: `agy acp --stdio (model=${m.id.slice(4)})`,
      }));

    // 2. Real DeepSeek Harness (dsh) MCP servers, strictly isolated Skills (DSH native + neutral ~/.agents/skills only), and built-in Harness Tools/Plugins
    const dshRuntime = auth.dsh?.installed
      ? (this._dshRuntimeCache || (this._dshRuntimeCache = inspectInstalledDshRuntimeSync(dshBin, this.getDshHome())))
      : { dshPkgDir: '', mcpClientPkg: null, plugins: [] };
    const dshMcpMap = new Map();
    if (auth.dsh?.installed && this.createSharedMcp && fs.existsSync(sharedMcpScript) && (!dshRuntime.dshPkgDir || dshRuntime.mcpClientPkg)) {
      dshMcpMap.set(SHARED_MCP_NAME, {
        id: SHARED_MCP_NAME,
        name: 'cweb_chatgpt 统一 MCP 网关',
        platform: 'dsh',
        transport: 'stdio',
        ready: true,
        statusKey: 'capabilityEnabled',
        description: '由 Codex Web 通过 @deepseek-ai/dsh-mcp-client 自动挂载统一 MCP 网关，实时路由服务器直连上游与授权连接器。',
        technical: dshRuntime.mcpClientPkg
          ? `@deepseek-ai/dsh-mcp-client@${dshRuntime.mcpClientPkg.version} · ${sharedMcpScript}`
          : sharedMcpScript,
      });
    }
    readMcp(path.join(this.getDshHome(), 'mcp.json'), dshMcpMap, 'dsh', Boolean(auth.dsh?.installed));

    const dshSkillScan = scanSkillsFromRootsSync(
      resolveDshSkillRoots({ env: this.env, dshHome: this.getDshHome(), workspace }),
      { platform: 'dsh', ready: Boolean(auth.dsh?.installed) },
    );
    const dshSkills = dshSkillScan.skills;
    const dshSkillSources = dshSkillScan.sources;

    const customSpecs = this.listCustomModelSpecs();
    const officialDshSpecs = this.officialModelSpecs();
    const dshTools = !auth.dsh?.installed
      ? []
      : [
        ...(auth.dsh?.authenticated
          ? officialDshSpecs.map((m) => {
            const rawModelId = String(m.id || '').replace(/^dsh\//, '');
            const label = m.name || m.displayName || rawModelId;
            return {
              name: /DeepSeek Harness/i.test(label) ? label : `${label} (DeepSeek Harness)`,
              platform: 'dsh',
              kind: 'model',
              ready: true,
              statusKey: 'capabilityActive',
              description: m.description,
              technical: `dsh --profile sdk --model deepseek-official/${rawModelId}`,
            };
          })
          : []),
        ...customSpecs.map((m) => ({
          name: m.displayName,
          platform: 'dsh',
          kind: 'model',
          ready: true,
          statusKey: 'capabilityActive',
          description: m.description,
          technical: `dsh --profile sdk --model ${m.id}`,
        })),
        ...dshRuntime.plugins.map((plugin) => ({
          name: plugin.name,
          platform: 'dsh',
          kind: 'plugin',
          ready: true,
          statusKey: 'capabilityEnabled',
          description: plugin.description,
          technical: plugin.technical,
        })),
      ];

    return {
      agy: {
        installed: Boolean(auth.agy.installed),
        authenticated: Boolean(auth.agy.authenticated),
        mcp: [...agyMcpMap.values()],
        skills: agySkills,
        skillSources: agySkillSources,
        tools: agyTools,
      },
      dsh: {
        installed: Boolean(auth.dsh?.installed),
        authenticated: Boolean(auth.dsh?.authenticated),
        mcp: [...dshMcpMap.values()],
        skills: dshSkills,
        skillSources: dshSkillSources,
        tools: dshTools,
      },
    };
  }

  getAgyAuthenticatedEmail() {
    if (this._agyAuthStatus?.value) return this._agyAuthStatus.value.email;
    try {
      const tokenFile = path.join(this.getGeminiHome(), "antigravity-cli", "antigravity-oauth-token");
      const parsed = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
      return typeof parsed?.id_token_email === "string" && parsed.id_token_email.trim()
        ? parsed.id_token_email.trim()
        : null;
    } catch {
      return null;
    }
  }

  agyModelSpecs() {
    const cache = this._agyModelCatalogCache;
    const discovered = cache?.discoveredSpecs || [];
    if (cache?.cliAuthoritative && discovered.length) return discovered;
    return [...AGY_MODELS, ...discovered.filter(s => !AGY_MODELS.some(st => st.id === s.id))];
  }

  getExternalAuthStatus() {
    const { agyBin, dshBin } = this.resolveBinaries();
    const agyAuthenticated = Boolean(agyBin) && this.isAgyAuthenticated();
    const dshAuthenticated = Boolean(dshBin) && this.isDshAuthenticated();
    const agyPending = Boolean(this.pendingAgyLogin?.child && this.pendingAgyLogin.child.exitCode === null);
    return {
      agy: {
        installed: Boolean(agyBin),
        authenticated: agyAuthenticated,
        email: this.getAgyAuthenticatedEmail(),
        pendingLogin: agyPending,
        authUrl: agyPending ? (this.pendingAgyLogin.authUrl || null) : null,
        models: agyBin ? this.agyModelSpecs().map(m => m.displayName) : [],
      },
      dsh: {
        installed: Boolean(dshBin),
        authenticated: dshAuthenticated,
        models: dshBin ? this.officialModelSpecs().map(m => m.displayName) : [],
      },
      custom: {
        runnerEngine: 'dsh',
        runnerLabel: 'DeepSeek Harness (dsh)',
        runnerInstalled: Boolean(dshBin),
        runnerAuthenticated: Boolean(dshBin),
        providers: this.customProviders.listPublic(),
      },
    };
  }

  async startAgyOAuthLogin({ cwd = process.cwd() } = {}) {
    const { agyBin } = this.resolveBinaries();
    if (!agyBin) {
      const err = new Error("Antigravity CLI (agy) 未安装");
      err.status = 503;
      throw err;
    }
    await this.#handleAgyOAuthStep({
      binary: agyBin,
      cwd,
      rawUserPrompt: "/login",
      isLoginCmd: true,
      isPendingAgyCallback: false,
    });
    const ok = Boolean(this.pendingAgyLogin?.authUrl);
    return {
      ok,
      ...(ok ? {} : { error: this.lastAgyOAuthError || "无法获取 Google Antigravity OAuth 授权链接" }),
      ...this.getExternalAuthStatus().agy,
    };
  }

  async submitAgyOAuthCode({ code, cwd = process.cwd() } = {}) {
    const { agyBin } = this.resolveBinaries();
    if (!agyBin) {
      const err = new Error("Antigravity CLI (agy) 未安装");
      err.status = 503;
      throw err;
    }
    const rawCode = String(code || "").trim();
    if (!rawCode) {
      const err = new Error("请粘贴 Google OAuth 授权回调 URL 或授权码");
      err.status = 400;
      throw err;
    }
    if (!this.pendingAgyLogin?.child) {
      const err = new Error("当前没有进行中的 Google OAuth 会话，请先点击「OAuth 登录」获取最新授权链接");
      err.status = 409;
      throw err;
    }
    const message = await this.#handleAgyOAuthStep({
      binary: agyBin,
      cwd,
      rawUserPrompt: rawCode,
      isLoginCmd: false,
      isPendingAgyCallback: true,
    });
    const status = this.getExternalAuthStatus().agy;
    const ok = status.authenticated && !this.lastAgyOAuthError;
    return {
      ok,
      message,
      ...(ok ? {} : { error: "Google OAuth 授权码验证未通过，请重新点击「OAuth 登录」获取新链接" }),
      ...status,
    };
  }

  async logoutExternalEngine({ engine } = {}) {
    const target = String(engine || "").toLowerCase();
    if (target === "agy") {
      if (this.pendingAgyLogin?.child) {
        if (this.pendingAgyLogin.timer) clearTimeout(this.pendingAgyLogin.timer);
        try { this.pendingAgyLogin.child.kill("SIGTERM"); } catch {}
        this.pendingAgyLogin = null;
      }
      const { agyBin } = this.resolveBinaries();
      const official = await this.refreshAgyAuthStatus({ force: true });
      let usedOfficialLogout = false;
      if (official) {
        await this.agyAcpPool.closeAll({ shuttingDown: false });
        const exited = await runAgyAccountCommand(agyBin, ['logout'], this.#agyCliEnv());
        // Headless keyring cleanup can fail after the file has been removed.
        const after = await this.refreshAgyAuthStatus({ force: true });
        usedOfficialLogout = after ? !after.authenticated : exited;
      } else {
        if (agyBin && this.#shouldUseAgyAcp({})) {
          const res = await this.agyAcpPool.logout({
            binary: agyBin, hostGemini: this.getGeminiHome(), baseEnv: this.#agyCliEnv(),
          }).catch(() => null);
          usedOfficialLogout = Boolean(res?.usedRpc);
        } else {
          await this.agyAcpPool.closeAll({ shuttingDown: false });
        }
        // Pre-login-command releases may have neither a logout RPC nor a keyring.
        await rm(path.join(this.getGeminiHome(), 'antigravity-cli', 'antigravity-oauth-token'), { force: true });
      }
      this.#clearAgyAccountCaches();
      const status = this.getExternalAuthStatus().agy;
      const ok = official ? usedOfficialLogout : !status.authenticated;
      return { ok, engine: 'agy', usedOfficialLogout, ...status,
        ...(!ok ? { error: 'Antigravity 仍处于登录状态，请稍后重试。' } : {}) };
    }
    const err = new Error(`Unsupported external engine: ${engine}`);
    err.status = 400;
    throw err;
  }

  listModels() {
    this.checkEngineFingerprints();
    const { agyBin, dshBin } = this.resolveBinaries();
    const models = [];
    if (agyBin) {
      const agyAuthed = this.isAgyAuthenticated();
      for (const spec of this.agyModelSpecs()) {
        const officialContextWindow = this.resolveOfficialAgyContextWindow(spec.id, spec.defaultReasoningEffort || 'high');
        const officialEfforts = this.resolveOfficialAgyEfforts(spec.id);
        const supportedReasoningEfforts = officialEfforts ?? spec.supportedReasoningEfforts;
        const defaultReasoningEffort = Array.isArray(supportedReasoningEfforts)
          ? (supportedReasoningEfforts.length === 0 ? null : (supportedReasoningEfforts.some((e) => e.reasoningEffort === (spec.defaultReasoningEffort || 'high')) ? (spec.defaultReasoningEffort || 'high') : supportedReasoningEfforts[supportedReasoningEfforts.length - 1].reasoningEffort))
          : (spec.defaultReasoningEffort !== undefined ? spec.defaultReasoningEffort : 'high');
        models.push(buildModelEntry({
          ...spec,
          ...(Array.isArray(supportedReasoningEfforts) ? { supportedReasoningEfforts, defaultReasoningEffort } : {}),
          contextWindow: officialContextWindow ?? spec.contextWindow ?? null,
        }, agyAuthed));
      }
    }
    if (dshBin) {
      for (const spec of this.officialModelSpecs()) models.push(buildModelEntry(spec, this.isDshAuthenticated()));
      for (const spec of this.listCustomModelSpecs()) models.push(buildModelEntry(spec, true));
    }
    if (this.companionsHub) {
      for (const spec of COMPANION_MODELS) {
        const adapter = this.companionsHub[spec.companion];
        const health = this.getCompanionHealth(spec.companion);
        if (!health.enabled) continue;
        const meta = typeof adapter?.getScheduleMeta === 'function' ? adapter.getScheduleMeta() : null;
        const liveOnline = typeof adapter?.isOnline === 'function' ? adapter.isOnline() : null;
        const db = liveOnline?.doorbell || null;
        let companionStatus = health.online ? '在线' : '离线';
        if (spec.companion === 'gemini') {
          if (db?.warmOnline) companionStatus = '热态在线';
          else if (Number(db?.cooldownRemainingSec || 0) > 0) companionStatus = '冷却中';
          else if (health.online) companionStatus = '就绪';
          else companionStatus = '未配置';
        }
        const liveName = String(meta?.profile?.name || '').trim();
        models.push({
          ...buildModelEntry({
            ...spec,
            ...(liveName ? { displayName: liveName } : {}),
            contextWindow: null,
          }, true),
          companion: spec.companion,
          companionOnline: Boolean(health.online),
          companionStatus,
        });
      }
    }
    return models;
  }

  officialModelSpecs() {
    const provider = this.customProviders.get('deepseek');
    if (!provider) return [];
    return this.providerModelSpecs(provider);
  }

  providerModelSpecs(provider) {
    if (!provider.enabled || !provider.apiKey || (provider.preset && !this.customProviders.catalog.has(provider.preset))) return [];
    const prefix = provider.preset === 'deepseek' ? 'dsh' : `custom/${provider.id}`;
    return provider.models.filter(m => m.enabled).map(model => {
      const id = `${prefix}/${model.id}`;
      return {
        id, model: id, displayName: `${model.displayName} (${provider.name})`,
        description: `${provider.name} · ${model.id} · DeepSeek Harness`,
        inputModalities: model.image ? ['text', 'image'] : ['text'],
        supportedReasoningEfforts: dshModelEfforts(model).map(reasoningEffort => ({
          reasoningEffort, description: `${reasoningEffort} reasoning effort`,
        })),
        defaultReasoningEffort: resolveDshModelEffort(model, '') || null,
        contextWindow: (provider.preset === 'colab' && this.customProviders.liveColabWindow(id)) || model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
      };
    });
  }

  listCustomModelSpecs() {
    return this.customProviders.listSync().filter(p => p.preset !== 'deepseek').flatMap(p => this.providerModelSpecs(p));
  }

  resolveCustomReasoningEffort(model, effort) {
    const parsed = parseExternalModel(model);
    if (parsed?.engine !== 'dsh') return effort;
    const configured = parsed.platform === 'dsh'
      ? this.customProviders.get('deepseek')?.models.find(m => m.id === parsed.rawModel)
      : this.customProviders.resolveModel(model)?.model;
    return configured ? resolveDshModelEffort(configured, effort) : effort;
  }

  async prepareCustomModelRun(parsedModel, effort) {
    const resolved = this.customProviders.resolveModel(parsedModel.fullModel);
    if (!resolved?.provider || resolved.provider.enabled === false) {
      throw Object.assign(new Error(`未找到第三方提供商「${parsedModel.providerId}」，请在设置 → 模型与压缩中重新配置。`), { status: 400, code: 'CUSTOM_PROVIDER_NOT_FOUND' });
    }
    if (!resolved.model || resolved.model.enabled === false) {
      throw Object.assign(new Error(`提供商「${resolved.provider.name}」中没有已启用的模型 ${parsedModel.modelId}，请刷新模型列表。`), { status: 400, code: 'CUSTOM_MODEL_NOT_FOUND' });
    }
    return resolveDshModelEffort(resolved.model, effort);
  }

  async listModelsAsync() {
    if (this.resolveBinaries().agyBin) await this.ensureOfficialAgyModelCatalog();
    return this.listModels();
  }

  ledgerDir(stateDir = this.getStateDir()) {
    return path.join(path.resolve(String(stateDir)), 'external-turns');
  }

  ledgerPath(threadId, stateDir = this.getStateDir()) {
    const id = String(threadId || '').trim();
    if (!id || !SAFE_THREAD_ID_RE.test(id)) {
      const safe = Buffer.from(id || 'default').toString('hex').slice(0, 96);
      return path.join(this.ledgerDir(stateDir), `${safe}.json`);
    }
    return path.join(this.ledgerDir(stateDir), `${id}.json`);
  }

  defaultLedger() {
    return {
      threadName: null,
      cwd: null,
      createdAt: null,
      archived: false,
      deleted: false,
      externalCollaborationMode: null,
      agyPlanAwaitingApproval: false,
      lastModel: null,
      lastEffort: null,
      queuedPrompts: [],
      queueDeliveries: [],
      agySessionId: null,
      dshSessionId: null,
      dotsSessionId: null,
      museSessionId: null,
      geminiSessionId: null,
      dshPlanModeActive: false,
      handoffPositions: {},
      lastSyncedTurnIndex: 0,
      lastAgySyncedTurnCount: 0,
      lastDshSyncedTurnCount: 0,
      lastDotsSyncedTurnCount: 0,
      lastMuseSyncedTurnCount: 0,
      lastGeminiSyncedTurnCount: 0,
      compactedSummary: null,
      compactedAtTurnCount: 0,
      agySeededWithCompactSummary: false,
      dshSeededWithCompactSummary: false,
      dotsSeededWithCompactSummary: false,
      museSeededWithCompactSummary: false,
      geminiSeededWithCompactSummary: false,
      pendingCodexCompactSummary: null,
      estimatedInputTokens: 0,
      cumulativeTotalTokens: 0,
      lastTokenUsage: null,
      externalTurns: [],
    };
  }

  getColdArchive(stateDir = this.getStateDir()) {
    const resolved = path.resolve(String(stateDir || this.getStateDir() || ''));
    if (!this.coldArchives.has(resolved)) {
      this.coldArchives.set(resolved, new ColdTurnArchive(resolved));
      while (this.coldArchives.size > 64) {
        const oldestKey = this.coldArchives.keys().next().value;
        const oldest = this.coldArchives.get(oldestKey);
        this.coldArchives.delete(oldestKey);
        try { oldest?.close(); } catch { /* ignore */ }
      }
    }
    return this.coldArchives.get(resolved);
  }

  closeColdArchives() {
    for (const store of this.coldArchives.values()) {
      try { store.close(); } catch { /* ignore */ }
    }
    this.coldArchives.clear();
  }

  async readLedger(threadId, stateDir = this.getStateDir(), { readonly = false, includeCold = false } = {}) {
    const file = this.ledgerPath(threadId, stateDir);
    const rKey = this.runKey(threadId, stateDir);
    const activeBefore = this.activeRuns.get(rKey);
    const pendingWrite = this.writeQueues.get(file);
    const activeLocks = queueLockScope.getStore();
    if (pendingWrite && !(activeLocks instanceof Set && activeLocks.has(rKey))) {
      await pendingWrite.catch(() => {});
    }
    try {
      const st = await statFile(file);
      const rawParsed = await this.ledgerDocuments.load(file, st);
      const parsed = readonly ? rawParsed : structuredClone(rawParsed);
      if (!parsed || typeof parsed !== 'object') return this.defaultLedger();
      const active = this.activeRuns.get(rKey) || activeBefore;
      const turns = (Array.isArray(parsed.externalTurns) ? parsed.externalTurns : []).filter(turn => turn && typeof turn === 'object').map(turn => {
        // Writers and page rendering deduplicate items. A metadata read must
        // not traverse every tool result in every historical turn again.
        if (active?.turnId === (turn.turnId || turn.id)) return active.snapshot || turn;
        if (turn.status !== 'inProgress') return turn;
        return { ...turn, status: 'interrupted', completedAt: Math.floor(timestampMs(turn.lastActivityAt || turn.completedAt) / 1000) || Math.floor(st.mtimeMs / 1000),
          error: { message: '服务重启后任务已停止，请确认工作进度后继续。' } };
      });
      // Preserve persisted queuedPrompts even if a prior turn crashed/restarted mid-flight,
      // so the user never loses queued messages and can still inspect/edit/cancel them.
      const queueDeliveries = this.mergeQueueDeliveries(threadId, stateDir, parsed.queueDeliveries);
      const deliveredIds = new Map(queueDeliveries.flatMap(item => [[item.id, item], [item.clientUserMessageId, item]]));
      const queuedPrompts = Array.isArray(parsed.queuedPrompts)
        ? parsed.queuedPrompts
          .filter(item => item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' && item.id)
          .map(item => !item.deliveryAttempt && Number(item.dispatchingAt) > 0
            ? { ...item, deliveryAttempt: { method: 'unknown', turnId: '', startedAt: Number(item.dispatchingAt) } } : item)
          .filter(item => {
            const receipt = deliveredIds.get(item.clientUserMessageId) || deliveredIds.get(item.id);
            // A legacy alias of an already accepted client ID is not new work.
            // Preserve intentional shutdown requeues, which use the same queue
            // ID without a pending delivery attempt.
            return !receipt || (!item.deliveryAttempt && receipt.id === item.id);
          })
          .slice(0, 32)
        : [];
      const ledger = {
        threadName: typeof parsed.threadName === 'string' && parsed.threadName.trim() ? parsed.threadName.trim() : null,
        cwd: typeof parsed.cwd === 'string' && parsed.cwd.trim() ? parsed.cwd.trim() : null,
        createdAt: Number.isFinite(Number(parsed.createdAt)) && Number(parsed.createdAt) > 0 ? Math.round(Number(parsed.createdAt)) : null,
        archived: Boolean(parsed.archived),
        deleted: Boolean(parsed.deleted),
        externalCollaborationMode: parsed.externalCollaborationMode || null,
        agyPlanAwaitingApproval: Boolean(parsed.agyPlanAwaitingApproval),
        lastModel: typeof parsed.lastModel === 'string' && parsed.lastModel ? parsed.lastModel : null,
        lastEffort: typeof parsed.lastEffort === 'string' && parsed.lastEffort ? parsed.lastEffort : null,
        queuedPrompts,
        queueDeliveries,
        withdrawnQueueIds: Array.isArray(parsed.withdrawnQueueIds) ? parsed.withdrawnQueueIds : [],
        ...(parsed.autoResumeOnBoot ? { autoResumeOnBoot: true } : {}),
        agySessionId: typeof parsed.agySessionId === 'string' ? parsed.agySessionId : null,
        dshSessionId: typeof parsed.dshSessionId === 'string' ? parsed.dshSessionId : null,
        dotsSessionId: typeof parsed.dotsSessionId === 'string' ? parsed.dotsSessionId : null,
        museSessionId: typeof parsed.museSessionId === 'string' ? parsed.museSessionId : null,
        geminiSessionId: typeof parsed.geminiSessionId === 'string' ? parsed.geminiSessionId : null,
        dshPlanModeActive: Boolean(parsed.dshPlanModeActive),
        handoffPositions: parsed.handoffPositions && typeof parsed.handoffPositions === 'object' ? parsed.handoffPositions : {},
        lastSyncedTurnIndex: Number.isInteger(parsed.lastSyncedTurnIndex) ? parsed.lastSyncedTurnIndex : 0,
        lastAgySyncedTurnCount: Number.isInteger(parsed.lastAgySyncedTurnCount) ? parsed.lastAgySyncedTurnCount : 0,
        lastDshSyncedTurnCount: Number.isInteger(parsed.lastDshSyncedTurnCount) ? parsed.lastDshSyncedTurnCount : 0,
        lastDotsSyncedTurnCount: Number.isInteger(parsed.lastDotsSyncedTurnCount) ? parsed.lastDotsSyncedTurnCount : 0,
        lastMuseSyncedTurnCount: Number.isInteger(parsed.lastMuseSyncedTurnCount) ? parsed.lastMuseSyncedTurnCount : 0,
        lastGeminiSyncedTurnCount: Number.isInteger(parsed.lastGeminiSyncedTurnCount) ? parsed.lastGeminiSyncedTurnCount : 0,
        compactedSummary: typeof parsed.compactedSummary === 'string' && parsed.compactedSummary ? parsed.compactedSummary : null,
        compactedAtTurnCount: Number.isInteger(parsed.compactedAtTurnCount) ? parsed.compactedAtTurnCount : 0,
        agySeededWithCompactSummary: Boolean(parsed.agySeededWithCompactSummary),
        dshSeededWithCompactSummary: Boolean(parsed.dshSeededWithCompactSummary),
        dotsSeededWithCompactSummary: Boolean(parsed.dotsSeededWithCompactSummary),
        museSeededWithCompactSummary: Boolean(parsed.museSeededWithCompactSummary),
        geminiSeededWithCompactSummary: Boolean(parsed.geminiSeededWithCompactSummary),
        pendingCodexCompactSummary: typeof parsed.pendingCodexCompactSummary === 'string' && parsed.pendingCodexCompactSummary ? parsed.pendingCodexCompactSummary : null,
        estimatedInputTokens: Number.isFinite(parsed.estimatedInputTokens) ? Number(parsed.estimatedInputTokens) : 0,
        cumulativeTotalTokens: Number.isFinite(parsed.cumulativeTotalTokens) ? Number(parsed.cumulativeTotalTokens) : 0,
        lastTokenUsage: normalizeStoredTokenUsage(active?.tokenUsageSnapshot ?? parsed.lastTokenUsage),
        ...(Number.isInteger(parsed.coldTurnCount) && parsed.coldTurnCount > 0 ? { coldTurnCount: parsed.coldTurnCount } : {}),
        externalTurns: includeCold
          ? (() => {
              const coldTurns = this.getColdArchive(stateDir).getAllTurns(threadId);
              if (!coldTurns.length) return turns;
              const hotIds = new Set(turns.map((t) => String(t.turnId || t.id || '')));
              return [...coldTurns.filter((t) => !hotIds.has(String(t?.turnId || t?.id || ''))), ...turns];
            })()
          : turns,
      };
      if (ledger.coldTurnCount) ledgerLocations.set(ledger, { threadId, stateDir, includeCold });
      return ledger;
    } catch (error) {
      if (error.code === 'ENOENT') return this.defaultLedger();
      throw Object.assign(new Error('外部会话记录读取失败，请重试；原始记录已保留。'), { code: 'EXTERNAL_HISTORY_UNAVAILABLE', status: 503, cause: error });
    }
  }

  async recordThreadMetadata(threadId, meta = {}, stateDir = this.getStateDir(), { createIfMissing = false } = {}) {
    const id = String(threadId || '').trim();
    if (!id || !meta || typeof meta !== 'object') return;
    let file = '';
    try { file = this.ledgerPath(id, stateDir); } catch { return; }
    if (!createIfMissing && !fs.existsSync(file)) return;
    await this.updateLedger(id, stateDir, (ledger) => {
      if (!createIfMissing && !fs.existsSync(file)) return false;
      let changed = false;
      if (meta.threadName !== undefined) {
        const nextName = typeof meta.threadName === 'string' && meta.threadName.trim() ? meta.threadName.trim() : null;
        if (ledger.threadName !== nextName) { ledger.threadName = nextName; changed = true; }
      }
      if (meta.cwd !== undefined) {
        const nextCwd = typeof meta.cwd === 'string' && meta.cwd.trim() ? meta.cwd.trim() : null;
        if (nextCwd && ledger.cwd !== nextCwd) { ledger.cwd = nextCwd; changed = true; }
      }
      if (meta.createdAt !== undefined) {
        const nextCreated = Number.isFinite(Number(meta.createdAt)) && Number(meta.createdAt) > 0 ? Math.round(Number(meta.createdAt)) : null;
        if (nextCreated && ledger.createdAt !== nextCreated) { ledger.createdAt = nextCreated; changed = true; }
      }
      if (meta.archived !== undefined) {
        const nextArch = Boolean(meta.archived);
        if (Boolean(ledger.archived) !== nextArch) { ledger.archived = nextArch; changed = true; }
      }
      if (meta.deleted !== undefined) {
        const nextDel = Boolean(meta.deleted);
        if (Boolean(ledger.deleted) !== nextDel) { ledger.deleted = nextDel; changed = true; }
      }
      return changed;
    });
  }

  async writeLedger(threadId, ledger, stateDir = this.getStateDir()) {
    if (ledger && typeof ledger === 'object' && Array.isArray(ledger.externalTurns)) {
      ledger.externalTurns = ledger.externalTurns.map((turn) => {
        if (!turn || typeof turn !== 'object' || !Array.isArray(turn.items)) return turn;
        const compactedItems = dedupeExternalTurnItems(turn.items).map((item) => {
          if (!item || item.type !== 'fileChange' || !Array.isArray(item.changes)) return item;
          let changed = false;
          const nextChanges = item.changes.map((ch) => {
            if (!ch || typeof ch.diff !== 'string' || ch.diff.length <= 65_536) return ch;
            const compacted = compactLegacyAgyWholeFileDiff(ch.diff);
            if (compacted === ch.diff) return ch;
            changed = true;
            return { ...ch, diff: compacted };
          });
          return changed ? { ...item, changes: nextChanges } : item;
        });
        return { ...turn, items: compactedItems };
      });
      // This ledger is the authoritative Web transcript, not model context.
      // Compact summaries and lazy page views must never replace its work
      // items or full tool output with irreversible archive placeholders.
    }
    const dir = this.ledgerDir(stateDir);
    const file = this.ledgerPath(threadId, stateDir);
    this.ledgerDocuments.invalidate(file);
    const prev = this.writeQueues.get(file) || Promise.resolve();
    const task = prev.then(async () => {
      this.ledgerDocuments.invalidate(file);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
        await rename(temp, file);
        this.ledgerDocuments.invalidate(file);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
    });
    const queued = task.catch(() => {});
    this.writeQueues.set(file, queued);
    void queued.then(() => { if (this.writeQueues.get(file) === queued) this.writeQueues.delete(file); });
    return task;
  }

  /**
   * Fork a pure Antigravity thread via official AGY 1.5.23+ ACP `session/fork`.
   * Rejects hybrid/non-AGY threads fail-closed without mutating any source record.
   */
  async forkAgyThread({
    sourceThreadId,
    lastTurnId = null,
    newThreadId = randomUUID(),
    cwd = '',
    name = null,
    preview = '',
    stateDir = this.getStateDir(),
    autonomous = false,
    collectionScope = null,
  } = {}) {
    const srcTid = String(sourceThreadId || '').trim();
    const dstTid = String(newThreadId || '').trim() || randomUUID();
    if (!srcTid || srcTid === dstTid) {
      throw Object.assign(new Error('缺少源会话 ID，无法创建分支。'), { status: 400, code: 'INVALID_THREAD_ID' });
    }
    if (this.activeTurn(srcTid, stateDir)) {
      throw Object.assign(new Error('此会话仍在运行，请等待完成或先停止。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
    }

    const fullLedger = await this.readLedger(srcTid, stateDir, { readonly: true, includeCold: true });
    const hotLedger = await this.readLedger(srcTid, stateDir, { readonly: true, includeCold: false });
    let allTurns = Array.isArray(fullLedger.externalTurns) ? fullLedger.externalTurns : [];
    const hotTurns = Array.isArray(hotLedger.externalTurns) ? hotLedger.externalTurns : [];
    const sourceAgySid = String(fullLedger.agySessionId || '').trim();
    const isPureAgy = Boolean(
      sourceAgySid
      && !fullLedger.dshSessionId
      && !this.#hasAnyCompanionSession(fullLedger)
      && allTurns.length > 0
      && allTurns.every((t) => String(t?.engine || '').toLowerCase() === 'agy'),
    );
    if (!isPureAgy) {
      throw Object.assign(new Error('混合引擎会话暂不支持分支或回退，原始记录未改动。'), {
        status: 409,
        code: 'EXTERNAL_HISTORY_OPERATION_UNSUPPORTED',
      });
    }

    let target = null;
    if (lastTurnId != null) {
      const idx = allTurns.findIndex(t => (t.turnId || t.id) === lastTurnId);
      target = allTurns[idx];
      if (!target?.agyMessageId || target.agySessionId !== sourceAgySid || target.status !== 'completed') {
        throw Object.assign(new Error('该轮缺少当前 Antigravity 会话的有效消息 ID，无法精确分支。可以从会话末尾创建完整分支，原始记录未改动。'), {
          status: 409, code: 'EXTERNAL_HISTORY_OPERATION_UNSUPPORTED',
        });
      }
      allTurns = allTurns.slice(0, idx + 1);
    }

    const { agyBin } = this.resolveBinaries();
    if (!agyBin || !this.#shouldUseAgyAcp({})) {
      throw Object.assign(new Error('当前 Antigravity ACP 运行时不可用，无法创建分支，原始记录未改动。'), {
        status: 409,
        code: 'AGY_ACP_FORK_UNSUPPORTED',
      });
    }

    const effectiveCwd = path.resolve(String(cwd || fullLedger.cwd || process.cwd()));
    const forkRes = await this.agyAcpPool.forkSession({
      poolKey: this.runKey(dstTid, stateDir),
      binary: agyBin,
      cwd: effectiveCwd,
      stateDir,
      hostGemini: this.getGeminiHome(),
      collectionScope,
      baseEnv: this.#buildCleanOAuthEnv(),
      sourceSessionId: sourceAgySid,
      messageId: target?.agyMessageId,
      autonomous,
      sandboxReadOnly: false,
    });
    const forkedAgySid = String(forkRes?.sessionId || '').trim();
    if (!forkedAgySid) {
      throw Object.assign(new Error('Antigravity ACP session/fork 未返回新会话 ID。'), {
        status: 502,
        code: 'AGY_ACP_FORK_FAILED',
      });
    }

    const forkTag = dstTid.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || randomUUID().slice(0, 8);
    const cloneTurn = (turn, idx) => {
      const cloned = structuredClone(turn);
      const origId = String(cloned.turnId || cloned.id || `turn-${idx}`).trim();
      const nextTurnId = `${origId}--fork-${forkTag}`;
      cloned.turnId = nextTurnId;
      if (cloned.rootTurnId === origId) cloned.rootTurnId = nextTurnId;
      if (cloned.agySessionId === sourceAgySid) cloned.agySessionId = forkedAgySid;
      if (cloned.agyUsage?.sessionId === sourceAgySid) cloned.agyUsage.sessionId = forkedAgySid;
      if (cloned.id !== undefined) cloned.id = nextTurnId;
      if (cloned.sessionId) cloned.sessionId = forkedAgySid;
      if (cloned.engineSessionId) cloned.engineSessionId = forkedAgySid;
      if (cloned.nativeSessionId) cloned.nativeSessionId = forkedAgySid;
      return cloned;
    };

    const hotIdSet = new Set(hotTurns.map((t) => String(t?.turnId || t?.id || '')));
    // A cut inside the archive still needs a hot tail for listing and resuming.
    const hotStart = allTurns.findIndex(t => hotIdSet.has(String(t.turnId || t.id)));
    const boundary = hotStart < 0 ? allTurns.length - 1 : hotStart;
    const cloned = allTurns.map(cloneTurn);
    const clonedColdTurns = cloned.slice(0, boundary);
    const clonedHotTurns = cloned.slice(boundary);
    const model = target?.model || fullLedger.lastModel || null;
    const nativeUsage = await this.#readAgyUsage(this.runKey(dstTid, stateDir), forkedAgySid);
    const snapshot = nativeUsage ? agyUsageSnapshot(nativeUsage, model, forkedAgySid)
      : (target ? cloned.at(-1).agyUsage : structuredClone(fullLedger.lastTokenUsage));
    if (snapshot?.sessionId === sourceAgySid) snapshot.sessionId = forkedAgySid;

    const explicitName = typeof name === 'string' && name.trim() ? name.trim() : null;
    const baseName = fullLedger.threadName ? `${fullLedger.threadName} (分支)` : null;
    const resolvedName = explicitName || baseName;
    const nowSec = Math.floor(Date.now() / 1000);
    const derivedPreview = String(target ? '' : preview || '').trim() || (() => {
      for (const turn of allTurns) {
        for (const item of Array.isArray(turn?.items) ? turn.items : []) {
          if (item?.type === 'userMessage') {
            const text = extractUserItemText(item);
            if (text) return text.slice(0, 200);
          }
        }
      }
      return '';
    })();

    const forkedLedger = {
      ...this.defaultLedger(),
      threadName: resolvedName,
      cwd: effectiveCwd,
      createdAt: nowSec,
      archived: false,
      deleted: false,
      externalCollaborationMode: !target && fullLedger.externalCollaborationMode ? structuredClone(fullLedger.externalCollaborationMode) : null,
      lastModel: model,
      lastEffort: target ? target.effort || null : fullLedger.lastEffort || null,
      queuedPrompts: [],
      queueDeliveries: [],
      withdrawnQueueIds: [],
      agySessionId: forkedAgySid,
      dshSessionId: null,
      dotsSessionId: null,
      museSessionId: null,
      geminiSessionId: null,
      dshPlanModeActive: false,
      lastSyncedTurnIndex: 0,
      lastAgySyncedTurnCount: allTurns.length,
      handoffPositions: { agy: { count: allTurns.length, externalId: cloned.at(-1).turnId, sessionId: forkedAgySid } },
      lastDshSyncedTurnCount: 0,
      lastDotsSyncedTurnCount: 0,
      lastMuseSyncedTurnCount: 0,
      lastGeminiSyncedTurnCount: 0,
      compactedSummary: target ? null : fullLedger.compactedSummary || null,
      compactedAtTurnCount: target ? 0 : fullLedger.compactedAtTurnCount || 0,
      agySeededWithCompactSummary: !target && Boolean(fullLedger.agySeededWithCompactSummary),
      dshSeededWithCompactSummary: false,
      dotsSeededWithCompactSummary: false,
      museSeededWithCompactSummary: false,
      geminiSeededWithCompactSummary: false,
      pendingCodexCompactSummary: null,
      estimatedInputTokens: snapshot?.last?.inputTokens ?? (target ? 0 : fullLedger.estimatedInputTokens || 0),
      cumulativeTotalTokens: snapshot?.total?.totalTokens ?? (target ? 0 : fullLedger.cumulativeTotalTokens || 0),
      lastTokenUsage: snapshot || null,
      ...(clonedColdTurns.length > 0 ? { coldTurnCount: clonedColdTurns.length } : {}),
      externalTurns: clonedHotTurns,
    };

    try {
      if (clonedColdTurns.length > 0) {
        this.getColdArchive(stateDir).saveTurns(dstTid, clonedColdTurns);
      }
      await this.writeLedger(dstTid, forkedLedger, stateDir);
    } catch (error) {
      try { this.getColdArchive(stateDir).deleteThread(dstTid); } catch { /* ignore */ }
      await this.agyAcpPool.closeThreadSession(this.runKey(dstTid, stateDir)).catch(() => {});
      throw error;
    }

    return {
      threadId: dstTid,
      agySessionId: forkedAgySid,
      cwd: effectiveCwd,
      model: forkedLedger.lastModel,
      effort: forkedLedger.lastEffort,
      name: resolvedName,
      preview: derivedPreview,
      createdAt: nowSec,
      turnCount: allTurns.length,
    };
  }

  // Storage reporting and permanent deletion resolve the same engine artifacts.
  async engineSessionPaths(engine, sid, collectionScope = null) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(sid)) throw new Error('Invalid engine session reference');
    const local = collectionScope?.client?.collectionPaths;
    const roots = {
      agy: [this.getGeminiHome(), local?.geminiHome],
      dsh: [this.getDshHome(), local?.dshHome],
    };
    const files = [];
    for (const root of new Set(roots[engine].filter(Boolean).map(dir => path.resolve(dir)))) {
      if (engine === 'agy') {
        const cli = path.join(root, 'antigravity-cli');
        files.push(
          path.join(cli, 'brain', sid),
          path.join(cli, 'conversations_precompact', sid),
          path.join(cli, 'annotations', `${sid}.pbtxt`),
          path.join(cli, 'implicit', `${sid}.pb`),
        );
        for (const folder of ['conversations', 'conversations_precompact']) {
          for (const suffix of ['.db', '.db-wal', '.db-shm']) files.push(path.join(cli, folder, sid + suffix));
        }
      } else if (engine === 'dsh') {
        const sessions = path.join(root, 'sessions');
        if (!await inspectOwnedLocalTree(sessions)) continue;
        for (const entry of await readdir(sessions, { withFileTypes: true })) {
          if (entry.isDirectory()) files.push(path.join(sessions, entry.name, sid));
        }
      }
    }
    return files;
  }

  #purgeAgySummaryRows(sid, collectionScope = null) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(sid)) return;
    const mounts = loadForbiddenMounts();
    if (mounts.unavailable) return;
    const local = collectionScope?.client?.collectionPaths;
    const roots = new Set([this.getGeminiHome(), local?.geminiHome].filter(Boolean).map((dir) => path.resolve(dir)));
    for (const root of roots) {
      const dbFile = path.join(root, 'antigravity-cli', 'conversation_summaries.db');
      if (!isSafeLocalPath(dbFile, mounts)) continue;
      let st;
      try { st = fs.lstatSync(dbFile); } catch { continue; }
      if (!st.isFile() || st.nlink !== 1) continue;
      let safeSidecars = true;
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try {
          const sc = fs.lstatSync(dbFile + suffix);
          if (!sc.isFile() || sc.nlink !== 1) { safeSidecars = false; break; }
        } catch (err) {
          if (err?.code !== 'ENOENT') { safeSidecars = false; break; }
        }
      }
      if (!safeSidecars) continue;
      let db = null;
      try {
        db = new DatabaseSync(dbFile, { timeout: 2500 });
        const hasCol = (table, col) => {
          try { return db.prepare(`PRAGMA table_info(${table})`).all().some((f) => f.name === col); }
          catch { return false; }
        };
        const hasSummaries = hasCol('conversation_summaries', 'conversation_id');
        const hasFts = hasCol('conversations_fts', 'conversation_id');
        const hasParents = hasCol('conversation_parents', 'conversation_id') && hasCol('conversation_parents', 'parent_id');
        if (!hasSummaries && !hasFts && !hasParents) continue;
        db.exec('BEGIN IMMEDIATE');
        try {
          if (hasSummaries) db.prepare('DELETE FROM conversation_summaries WHERE conversation_id=?').run(sid);
          if (hasFts) db.prepare('DELETE FROM conversations_fts WHERE conversation_id=?').run(sid);
          if (hasParents) db.prepare('DELETE FROM conversation_parents WHERE conversation_id=? OR parent_id=?').run(sid, sid);
          db.exec('COMMIT');
        } catch (innerErr) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw innerErr;
        }
      } catch {
        // Best-effort cleanup of AGY's own summary index when concurrent/locked.
      } finally {
        try { db?.close(); } catch { /* ignore */ }
      }
    }
  }

  async #pruneAgyCompactState(stateDir, removedPaths = []) {
    if (!stateDir || !removedPaths.length) return;
    const compactFile = path.join(path.resolve(String(stateDir)), 'lifecycle-agy-compact-state.json');
    const targets = new Set(removedPaths.filter((p) => p.endsWith('.db')).map((p) => path.resolve(p)));
    if (!targets.size) return;
    try {
      const raw = await readFile(compactFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      let changed = false;
      for (const key of Object.keys(parsed)) {
        if (targets.has(path.resolve(key))) {
          delete parsed[key];
          changed = true;
        }
      }
      if (changed) await writePrivateFileAtomic(compactFile, JSON.stringify(parsed, null, 2));
    } catch {
      // Optional maintenance state file; ignore if absent or concurrently updated.
    }
  }

  async deleteLedger(threadId, stateDir = this.getStateDir(), collectionScope = null, collectionPurge = null) {
    const runKey = this.runKey(threadId, stateDir);
    await Promise.all([
      this.agyAcpPool.closeThreadSession(runKey).catch(() => {}),
    ]);
    const file = this.ledgerPath(threadId, stateDir);
    const pendingWrite = this.writeQueues.get(file);
    if (pendingWrite) await pendingWrite.catch(() => {});
    let deletedDoc = null;
    try { deletedDoc = await this.ledgerDocuments.load(file, await statFile(file)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    this.ledgerDocuments.invalidate(file);

    const coldArchive = this.getColdArchive(stateDir);
    const cold = await coldArchive.inspectThread(threadId);
    const receiptFile = path.join(stateDir, 'cleanup-receipts', path.basename(file));
    if (!deletedDoc && !cold.turnIds.length && !Object.values(cold.sessionRefs).some(set => set.size)) {
      try {
        const cached = JSON.parse(await readFile(receiptFile, 'utf8'));
        if (collectionPurge && Array.isArray(cached?.purgedSessionIds) && cached.purgedSessionIds.length) {
          collectionPurge.purgedSessionIds ??= new Set();
          for (const sid of cached.purgedSessionIds) collectionPurge.purgedSessionIds.add(sid);
        }
        return cached;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return { deleted: false, sessionIds: [], purgedSessionIds: [], attachmentPaths: [], cwd: null };
      }
    }
    deletedDoc ??= {};
    const commitDeletion = async (receipt) => {
      await mkdir(path.dirname(receiptFile), { recursive: true, mode: 0o700 });
      await writePrivateFileAtomic(receiptFile, JSON.stringify(receipt));
      coldArchive.deleteThread(threadId, cold);
      await rm(file, { force: true });
      this.ledgerDocuments.invalidate(file);
      return receipt;
    };

    const agySids = new Set();
    const dshSids = new Set();
    const turnIds = new Set(cold.turnIds);
    const attachmentPaths = new Set(cold.attachmentPaths);
    const addSafeSid = (set, raw) => {
      const s = typeof raw === 'string' ? raw.trim() : '';
      if (s && SAFE_THREAD_ID_RE.test(s)) set.add(s);
    };
    addSafeSid(agySids, deletedDoc.agySessionId);
    addSafeSid(dshSids, deletedDoc.dshSessionId);
    for (const s of cold.sessionRefs.agy || []) addSafeSid(agySids, s);
    for (const s of cold.sessionRefs.dsh || []) addSafeSid(dshSids, s);

    for (const turn of Array.isArray(deletedDoc.externalTurns) ? deletedDoc.externalTurns : []) {
      if (!turn || typeof turn !== 'object') continue;
      const tid = String(turn.turnId || turn.id || '').trim();
      if (tid) turnIds.add(tid);
      const bucket = turn.engine === 'agy' ? agySids : (turn.engine === 'dsh' ? dshSids : null);
      if (bucket) {
        for (const k of ['sessionId', 'engineSessionId', 'nativeSessionId']) addSafeSid(bucket, turn[k]);
      }
      for (const item of Array.isArray(turn.items) ? turn.items : []) {
        if (!item || item.type !== 'userMessage') continue;
        const texts = [];
        if (typeof item.text === 'string') texts.push(item.text);
        if (Array.isArray(item.content)) {
          for (const block of item.content) {
            if (typeof block?.text === 'string') texts.push(block.text);
            if (block?.type === 'localImage' && typeof block.path === 'string' && path.isAbsolute(block.path)) {
              attachmentPaths.add(path.resolve(block.path));
            }
          }
        }
        for (const line of texts.join('\n').split(/\r?\n/)) {
          const m = line.match(/^\s*-\s+(\/[^\r\n]+\/\.cweb-uploads\/upload-[^\r\n]+)$/);
          if (m) attachmentPaths.add(path.resolve(m[1].trim()));
        }
      }
    }

    if (turnIds.size > 0) {
      const extImgDir = path.join(path.resolve(String(stateDir)), 'external-images');
      const prefixes = [...turnIds];
      for (const name of await readdir(extImgDir).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
        if (prefixes.some((p) => name === p || name.startsWith(`${p}-`) || name.startsWith(`${p}:`))) {
          const image = path.join(extImgDir, name);
          if (collectionPurge) {
            if (!collectionPurge.ownedAssets.has(image) || !turnIds.has(collectionPurge.inlineImages.get(image))) continue;
            // Only remove the inventoried file, never a replacement directory.
            await inspectOwnedLocalTree(image);
            await rm(image, { force: true });
          } else await removeOwnedLocalTree(image);
        }
      }
    }

    const allSids = [...new Set([...agySids, ...dshSids])];
    if (!agySids.size && !dshSids.size) {
      return commitDeletion({
        deleted: true,
        sessionIds: allSids,
        attachmentPaths: [...attachmentPaths],
        cwd: typeof deletedDoc.cwd === 'string' && deletedDoc.cwd ? deletedDoc.cwd : null,
      });
    }

    const sharedAgy = new Set(), sharedDsh = new Set();
    const remainingColdRefs = coldArchive.collectAllRefs({ exceptThreadId: threadId });
    for (const s of remainingColdRefs.agy) sharedAgy.add(s);
    for (const s of remainingColdRefs.dsh) sharedDsh.add(s);
    const dir = this.ledgerDir(stateDir);
    for (const name of await readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
      if (!name.endsWith('.json')) continue;
      const peerPath = path.join(dir, name);
      if (peerPath === file) continue;
      try {
        const peer = await this.ledgerDocuments.load(peerPath, await statFile(peerPath));
        if (typeof peer?.agySessionId === 'string' && peer.agySessionId.trim()) sharedAgy.add(peer.agySessionId.trim());
        if (typeof peer?.dshSessionId === 'string' && peer.dshSessionId.trim()) sharedDsh.add(peer.dshSessionId.trim());
        for (const pt of Array.isArray(peer?.externalTurns) ? peer.externalTurns : []) {
          const sb = pt?.engine === 'agy' ? sharedAgy : (pt?.engine === 'dsh' ? sharedDsh : null);
          if (sb) {
            for (const k of ['sessionId', 'engineSessionId', 'nativeSessionId']) {
              if (typeof pt[k] === 'string' && pt[k].trim()) sb.add(pt[k].trim());
            }
          }
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const purgedSessionIds = [];
    const removedAgyPaths = [];
    for (const [engine, ids, shared] of [['agy', agySids, sharedAgy], ['dsh', dshSids, sharedDsh]]) {
      for (const sid of ids) {
        if (shared.has(sid)) continue;
        purgedSessionIds.push(sid);
        if (engine === 'agy') await this.agyAcpPool.closeSessionByAgyId(sid);
        const paths = await this.engineSessionPaths(engine, sid, collectionScope);
        for (const item of paths) {
          await removeOwnedLocalTree(item);
          if (engine === 'agy') removedAgyPaths.push(item);
        }
        if (engine === 'agy') this.#purgeAgySummaryRows(sid, collectionScope);
      }
    }
    if (removedAgyPaths.length) await this.#pruneAgyCompactState(stateDir, removedAgyPaths);
    if (collectionPurge && purgedSessionIds.length) {
      collectionPurge.purgedSessionIds ??= new Set();
      for (const sid of purgedSessionIds) collectionPurge.purgedSessionIds.add(sid);
    }
    return commitDeletion({
      deleted: true,
      sessionIds: allSids,
      purgedSessionIds,
      attachmentPaths: [...attachmentPaths],
      cwd: typeof deletedDoc.cwd === 'string' && deletedDoc.cwd ? deletedDoc.cwd : null,
    });
  }

  async finishLedgerDeletion(threadId, stateDir = this.getStateDir()) {
    const runKey = this.runKey(threadId, stateDir);
    for (const [key, item] of this.queueDeliveryReceipts) {
      if (item.key === runKey) this.queueDeliveryReceipts.delete(key);
    }
    const ledger = this.ledgerPath(threadId, stateDir);
    const cache = ledgerReceiptFile(ledger, path.join(stateDir, 'lifecycle-references'));
    await inspectOwnedLocalTree(cache);
    await rm(cache, { force: true });
    await rm(path.join(stateDir, 'cleanup-receipts', path.basename(ledger)), { force: true });
  }

  publicQueueSnapshot(queue) {
    if (!Array.isArray(queue)) return [];
    return queue.map(entry => ({
      id: String(entry?.id || ''),
      clientUserMessageId: String(entry?.clientUserMessageId || entry?.id || ''),
      text: String(entry?.text || ''),
      attachmentsCount: Math.max(0, Number(entry?.attachmentsCount) || 0),
      model: String(entry?.model || ''),
      effort: String(entry?.effort || ''),
      queuedAt: Number(entry?.queuedAt) || Date.now(),
      ...(entry?.deliveryAttempt ? { deliveryStatus: 'unknown' } : {}),
    })).filter(entry => entry.id);
  }

  mergeQueueDeliveries(threadId, stateDir, stored = []) {
    const key = this.runKey(threadId, stateDir);
    const receipts = new Map((Array.isArray(stored) ? stored : []).filter(item => item?.id).map(item => [item.id, item]));
    for (const item of this.queueDeliveryReceipts.values()) if (item.key === key) receipts.set(item.receipt.id, item.receipt);
    return [...receipts.values()].slice(-1024);
  }

  noteQueueDelivery(threadId, entry, stateDir, { turnId = '', steered = false } = {}, ledger = null, { persistOnly = false } = {}) {
    const receipt = { id: String(entry.id), clientUserMessageId: String(entry.clientUserMessageId || entry.id),
      turnId: String(turnId || ''), steered: Boolean(steered), deliveredAt: Date.now(),
      fingerprint: queueInputFingerprint(entry) };
    const key = this.runKey(threadId, stateDir), receiptKey = JSON.stringify([key, receipt.id]);
    if (!persistOnly) {
      this.queueDeliveryReceipts.delete(receiptKey);
      this.queueDeliveryReceipts.set(receiptKey, { key, receipt });
      while (this.queueDeliveryReceipts.size > 1024) this.queueDeliveryReceipts.delete(this.queueDeliveryReceipts.keys().next().value);
    }
    if (ledger) ledger.queueDeliveries = [...(ledger.queueDeliveries || []).filter(item => item.id !== receipt.id), receipt].slice(-1024);
    return receipt;
  }

  async getQueueDelivery(threadId, itemId, stateDir = this.getStateDir()) {
    if (!itemId) return null;
    const ledger = await this.readLedger(threadId, stateDir, { readonly: true });
    return (ledger.queueDeliveries || []).find(item => item.id === itemId || item.clientUserMessageId === itemId) || null;
  }

  async withQueueLock(threadId, stateDir = this.getStateDir(), fn) {
    const key = this.runKey(threadId, stateDir);
    const held = queueLockScope.getStore();
    if (held instanceof Set && held.has(key)) {
      return fn();
    }
    const prev = this.queueLocks.get(key) || Promise.resolve();
    const task = prev.then(() => {
      const nextHeld = new Set(held instanceof Set ? held : []);
      nextHeld.add(key);
      return queueLockScope.run(nextHeld, () => fn());
    });
    const settled = task.catch(() => {});
    this.queueLocks.set(key, settled);
    void settled.then(() => {
      if (this.queueLocks.get(key) === settled) this.queueLocks.delete(key);
    });
    return task;
  }

  async updateLedger(threadId, stateDir = this.getStateDir(), mutator) {
    const id = String(threadId || '').trim();
    if (!id) return this.defaultLedger();
    return this.withQueueLock(id, stateDir, async () => {
      const ledger = await this.readLedger(id, stateDir);
      const shouldWrite = await mutator(ledger);
      if (shouldWrite !== false) {
        await this.writeLedger(id, ledger, stateDir);
      }
      return ledger;
    });
  }

  async getQueuedPrompts(threadId, stateDir = this.getStateDir()) {
    const id = String(threadId || '').trim();
    if (!id) return [];
    return this.withQueueLock(id, stateDir, async () => {
      const file = this.ledgerPath(id, stateDir);
      if (!fs.existsSync(file)) return [];
      const ledger = await this.readLedger(id, stateDir, { readonly: true });
      return this.publicQueueSnapshot(ledger.queuedPrompts);
    });
  }

  async recoverUnconfirmedQueueDraft(threadId, clientId, stateDir = this.getStateDir()) {
    // Serializing the negative acknowledgment with admission prevents a late
    // original POST from dispatching after the client restores its draft.
    const matches = item => item.id === clientId || item.clientUserMessageId === clientId;
    let delivery;
    let recovered = false;
    const ledger = await this.updateLedger(threadId, stateDir, current => {
      delivery = current.queueDeliveries.find(matches);
      if (delivery || current.queuedPrompts.some(matches)) return false;
      recovered = true;
      if (current.withdrawnQueueIds?.includes(clientId)) return false;
      current.withdrawnQueueIds = [...(current.withdrawnQueueIds || []), clientId].slice(-1024);
    });
    return { threadId, clientUserMessageId: clientId, recovered, queue: this.publicQueueSnapshot(ledger.queuedPrompts), delivery: delivery || null };
  }

  async enqueuePrompt(threadId, item, stateDir = this.getStateDir()) {
    const id = String(threadId || '').trim();
    if (!id) throw Object.assign(new Error('Missing threadId.'), { status: 400, code: 'INVALID_QUEUE_PARAMS' });
    return this.withQueueLock(id, stateDir, async () => {
      const ledger = await this.readLedger(id, stateDir);
      const entryId = String(item?.id || item?.clientUserMessageId || `queue-${Date.now()}-${randomUUID().slice(0, 8)}`).trim();
      const clientId = String(item?.clientUserMessageId || entryId).trim();
      if (ledger.withdrawnQueueIds?.some(value => value === clientId || value === entryId)) {
        throw Object.assign(new Error('Queue submission was returned to its draft'), { status: 409, code: 'QUEUE_SUBMISSION_WITHDRAWN' });
      }
      const fingerprint = queueInputFingerprint(item);
      const delivery = (ledger.queueDeliveries || []).find(entry => entry.id === entryId || entry.clientUserMessageId === clientId);
      if (delivery) {
        if (delivery.fingerprint && delivery.fingerprint !== fingerprint) throw Object.assign(new Error('The message ID was already used for different input'), { status: 409, code: 'SUBMISSION_ID_CONFLICT' });
        return { entry: { ...item, id: delivery.id, clientUserMessageId: delivery.clientUserMessageId }, queue: this.publicQueueSnapshot(ledger.queuedPrompts), delivery };
      }
      const existing = ledger.queuedPrompts.find(q => q.id === entryId || q.clientUserMessageId === clientId);
      if (existing) {
        if (queueInputFingerprint(existing) !== fingerprint) throw Object.assign(new Error('The message ID was already used for different input'), { status: 409, code: 'SUBMISSION_ID_CONFLICT' });
        return { entry: existing, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
      }
      if (ledger.queuedPrompts.length >= 32) {
        throw Object.assign(new Error('排队消息数量已达上限（32 条）。'), { status: 409, code: 'EXTERNAL_QUEUE_FULL' });
      }
      const rawCollab = item?.collaborationMode;
      const rawCollabMode = typeof rawCollab?.mode === 'string' ? rawCollab.mode.trim().toLowerCase() : '';
      const collabMode = (rawCollabMode === 'plan' || rawCollabMode === 'default')
        ? {
            mode: rawCollabMode,
            settings: {
              ...(typeof rawCollab?.settings?.model === 'string' && rawCollab.settings.model.trim()
                ? { model: rawCollab.settings.model.trim() }
                : (item?.model ? { model: String(item.model) } : {})),
              reasoning_effort: rawCollab?.settings?.reasoning_effort ?? rawCollab?.settings?.reasoningEffort ?? null,
              developer_instructions: rawCollab?.settings?.developer_instructions ?? null,
            },
          }
        : undefined;
      const normalized = {
        id: entryId,
        clientUserMessageId: clientId,
        text: String(item?.text || ''),
        input: Array.isArray(item?.input) ? item.input : [],
        attachmentsCount: Math.max(0, Number(item?.attachmentsCount) || 0),
        model: String(item?.model || ''),
        effort: String(item?.effort || ''),
        summary: item?.summary === 'auto' ? 'auto' : undefined,
        ...(item?.model && !isExternalModel(item.model) && typeof item.serviceTierForTurn === 'string' && item.serviceTierForTurn
          ? { serviceTierForTurn: item.serviceTierForTurn } : {}),
        ...(collabMode ? { collaborationMode: collabMode } : {}),
        queuedAt: Number(item?.queuedAt) || Date.now(),
      };
      ledger.queuedPrompts.push(normalized);
      await this.writeLedger(id, ledger, stateDir);
      return { entry: normalized, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
    });
  }

  async removeQueuedPrompt(threadId, itemId = '', stateDir = this.getStateDir()) {
    const id = String(threadId || '').trim();
    if (!id) return { removed: [], queue: [] };
    const key = this.runKey(id, stateDir);
    return this.withQueueLock(id, stateDir, async () => {
      const targetId = String(itemId || '').trim();
      const claim = this.activeQueueClaims.get(key);
      if (claim && (!targetId || claim.itemId === targetId)) {
        claim.cancelled = true;
        this.activeQueueClaims.delete(key);
      }
      const file = this.ledgerPath(id, stateDir);
      if (!fs.existsSync(file)) return { removed: [], queue: [] };
      const ledger = await this.readLedger(id, stateDir);
      let removed = [];
      if (targetId) {
        removed = ledger.queuedPrompts.filter(q => q.id === targetId);
        ledger.queuedPrompts = ledger.queuedPrompts.filter(q => q.id !== targetId);
      } else {
        removed = [...ledger.queuedPrompts];
        ledger.queuedPrompts = [];
      }
      if (removed.length) await this.writeLedger(id, ledger, stateDir);
      return { removed, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
    });
  }

  async claimQueuedPrompt(threadId, stateDir = this.getStateDir(), itemId = '', { method = 'turn/start', turnId = '' } = {}) {
    const id = String(threadId || '').trim();
    if (!id || this.shuttingDown) return { next: null, queue: [] };
    const key = this.runKey(id, stateDir);
    return this.withQueueLock(id, stateDir, async () => {
      if (this.shuttingDown) return { next: null, queue: [] };
      const file = this.ledgerPath(id, stateDir);
      if (!fs.existsSync(file)) return { next: null, queue: [] };
      const ledger = await this.readLedger(id, stateDir);
      if (!ledger.queuedPrompts.length) return { next: null, queue: [] };
      const targetId = String(itemId || '').trim();
      const entry = targetId
        ? ledger.queuedPrompts.find(q => q.id === targetId)
        : ledger.queuedPrompts[0];
      if (!entry) return { next: null, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
      if (entry.deliveryAttempt) throw Object.assign(new Error('上次投递结果待确认；请核对历史后再处理该排队消息。'), { status: 503, code: 'QUEUE_DELIVERY_UNCONFIRMED' });
      entry.dispatchingAt = Date.now();
      entry.deliveryAttempt = { method, turnId, startedAt: entry.dispatchingAt };
      await this.writeLedger(id, ledger, stateDir);
      const cleanEntry = structuredClone(entry);
      delete cleanEntry.dispatchingAt;
      delete cleanEntry.deliveryAttempt;
      this.activeQueueClaims.set(key, {
        threadId: id,
        stateDir,
        itemId: entry.id,
        clientUserMessageId: entry.clientUserMessageId,
        entry: cleanEntry,
        cancelled: false,
      });
      return { next: cleanEntry, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
    });
  }

  async releaseQueuedPromptClaim(threadId, itemId = '', stateDir = this.getStateDir(), { uncertain = false } = {}) {
    const id = String(threadId || '').trim();
    if (!id) return { queue: [] };
    const key = this.runKey(id, stateDir);
    return this.withQueueLock(id, stateDir, async () => {
      const targetId = String(itemId || '').trim();
      const claim = this.activeQueueClaims.get(key);
      if (claim && (!targetId || claim.itemId === targetId)) {
        this.activeQueueClaims.delete(key);
      }
      const file = this.ledgerPath(id, stateDir);
      if (!fs.existsSync(file)) return { queue: [] };
      const ledger = await this.readLedger(id, stateDir);
      let modified = false;
      for (const item of ledger.queuedPrompts) {
        if (!uncertain && (!targetId || item.id === targetId) && (Object.hasOwn(item, 'dispatchingAt') || item.deliveryAttempt)) {
          delete item.dispatchingAt;
          delete item.deliveryAttempt;
          modified = true;
        }
      }
      if (modified) await this.writeLedger(id, ledger, stateDir);
      return { queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
    });
  }

  async commitQueuedPrompt(threadId, itemId, stateDir = this.getStateDir()) {
    const id = String(threadId || '').trim();
    const targetId = String(itemId || '').trim();
    if (!id || !targetId) return { committed: null, queue: [] };
    const key = this.runKey(id, stateDir);
    return this.withQueueLock(id, stateDir, async () => {
      const claim = this.activeQueueClaims.get(key);
      if (this.activeQueueClaims.get(key)?.itemId === targetId) {
        this.activeQueueClaims.delete(key);
      }
      const file = this.ledgerPath(id, stateDir);
      if (!fs.existsSync(file)) return { committed: null, queue: [] };
      const ledger = await this.readLedger(id, stateDir);
      const idx = ledger.queuedPrompts.findIndex(q => q.id === targetId);
      const delivery = (ledger.queueDeliveries || []).find(item => item.id === targetId);
      if (idx < 0 && !delivery) return { committed: null, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
      const removed = idx >= 0 ? ledger.queuedPrompts.splice(idx, 1)[0] : claim?.itemId === targetId ? { ...claim.entry } : null;
      if (removed) { delete removed.dispatchingAt; delete removed.deliveryAttempt; }
      await this.writeLedger(id, ledger, stateDir);
      return { committed: removed, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
    });
  }

  async shiftQueuedPrompt(threadId, stateDir = this.getStateDir()) {
    const id = String(threadId || '').trim();
    if (!id) return { next: null, queue: [] };
    const key = this.runKey(id, stateDir);
    return this.withQueueLock(id, stateDir, async () => {
      const file = this.ledgerPath(id, stateDir);
      if (!fs.existsSync(file)) return { next: null, queue: [] };
      const ledger = await this.readLedger(id, stateDir);
      if (!ledger.queuedPrompts.length) return { next: null, queue: [] };
      const next = ledger.queuedPrompts.shift() || null;
      if (next) {
        delete next.dispatchingAt;
        if (this.activeQueueClaims.get(key)?.itemId === next.id) this.activeQueueClaims.delete(key);
      }
      await this.writeLedger(id, ledger, stateDir);
      return { next, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
    });
  }

  #commitQueueClaimInLedger(key, runRecord, initialTurn, ledger) {
    const claim = runRecord?.pendingQueueClaim;
    if (!claim?.itemId) return null;
    if (claim.cancelled) {
      throw Object.assign(new Error('排队消息已取消。'), { status: 409, code: 'QUEUE_ITEM_CANCELLED' });
    }
    const idx = ledger.queuedPrompts.findIndex(q => q.id === claim.itemId);
    const rawRemoved = idx >= 0 ? ledger.queuedPrompts.splice(idx, 1)[0] : claim.entry;
    const cleanEntry = { ...rawRemoved };
    delete cleanEntry.dispatchingAt;
    delete cleanEntry.deliveryAttempt;
    runRecord.fromQueueEntry = cleanEntry;
    runRecord.pendingQueueClaim = null;
    if (this.activeQueueClaims.get(key)?.itemId === claim.itemId) {
      this.activeQueueClaims.delete(key);
    }
    initialTurn.fromQueueId = cleanEntry.id;
    this.noteQueueDelivery(runRecord.threadId, cleanEntry, runRecord.stateDir, { turnId: initialTurn.id }, ledger, { persistOnly: true });
    return this.publicQueueSnapshot(ledger.queuedPrompts);
  }

  async recoverStartupQueues(stateDir = this.getStateDir()) {
    const dir = this.ledgerDir(stateDir);
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { autoDispatchThreadIds: [], pausedThreadIds: [] };
      throw error;
    }
    const autoDispatchThreadIds = [];
    const pausedThreadIds = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.tmp')) continue;
      const threadId = entry.name.slice(0, -5);
      if (!threadId) continue;
      const file = path.join(dir, entry.name);
      await this.withQueueLock(threadId, stateDir, async () => {
        let raw = null;
        try {
          raw = JSON.parse(await readFile(file, 'utf8'));
        } catch {
          return;
        }
        const rawQueue = Array.isArray(raw?.queuedPrompts)
          ? raw.queuedPrompts.filter(item => item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' && item.id)
          : [];
        const rawHadInProgress = Array.isArray(raw?.externalTurns) && raw.externalTurns.some(t => t?.status === 'inProgress');
        if (!rawQueue.length) {
          if (raw?.autoResumeOnBoot || rawHadInProgress) {
            const cleaned = await this.readLedger(threadId, stateDir);
            delete cleaned.autoResumeOnBoot;
            await this.writeLedger(threadId, cleaned, stateDir);
          }
          return;
        }
        const wasDispatching = rawQueue.some(q => Number(q?.dispatchingAt) > 0);
        const hadUnconfirmedDelivery = rawQueue.some(q => q?.deliveryAttempt || Number(q?.dispatchingAt) > 0);
        const wasGracefulAutoResume = Boolean(raw?.autoResumeOnBoot);
        const lastRawTurn = Array.isArray(raw?.externalTurns) && raw.externalTurns.length ? raw.externalTurns.at(-1) : null;
        const lastTurnClean = !lastRawTurn || lastRawTurn.status === 'completed';
        const shouldAutoDispatch = !hadUnconfirmedDelivery && Boolean(wasDispatching || wasGracefulAutoResume || lastTurnClean);

        const ledger = await this.readLedger(threadId, stateDir);
        delete ledger.autoResumeOnBoot;
        for (const q of ledger.queuedPrompts) {
          if (!q.deliveryAttempt && Object.hasOwn(q, 'dispatchingAt')) delete q.dispatchingAt;
        }
        await this.writeLedger(threadId, ledger, stateDir);
        if (shouldAutoDispatch) autoDispatchThreadIds.push(threadId);
        else pausedThreadIds.push(threadId);
      });
    }
    return { autoDispatchThreadIds, pausedThreadIds };
  }

  async prepareShutdown() {
    this.shuttingDown = true;
    const active = [...this.activeRuns.values()];
    for (const rec of active) {
      rec.shuttingDown = true;
      rec.interrupted = true;
      rec.cancelActiveAcpPrompt?.();
      rec.sharedMcpLease?.close();
      terminateChildProcessTree(rec.child);
    }
    const settlements = active.map(rec => rec.settlementPromise).filter(Boolean);
    if (settlements.length) {
      await Promise.race([
        Promise.allSettled(settlements),
        new Promise(resolve => { const t = setTimeout(resolve, 2500); t.unref?.(); }),
      ]);
    }
    await Promise.all([
      this.agyAcpPool.closeAll().catch(() => {}),
    ]);
    for (const [, claim] of [...this.activeQueueClaims.entries()]) {
      this.activeQueueClaims.delete(this.runKey(claim.threadId, claim.stateDir));
      await this.updateLedger(claim.threadId, claim.stateDir, (ledger) => {
        for (const q of ledger.queuedPrompts) {
          if (!q.deliveryAttempt && Object.hasOwn(q, 'dispatchingAt')) delete q.dispatchingAt;
        }
        if (ledger.queuedPrompts.length) ledger.autoResumeOnBoot = true;
      }).catch(() => {});
    }
    const now = Date.now();
    for (const [key, item] of [...this.recentSignalInterruptedQueueRuns.entries()]) {
      this.recentSignalInterruptedQueueRuns.delete(key);
      if (now - item.at > 4000 || !item.fromQueueEntry?.id) continue;
      await this.updateLedger(item.threadId, item.stateDir, (ledger) => {
        if (!ledger.queuedPrompts.some(q => q.id === item.fromQueueEntry.id)) {
          const clean = { ...item.fromQueueEntry };
          delete clean.dispatchingAt;
          ledger.queuedPrompts.unshift(clean);
        }
        ledger.autoResumeOnBoot = true;
        if (!item.hadAssistantWork && item.turnId) {
          ledger.externalTurns = ledger.externalTurns.filter(t => (t.turnId || t.id) !== item.turnId);
        } else if (item.hadAssistantWork && item.turnId) {
          const existingTurn = ledger.externalTurns.find(t => (t.turnId || t.id) === item.turnId);
          if (existingTurn) {
            existingTurn.error = { message: '服务重启，已自动放回待发队列并将继续执行。' };
          }
        }
      }).catch(() => {});
    }
    await Promise.allSettled([...this.queueLocks.values()]);
    await Promise.allSettled([...this.writeQueues.values()]);
    this.closeColdArchives();
  }

  async setExternalThreadModel(threadId, model, effort = null, stateDir = this.getStateDir(), { preservePlanMode = false } = {}) {
    const id = String(threadId || '').trim();
    if (!id) return;
    const normalizedModel = model ? String(model).trim() : '';
    effort = this.resolveCustomReasoningEffort(normalizedModel, effort);
    await this.updateLedger(id, stateDir, (ledger) => {
      const file = this.ledgerPath(id, stateDir);
      if (!normalizedModel && !fs.existsSync(file)) return false;
      ledger.lastModel = normalizedModel || null;
      ledger.lastEffort = normalizedModel && effort ? String(effort) : null;
      if (normalizedModel && !isCompanionModel(normalizedModel) && (preservePlanMode || ledger.externalCollaborationMode?.mode === 'plan')) {
        const prevSettings = ledger.externalCollaborationMode?.settings || {};
        ledger.externalCollaborationMode = {
          mode: 'plan',
          settings: {
            ...prevSettings,
            model: normalizedModel,
            reasoning_effort: effort ? String(effort) : null,
            developer_instructions: prevSettings.developer_instructions ?? null,
          },
        };
      } else {
        ledger.externalCollaborationMode = null;
        ledger.agyPlanAwaitingApproval = false;
      }
    });
  }

  async setExternalCollaborationMode(threadId, choice, stateDir = this.getStateDir()) {
    const id = String(threadId || '').trim();
    if (!id || !choice) return;
    if (parseExternalModel(choice.settings?.model)?.engine === 'dsh') choice = { ...choice, settings: { ...choice.settings,
      reasoning_effort: this.resolveCustomReasoningEffort(choice.settings.model, choice.settings.reasoning_effort) || null } };
    await this.updateLedger(id, stateDir, (ledger) => {
      const normalizedMode = String(choice.mode || '').trim().toLowerCase();
      ledger.externalCollaborationMode = normalizedMode === 'plan' ? { ...choice, mode: 'plan' } : null;
      if (normalizedMode !== 'plan') ledger.agyPlanAwaitingApproval = false;
      const choiceModel = typeof choice.settings?.model === 'string' ? choice.settings.model.trim() : '';
      if (choiceModel && isExternalModel(choiceModel)) {
        ledger.lastModel = choiceModel;
        ledger.lastEffort = choice.settings?.reasoning_effort || null;
      }
    });
  }

  async readNativeContext(codex, threadId, stateDir = this.getStateDir()) {
    if (!codex || typeof codex.request !== 'function') {
      const neutral = this.getNeutralThread ? this.getNeutralThread(threadId, stateDir) : null;
      const ledger = await this.readLedger(threadId, stateDir, { readonly: true }).catch(() => null);
      return {
        id: String(threadId || ''),
        name: neutral?.name || ledger?.threadName || null,
        cwd: neutral?.cwd || ledger?.cwd || '',
        status: { type: 'idle' },
        historyMode: 'paginated',
        turns: [],
      };
    }
    let notMaterialized = false;
    try {
      const result = await codex.request('thread/read', { threadId, includeTurns: true });
      const thread = result?.thread || result;
      if (Array.isArray(thread?.turns) && thread.historyMode !== 'paginated') return thread;
    } catch (error) {
      // This explicit official response means no native user message exists.
      // Other history errors must never be replaced by an empty conversation.
      notMaterialized = isUnmaterializedNativeHistory(error);
    }
    try {
      const result = await codex.request('thread/read', { threadId, includeTurns: false });
      const thread = result?.thread || result, turns = [], seen = new Set();
      if (notMaterialized && thread?.status?.type === 'idle' && Array.isArray(thread.turns) && thread.turns.length === 0) return thread;
      let cursor;
      do {
        const page = await codex.request('thread/turns/list', { threadId, itemsView: 'summary', sortDirection: 'asc', limit: 100, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(page?.data)) throw new Error('Missing native history page');
        turns.push(...page.data);
        cursor = page.nextCursor;
        if (cursor) {
          const key = JSON.stringify(cursor);
          if (seen.has(key)) throw new Error('Native history cursor did not advance');
          seen.add(key);
        }
      } while (cursor);
      return { ...thread, turns };
    } catch (cause) {
      throw Object.assign(new Error('会话历史暂时无法读取，请稍后重试；尚未启动外部引擎。'), { code: 'EXTERNAL_CONTEXT_UNAVAILABLE', status: 503, cause });
    }
  }

  #coldHandoffRows(ledger, threadId, stateDir) {
    if (!ledgerColdTurnOffset(ledger)) return [];
    const origin = ledgerLocations.get(ledger);
    if (origin?.includeCold) return [];
    return archivedTurns(this.getColdArchive(stateDir ?? origin?.stateDir), threadId || origin?.threadId, ledger);
  }

  async #prepareNativeDelivery(threadId, params, stateDir, ledger, sessionId) {
    const coldCount = ledgerColdTurnOffset(ledger);
    const saved = ledger.handoffPositions?.codex;
    const reset = saved?.sessionId && saved.sessionId !== sessionId;
    const count = reset ? 0 : Math.max(0, ledger.lastSyncedTurnIndex || 0);
    const position = reset ? ledger.handoffPositions?.compact : saved?.count === count ? saved : null;
    const compact = ledger.pendingCodexCompactSummary || (reset && ledger.compactedSummary);
    const hot = ledger.externalTurns || [];
    const needCold = count < coldCount || Boolean(position?.externalId && !hot.some(t => turnKey(t) === position.externalId)
      && count !== coldCount);
    const offset = needCold ? 0 : coldCount;
    const window = selectHistory({
      externalTurns: hot, cold: needCold ? this.#coldHandoffRows(ledger, threadId, stateDir) : [],
      syncedCount: count - offset, position, resolveEngine: turn => this.#resolveTurnEngine(turn),
    });
    const receipt = { ...window.position, count: offset + window.syncedThrough, sessionId };
    if (!receipt.externalId && offset === count && position) receipt.externalId = position.externalId;
    const lines = summarizeReadyHistory(window.entries);
    if (compact) lines.unshift(`[已压缩的前序多模型会话摘要（Compacted Context）：\n${historyText(compact)}]`);
    if (!lines.length) return { params, receipt };
    const block = `${CWEB_HANDOFF_START}${lines.join('\n\n')}\n${CWEB_HANDOFF_END}`;
    const input = [...(params.input || [])];
    const i = input.findIndex(part => part?.type === 'text' && typeof part.text === 'string');
    if (i < 0 || input[i].text_elements?.length || input[i].textElements?.length) {
      // Keep byte offsets of structured text and mentions unchanged.
      input.unshift({ type: 'text', text: block, text_elements: [] });
    } else {
      input[i] = { ...input[i], text: `${block}\n\n${stripHandoffBlocks(input[i].text)}` };
    }
    return { params: { ...params, input }, receipt };
  }

  async prepareCodexTurnHandoff(threadId, params, stateDir = this.getStateDir()) {
    const ledger = await this.readLedger(threadId, stateDir, { readonly: true });
    return (await this.#prepareNativeDelivery(threadId, params, stateDir, ledger, threadId)).params;
  }

  #sessionKeyForEngine(engine) {
    if (engine === 'agy') return 'agySessionId';
    if (engine === 'dsh') return 'dshSessionId';
    if (engine === 'dots') return 'dotsSessionId';
    if (engine === 'muse') return 'museSessionId';
    if (engine === 'gemini') return 'geminiSessionId';
    throw new Error('Unknown session engine');
  }

  #syncedCountKeyForEngine(engine) {
    if (engine === 'agy') return 'lastAgySyncedTurnCount';
    if (engine === 'dsh') return 'lastDshSyncedTurnCount';
    if (engine === 'dots') return 'lastDotsSyncedTurnCount';
    if (engine === 'muse') return 'lastMuseSyncedTurnCount';
    if (engine === 'gemini') return 'lastGeminiSyncedTurnCount';
    throw new Error('Unknown sync engine');
  }

  #seededCompactKeyForEngine(engine) {
    if (engine === 'agy') return 'agySeededWithCompactSummary';
    if (engine === 'dsh') return 'dshSeededWithCompactSummary';
    if (engine === 'dots') return 'dotsSeededWithCompactSummary';
    if (engine === 'muse') return 'museSeededWithCompactSummary';
    if (engine === 'gemini') return 'geminiSeededWithCompactSummary';
    throw new Error('Unknown compaction engine');
  }

  #engineHistory({ engine, ledger, officialTurns = [], threadId, stateDir, rebuild = false }) {
    const session = ledger[this.#sessionKeyForEngine(engine)];
    const saved = ledger.handoffPositions?.[engine];
    const resumed = Boolean(session && !rebuild && !saved?.needsSeed && (!saved?.sessionId || session === saved.sessionId));
    const compactAt = ledger.compactedSummary ? ledger.compactedAtTurnCount || 0 : 0;
    const synced = resumed ? ledger[this.#syncedCountKeyForEngine(engine)] || 0 : 0;
    const position = resumed && saved?.count === synced
      ? saved : (compactAt >= synced && compactAt ? ledger.handoffPositions?.compact : null);
    const externalTurns = ledger.externalTurns || [];
    // Once a checkpoint is in the hot suffix, the older archive is outside
    // this delivery. An idle continuation should not open the archive at all.
    const inHot = id => externalTurns.some(turn => turnKey(turn) === id);
    const coldCovered = position?.externalId && inHot(position.externalId)
      && !position.pendingIds?.some(id => !inHot(id) && !officialTurns.some(t => turnKey(t) === id));
    const offset = coldCovered && !ledgerLocations.get(ledger)?.includeCold ? ledgerColdTurnOffset(ledger) : 0;
    const window = selectHistory({
      officialTurns, externalTurns,
      cold: offset ? [] : this.#coldHandoffRows(ledger, threadId, stateDir),
      engine, resumed, position, syncedCount: Math.max(synced, compactAt),
      skipTurnId: saved?.needsSeed ? saved.failedAttempt : '',
      resolveEngine: turn => this.#resolveTurnEngine(turn, 'external'),
    });
    const seed = ledger.compactedSummary && (!resumed || !ledger[this.#seededCompactKeyForEngine(engine)]);
    return {
      ...window, seed, seededCompact: Boolean(ledger.compactedSummary),
      nextSyncedCount: offset + window.syncedThrough + (window.hasUnfinished ? 0 : 1),
    };
  }

  async prepareEngineHandoff(options) {
    const window = this.#engineHistory(options);
    const blocks = await summarizeHistory(window.entries, options.codex, options.threadId);
    return this.#renderEnginePrompt(options, window, blocks);
  }

  buildIncrementalPromptForEngine(options) {
    const window = this.#engineHistory(options);
    return this.#renderEnginePrompt(options, window, summarizeReadyHistory(window.entries));
  }

  #renderEnginePrompt({ engine, ledger, userPrompt = '', additionalInstructions = '' }, window, history) {
    const blocks = [];
    if (additionalInstructions) blocks.push(additionalInstructions.trim());
    if (window.seed) blocks.push(`[已压缩的前序会话摘要（Compacted Context）：\n${historyText(ledger.compactedSummary)}]`);
    blocks.push(...history);
    const sync = {
      nextSyncedCount: window.nextSyncedCount, seededCompact: window.seededCompact,
      position: window.position,
    };
    const safeUserPrompt = String(userPrompt || '');
    const trimmedLeading = safeUserPrompt.trimStart();
    const agySlashMatch = engine === 'agy'
      ? /^\/(swarm|boost|teamwork|goal|plan|grill-me|browser|learn|btw|schedule)\b/i.exec(trimmedLeading)
      : null;
    if (agySlashMatch) {
      const cmdLower = agySlashMatch[1].toLowerCase();
      const isSwarmLaunch = cmdLower === 'swarm' && !/^\/swarm(?:\s*$|\s+(?:board|status)\s*$|\s+models?(?:\s|$))/i.test(trimmedLeading);
      const headlessSwarmNote = isSwarmLaunch
        ? '[Headless stream-json host execution rule: Ending your turn terminates the worker runtime. After adding your swarm workers and verifier, stay in the coordinator loop using swarm_wait, read_board, swarm{action:"status"}, and post_message until all workers and verifiers finish and you post "[done] <summary>", then deliver your final verified report.]'
        : '';
      const ordered = [trimmedLeading, headlessSwarmNote, ...blocks].filter(Boolean);
      return {
        prompt: ordered.join('\n\n'),
        ...sync,
      };
    }
    blocks.push(safeUserPrompt);
    return {
      prompt: blocks.filter(Boolean).join('\n\n'),
      ...sync,
    };
  }

  async #tryOfficialAgyCompact({
    ledger,
    cwd,
    collectionScope = null,
  }) {
    const { agyBin } = this.resolveBinaries();
    if (!agyBin || !this.isAgyAuthenticated() || !ledger?.agySessionId) return null;
    await this.agyAcpPool.closeSessionByAgyId(ledger.agySessionId).catch(() => {});
    const candidateModel = ledger.lastModel
      || (ledger.externalCollaborationMode?.mode === 'plan' ? ledger.externalCollaborationMode?.settings?.model : null)
      || ledger.externalTurns?.at(-1)?.model
      || 'agy/gemini-4-argon';
    const parsedModel = parseExternalModel(candidateModel) || parseExternalModel('agy/gemini-4-argon');
    const resolvedCwd = path.resolve(String(cwd || process.cwd()));
    const { command, args, spawnEnv } = await this.#buildProcessSpec({
      parsedModel,
      binary: agyBin,
      cwd: resolvedCwd,
      effort: 'low',
      combinedPrompt: '/compact',
      imageFiles: [],
      ledger,
      autonomous: false,
      collectionScope,
      baseEnv: this.#buildCleanOAuthEnv(),
      mode: null,
    });

    let updatedConvId = null;
    let sawCompactionMarker = false;
    let sawError = false;
    let stdoutBuffer = '';
    const decoder = new StringDecoder('utf8');

    const inspectLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let event;
      try { event = JSON.parse(trimmed); } catch { return; }
      const convId = event.conversation_id || event.conversationId || event.session_id || event.sessionId
        || event.result?.conversation_id || event.result?.conversationId;
      if (typeof convId === 'string' && convId) updatedConvId = convId;
      const step = event.step_update || event.stepUpdate || event;
      const stepType = String(step.step_type || step.type || event.type || event.event || '').toUpperCase();
      if (
        event.compaction_info || event.compactionInfo
        || step.compaction_info || step.compactionInfo
        || stepType.includes('CHECKPOINT')
        || stepType === 'COMPACTION'
      ) {
        sawCompactionMarker = true;
      }
      if (
        (String(event.type || '') === 'result' && ['error', 'print_timeout'].includes(String(event.finished_reason || '')))
        || String(step.state || '').toUpperCase() === 'STATE_ERROR'
        || step.error?.error_message
        || step.error_message
      ) {
        sawError = true;
      }
    };

    try {
      const child = spawn(command, args, {
        cwd: resolvedCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: spawnEnv,
      });
      const exitCode = await new Promise((resolve, reject) => {
        let settled = false;
        let exitDrainTimer = null;
        const finish = (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (exitDrainTimer) clearTimeout(exitDrainTimer);
          resolve(code);
        };
        const timeout = setTimeout(() => {
          terminateChildProcessTree(child);
          finish(-1);
        }, 45_000);
        timeout.unref?.();
        child.stdout.on('data', (chunk) => {
          stdoutBuffer += decoder.write(chunk);
          for (;;) {
            const nl = stdoutBuffer.indexOf('\n');
            if (nl < 0) break;
            const line = stdoutBuffer.slice(0, nl);
            stdoutBuffer = stdoutBuffer.slice(nl + 1);
            inspectLine(line);
          }
        });
        child.once('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (exitDrainTimer) clearTimeout(exitDrainTimer);
          reject(err);
        });
        child.once('close', (code) => finish(code));
        child.once('exit', (code) => {
          if (settled) return;
          exitDrainTimer = setTimeout(() => {
            try { child.stdout?.destroy(); } catch {}
            try { child.stderr?.destroy(); } catch {}
            finish(code);
          }, 300);
          exitDrainTimer.unref?.();
        });
      });
      stdoutBuffer += decoder.end();
      if (stdoutBuffer.trim()) inspectLine(stdoutBuffer);
      if (exitCode !== 0 || sawError) throw new Error('Native Antigravity compaction failed');
      if (this.env.CWEB_AGY_BIN && !sawCompactionMarker) return null;
      return { compacted: true, agySessionId: updatedConvId || ledger.agySessionId };
    } catch (cause) {
      throw Object.assign(new Error('Antigravity 原生压缩失败，原会话已保留；请稍后重试。'), {
        code: 'EXTERNAL_NATIVE_COMPACTION_FAILED', status: 502, cause,
      });
    }
  }

  #resolveTurnEngine(turn, fallbackEngine = '') {
    const explicit = String(turn?.engine || '').trim().toLowerCase();
    if (explicit === 'agy' || explicit === 'dsh' || isCompanionEngine(explicit)) return explicit;
    const model = String(turn?.model || '').trim();
    if (model.startsWith('agy/')) return 'agy';
    if (model.startsWith('dsh/') || model.startsWith('custom/')) return 'dsh';
    const parsedComp = parseExternalModel(model);
    if (parsedComp?.platform === 'companion') return parsedComp.engine;
    return fallbackEngine;
  }

  #hasAnyCompanionSession(ledger) {
    return Boolean(ledger?.dotsSessionId || ledger?.museSessionId || ledger?.geminiSessionId);
  }

  #isPureEngineSession(engine, ledger, officialTurns = [], { excludeTurnId = null } = {}) {
    if (!engine || !ledger?.[this.#sessionKeyForEngine(engine)]) return false;
    if (Array.isArray(officialTurns) && officialTurns.length > 0) return false;
    const otherEngines = ['agy', 'dsh', ...COMPANION_ENGINES].filter((e) => e !== engine);
    if (otherEngines.some((other) => Boolean(ledger?.[this.#sessionKeyForEngine(other)]))) return false;
    const extTurns = (ledger?.externalTurns || []).filter((t) => (
      !t?.isAuthFlowTurn && (!excludeTurnId || String(t?.turnId || t?.id || '') !== String(excludeTurnId))
    ));
    const fallbackEngine = parseExternalModel(ledger?.lastModel)?.engine || '';
    return extTurns.every((t) => this.#resolveTurnEngine(t, fallbackEngine) === engine);
  }

  async #compactEngineSessionInPlace({
    engine,
    threadId,
    stateDir,
    ledger,
    targetModel = null,
    cwd = process.cwd(),
    collectionScope = null,
  }) {
    if (engine !== 'agy') return false;
    const scopedLedger = {
      ...ledger,
      ...(targetModel ? { lastModel: targetModel } : {}),
    };
    await this.agyAcpPool.closeThreadSession(this.runKey(threadId, stateDir)).catch(() => {});
    const res = await this.#tryOfficialAgyCompact({ ledger: scopedLedger, cwd, collectionScope });
    if (!res?.compacted) return false;

    const compactItemId = `compact-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const compactTurnId = ledger?.externalTurns?.length
      ? String(ledger.externalTurns.at(-1).turnId || ledger.externalTurns.at(-1).id)
      : `turn-compact-${Date.now()}`;
    const compactItem = {
      type: 'contextCompaction',
      id: compactItemId,
    };

    this.publishNotification({
      method: 'item/started',
      params: { threadId, turnId: compactTurnId, itemId: compactItemId, item: compactItem },
    });

    await this.updateLedger(threadId, stateDir, (latest) => {
      latest.agySessionId = res.agySessionId;
      latest.estimatedInputTokens = 0;
      latest.lastTokenUsage = null;
      if (latest.externalTurns.length) {
        const lastTurn = latest.externalTurns.at(-1);
        if (Array.isArray(lastTurn.items) && !lastTurn.items.some((i) => i?.id === compactItemId)) {
          lastTurn.items.push(compactItem);
        }
      }
    });

    this.publishNotification({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        turnId: compactTurnId,
        tokenUsage: {
          last: null,
          total: null,
          modelContextWindow: null,
          estimated: false,
          engine,
          cleared: true,
        },
      },
    });
    this.publishNotification({
      method: 'item/completed',
      params: { threadId, turnId: compactTurnId, itemId: compactItemId, item: compactItem },
    });
    this.publishNotification({
      method: 'thread/compacted',
      params: { threadId, turnId: compactTurnId },
    });
    return true;
  }

  async compactThread({
    threadId,
    params = {},
    codex,
    stateDir = this.getStateDir(),
    startingTurnId = null,
    targetModel = null,
    collectionScope = null,
    autonomous = false,
  }) {
    if (this.activeTurn(threadId, stateDir) && this.activeTurn(threadId, stateDir).turnId !== startingTurnId) throw Object.assign(new Error('会话运行中，不能压缩上下文。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
    const existingLedger = await this.readLedger(threadId, stateDir);
    if (!existingLedger.externalTurns.length && !ledgerColdTurnOffset(existingLedger)) {
      if (!codex || typeof codex.request !== 'function') return { compacted: true };
      return codex.request('thread/compact/start', params);
    }
    const officialThread = await this.readNativeContext(codex, threadId, stateDir);
    const officialTurns = Array.isArray(officialThread?.turns) ? officialThread.turns : [];
    const ledger = await this.readLedger(threadId, stateDir, { readonly: true });
    const effectiveExternalModel = targetModel
      || ledger.lastModel
      || (ledger.externalCollaborationMode?.mode === 'plan' ? ledger.externalCollaborationMode?.settings?.model : null)
      || ledger.externalTurns.at(-1)?.model
      || '';
    const activeEngine = parseExternalModel(effectiveExternalModel)?.engine || null;

    if (!startingTurnId && activeEngine === 'dsh' && this.#isPureEngineSession('dsh', ledger, officialTurns)) {
      // Use the installed Harness command seam, preserving its resumable log,
      // summaries and tool history. Do not replace it with a Web text excerpt.
      return this.startExternalTurn({ threadId, codex, stateDir, collectionScope, autonomous,
        nativeCommand: '/compact',
        params: { model: effectiveExternalModel, effort: ledger.lastEffort || 'high',
          input: [{ type: 'text', text: '/compact' }] } });
    }

    const compactItemId = `compact-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const compactTurnId = ledger.externalTurns.length
      ? String(ledger.externalTurns.at(-1).turnId || ledger.externalTurns.at(-1).id)
      : (officialTurns.length ? String(officialTurns.at(-1).id || '') : `turn-compact-${Date.now()}`);

    const compactItem = {
      type: 'contextCompaction',
      id: compactItemId,
    };

    // Do not discard resumable external sessions if the native half failed.
    // When compacting for an external turn (startingTurnId) or when the thread's
    // active model is external or already has a pending Codex compact summary,
    // skip calling OpenAI's remote compact task to avoid unnecessary OpenAI quota errors.
    const shouldCompactOfficial = officialTurns.length > 0
      && Boolean(codex && typeof codex.request === 'function')
      && !startingTurnId
      && !isExternalModel(ledger.lastModel)
      && !ledger.pendingCodexCompactSummary;
    const window = selectHistory({
      officialTurns, externalTurns: ledger.externalTurns || [],
      cold: this.#coldHandoffRows(ledger, threadId, stateDir),
      syncedCount: ledger.compactedAtTurnCount || 0, position: ledger.handoffPositions?.compact,
      resolveEngine: turn => this.#resolveTurnEngine(turn),
    });
    if (window.latestUnfinished) throw Object.assign(new Error('会话运行中，不能压缩上下文。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
    // Check required pages before any provider or session is modified.
    const newCompactSummary = await summarizeHistory(window.entries, codex, threadId, {
      compact: true, previous: ledger.compactedSummary || '',
    });
    const officialCompactResult = shouldCompactOfficial
      ? await codex.request('thread/compact/start', params)
      : { compacted: true };

    await this.agyAcpPool.closeThreadSession(this.runKey(threadId, stateDir)).catch(() => {});

    const canOfficialAgy = (
      activeEngine === 'agy'
      || (!activeEngine && Boolean(ledger.agySessionId) && !ledger.dshSessionId && !this.#hasAnyCompanionSession(ledger))
    ) && this.#isPureEngineSession('agy', ledger, officialTurns, { excludeTurnId: startingTurnId });

    const officialAgyResult = canOfficialAgy
      ? await this.#tryOfficialAgyCompact({
          ledger: { ...ledger, ...(effectiveExternalModel.startsWith('agy/') ? { lastModel: effectiveExternalModel } : {}) },
          cwd: officialThread?.cwd || process.cwd(),
          collectionScope,
        })
      : null;

    this.publishNotification({
      method: 'item/started',
      params: { threadId, turnId: compactTurnId, itemId: compactItemId, item: compactItem },
    });

    const updatedLedger = await this.updateLedger(threadId, stateDir, (latest) => {
      if (officialAgyResult?.compacted) {
        latest.agySessionId = officialAgyResult.agySessionId;
        latest.estimatedInputTokens = 0;
        latest.lastTokenUsage = null;
      } else {
        const totalChronological = window.total;
        latest.handoffPositions = { compact: window.position };
        latest.agySessionId = null;
        latest.dshSessionId = null;
        latest.dotsSessionId = null;
        latest.museSessionId = null;
        latest.geminiSessionId = null;
        latest.dshPlanModeActive = false;
        latest.compactedSummary = newCompactSummary;
        latest.compactedAtTurnCount = totalChronological;
        latest.lastAgySyncedTurnCount = totalChronological;
        latest.lastDshSyncedTurnCount = totalChronological;
        latest.lastDotsSyncedTurnCount = totalChronological;
        latest.lastMuseSyncedTurnCount = totalChronological;
        latest.lastGeminiSyncedTurnCount = totalChronological;
        latest.agySeededWithCompactSummary = false;
        latest.dshSeededWithCompactSummary = false;
        latest.dotsSeededWithCompactSummary = false;
        latest.museSeededWithCompactSummary = false;
        latest.geminiSeededWithCompactSummary = false;
        latest.pendingCodexCompactSummary = newCompactSummary;
        latest.lastSyncedTurnIndex = ledgerColdTurnOffset(ledger) + (ledger.externalTurns || []).length;
        latest.estimatedInputTokens = estimateTokensFromText(newCompactSummary);
        latest.lastTokenUsage = null;
      }
      if (latest.externalTurns.length) {
        // Model context was compacted above; the user's full transcript stays
        // independently readable through thread/items/list after a refresh.
        const lastTurn = latest.externalTurns.at(-1);
        if (Array.isArray(lastTurn.items) && !lastTurn.items.some((i) => i?.id === compactItemId)) {
          lastTurn.items.push(compactItem);
        }
      }
    });

    let compactedAgyUsage = null;
    if (officialAgyResult?.compacted && updatedLedger.agySessionId) {
      await this.ensureOfficialAgyModelCatalog();
      const lastAgyTurn = [...updatedLedger.externalTurns].reverse().find((t) => (t.engine || (String(t.model || '').startsWith('agy/') ? 'agy' : '')) === 'agy');
      const agyModel = (updatedLedger.lastModel && updatedLedger.lastModel.startsWith('agy/') ? updatedLedger.lastModel : lastAgyTurn?.model) || '';
      const agyEffort = updatedLedger.lastEffort || lastAgyTurn?.effort || 'high';
      const officialWin = agyModel ? this.resolveOfficialAgyContextWindow(agyModel, agyEffort) : null;
      const transcriptSnap = await this.readAgyTranscriptUsage(updatedLedger.agySessionId, { collectionScope });
      if (officialWin && transcriptSnap?.activeWindowStep) {
        const stepUsage = transcriptSnap.activeWindowStep.usage;
        compactedAgyUsage = {
          last: {
            ...stepUsage,
            inputTokens: stepUsage.inputTokens,
            outputTokens: stepUsage.outputTokens,
            totalTokens: stepUsage.totalTokens,
          },
          total: {
            inputTokens: stepUsage.inputTokens,
            outputTokens: stepUsage.outputTokens,
            totalTokens: transcriptSnap.cumulativeTokens,
          },
          modelContextWindow: officialWin,
          estimated: false,
          engine: 'agy',
          model: agyModel,
        };
      }
    }
    this.publishNotification({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        turnId: compactTurnId,
        tokenUsage: compactedAgyUsage || {
          last: null,
          total: null,
          modelContextWindow: null,
          estimated: false,
          engine: activeEngine || 'agy',
          cleared: true,
        },
      },
    });

    this.publishNotification({
      method: 'item/completed',
      params: { threadId, turnId: compactTurnId, itemId: compactItemId, item: compactItem },
    });
    this.publishNotification({
      method: 'thread/compacted',
      params: { threadId, turnId: compactTurnId },
    });

    return officialCompactResult && typeof officialCompactResult === 'object'
      ? officialCompactResult
      : { compacted: true };
  }

  runKey(threadId, stateDir = this.getStateDir()) { return `${path.resolve(stateDir)}:${threadId}`; }

  activeTurn(threadId, stateDir = this.getStateDir()) { return this.activeRuns.get(this.runKey(threadId, stateDir)); }

  async readThreadTitleFast(threadId, stateDir = this.getStateDir()) {
    const id = String(threadId || '').trim();
    if (!id) return '';
    const active = this.activeTurn(id, stateDir);
    if (active?.threadTitle) return active.threadTitle;
    let file = '';
    try { file = this.ledgerPath(id, stateDir); } catch { file = ''; }
    if (!file || !fs.existsSync(file)) return '';
    try {
      const ledger = await this.readLedger(id, stateDir, { readonly: true });
      const explicit = normalizeActivityTitle(ledger?.threadName);
      if (explicit) return explicit;
      for (const extTurn of ledger?.externalTurns || []) {
        const summary = extractTurnConversationSummary(extTurn);
        const text = normalizeActivityTitle(summary?.userText);
        if (text) return text;
      }
    } catch {
      return '';
    }
    return '';
  }

  async collectionActivity(stateDir = this.getStateDir()) {
    const targetDir = stateDir ? path.resolve(String(stateDir)) : '';
    const byThread = new Map();
    if (!targetDir) return byThread;
    const activeTurnIds = new Set();
    for (const record of this.activeRuns.values()) {
      if (record.shuttingDown) continue;
      if (path.resolve(String(record.stateDir || '')) !== targetDir) continue;
      const tid = String(record.threadId || '').trim();
      if (!tid) continue;
      if (record.turnId) activeTurnIds.add(String(record.turnId));
      const startedAt = normalizeActivityEpochMs(record.snapshot?.startedAt) || record.createdAtMs || null;
      const prev = byThread.get(tid);
      byThread.set(tid, {
        id: tid,
        title: String(record.threadTitle || prev?.title || '').trim(),
        isRunning: true,
        startedAt: (prev?.startedAt && startedAt) ? Math.min(prev.startedAt, startedAt) : (startedAt || prev?.startedAt || null),
        pendingCount: prev?.pendingCount || 0,
      });
    }
    for (const entry of this.pendingServerRequestsMap.values()) {
      const entryDir = entry.stateDir ? path.resolve(String(entry.stateDir)) : '';
      const matchesScope = entryDir ? entryDir === targetDir : Boolean(entry.turnId && activeTurnIds.has(String(entry.turnId)));
      if (!matchesScope) continue;
      const tid = String(entry.threadId || '').trim();
      if (!tid) continue;
      const prev = byThread.get(tid) || { id: tid, title: '', isRunning: false, startedAt: null, pendingCount: 0 };
      prev.pendingCount += 1;
      byThread.set(tid, prev);
    }
    for (const [tid, item] of byThread) {
      if (!item.title) item.title = await this.readThreadTitleFast(tid, targetDir);
      item.kind = item.pendingCount > 0 ? 'waiting' : (item.isRunning ? 'running' : 'idle');
    }
    return byThread;
  }

  async sendCodexTurn({ threadId, params, stateDir = this.getStateDir(), send, sessionId = threadId }) {
    const before = await this.readLedger(threadId, stateDir);
    const beforeTotalExternal = ledgerColdTurnOffset(before) + (before.externalTurns || []).length;
    if (!beforeTotalExternal && !before.lastModel && !before.pendingCodexCompactSummary && !before.externalCollaborationMode) return send(params);
    const delivery = await this.#prepareNativeDelivery(threadId, params, stateDir, before, sessionId);
    const result = await send(delivery.params);
    try { await this.updateLedger(threadId, stateDir, (ledger) => {
      // Acknowledging an older snapshot must not consume a concurrent compact or append.
      if (ledger.pendingCodexCompactSummary !== before.pendingCodexCompactSummary
        || ledger.lastSyncedTurnIndex !== before.lastSyncedTurnIndex) return false;
      ledger.lastSyncedTurnIndex = delivery.receipt.count;
      ledger.handoffPositions.codex = delivery.receipt;
      ledger.externalCollaborationMode = null;
      ledger.lastModel = null;
      ledger.lastEffort = null;
      if (ledger.pendingCodexCompactSummary === before.pendingCodexCompactSummary) ledger.pendingCodexCompactSummary = null;
    }); } catch (error) {
      // The upstream acknowledgment is authoritative. Metadata failure after
      // acceptance must not evict the gateway's successful submission receipt.
      console.error(`[external-agent] accepted native turn metadata pending thread=${threadId} code=${error.code || 'WRITE_FAILED'}`);
    }
    return result;
  }

  async clearExternalCollaborationMode(threadId, stateDir = this.getStateDir()) {
    await this.updateLedger(threadId, stateDir, (ledger) => {
      if (!ledger.externalCollaborationMode && !ledger.agyPlanAwaitingApproval) return false;
      ledger.externalCollaborationMode = null;
      ledger.agyPlanAwaitingApproval = false;
    });
  }

  async startExternalTurn(options) {
    if (this.shuttingDown) {
      throw Object.assign(new Error('服务正在重启，请稍后重试。'), { status: 503, code: 'SERVICE_SHUTTING_DOWN' });
    }
    const { threadId, stateDir = this.getStateDir() } = options;
    const key = this.runKey(threadId, stateDir);
    if (this.activeRuns.has(key)) throw Object.assign(new Error('此会话仍在运行，请等待完成或先停止。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
    const activeClaim = this.activeQueueClaims.get(key);
    const matchesClaim = activeClaim && (
      !options.params?.clientUserMessageId
      || activeClaim.clientUserMessageId === options.params.clientUserMessageId
    );
    const record = {
      threadId,
      stateDir,
      turnId: null,
      interrupted: false,
      userInterrupted: false,
      preemptingForQueue: false,
      shuttingDown: false,
      requeuedOnShutdown: false,
      isAuthFlowTurn: false,
      suppressRawMemorySpool: Boolean(options.suppressRawMemorySpool),
      createdAtMs: Date.now(),
      threadTitle: '',
      pendingQueueClaim: matchesClaim ? activeClaim : null,
      fromQueueEntry: null,
      settlementPromise: null,
      acceptSteer: null,
      steerReady: null,
      resolveSteerReady: null,
      child: null,
    };
    record.steerReady = new Promise(resolve => { record.resolveSteerReady = resolve; });
    this.activeRuns.set(key, record);
    try { return await this.startReservedExternalTurn({ ...options, runRecord: record }); }
    catch (error) {
      record.resolveSteerReady?.();
      if (!record.sharedMcpLeaseOwnedByAgyPool) record.sharedMcpLease?.close();
      if (this.activeRuns.get(key) === record) this.activeRuns.delete(key);
      throw error;
    }
  }

  async finishFailedStart({ threadId, stateDir, initialTurn, runRecord }, error) {
    const finalTurn = { ...initialTurn, status: runRecord.interrupted ? 'interrupted' : 'failed',
      completedAt: Math.floor(Date.now() / 1000), error: { message: error.message || String(error) } };
    runRecord.snapshot = finalTurn;
    try {
      await this.updateLedger(threadId, stateDir, (ledger) => {
        const index = ledger.externalTurns.findIndex(turn => (turn.turnId || turn.id) === finalTurn.id);
        if (index >= 0) ledger.externalTurns[index] = finalTurn;
      });
    } finally {
      this.activeRuns.delete(this.runKey(threadId, stateDir));
      this.publishNotification({ method: 'turn/completed', params: { threadId, turnId: finalTurn.id, turn: finalTurn } });
    }
  }

  async startReservedExternalTurn({
    threadId,
    params,
    codex,
    stateDir = this.getStateDir(),
    autonomous = false,
    collectionScope = null,
    runRecord,
    nativeCommand = '',
  }) {
    const parsedModel = parseExternalModel(params.model);
    if (!parsedModel) throw new Error(`Unsupported external model: ${params.model}`);
    runRecord.engine = parsedModel.engine;
    const isCompanion = isCompanionEngine(parsedModel.engine);
    if (isCompanion && params.collaborationMode?.mode === 'plan') {
      throw Object.assign(new Error('伴侣通道暂不支持计划模式，请退出计划模式再发送。'), { status: 400, code: 'EXTERNAL_PLAN_UNSUPPORTED' });
    }
    const { agyBin, dshBin } = this.resolveBinaries();
    const binary = isCompanion ? null : (parsedModel.engine === 'agy' ? agyBin : dshBin);
    if (isCompanion) {
      const compAdapter = this.companionsHub?.[parsedModel.engine];
      if (!compAdapter?.enabled) {
        const err = new Error(`伴侣通道 ${parsedModel.engine} 当前未启用或不可用。`);
        err.status = 503;
        err.code = 'COMPANION_UNAVAILABLE';
        throw err;
      }
    } else if (!binary) {
      const err = new Error(`External CLI for ${parsedModel.fullModel} is not installed on this host.`);
      err.status = 503;
      err.code = 'EXTERNAL_AGENT_UNAVAILABLE';
      throw err;
    }
    if (parsedModel.platform === 'custom') params = { ...params, effort: await this.prepareCustomModelRun(parsedModel, params.effort) };
    else if (parsedModel.platform === 'dsh') params = { ...params, effort: this.resolveCustomReasoningEffort(parsedModel.fullModel, params.effort) };
    if (parsedModel.engine === 'agy') {
      // Cold discovery already probes the account. A warm turn only needs the cached status.
      if (this._agyModelCatalogCache) await this.refreshAgyAuthStatus();
      else await this.ensureOfficialAgyModelCatalog().catch(() => {});
      if (!this.supportsAgyModelEffort(parsedModel.fullModel)) params = { ...params, effort: null };
    }

    const turnId = `turn-ext-${Date.now()}-${randomUUID().slice(0, 8)}`;
    runRecord.turnId = turnId;
    const userItemId = `${turnId}-user`;
    const rawInput = Array.isArray(params.input) ? params.input : [];
    const cleanInput = rawInput.map((part) => {
      if (part && typeof part === 'object' && typeof part.text === 'string') {
        return { ...part, text: stripHandoffBlocks(part.text) };
      }
      return part;
    });
    const userItem = {
      type: 'userMessage',
      id: userItemId,
      clientId: params.clientUserMessageId || null,
      clientUserMessageId: params.clientUserMessageId || null,
      content: cleanInput.length ? cleanInput : [{ type: 'text', text: '', text_elements: [] }],
    };
    const userPrompt = extractUserItemText(userItem);

    const isAuthed = this.hasModelAuth(parsedModel);
    const pastedKey = parsedModel.engine === 'dsh' && /^(?:\/login\s+)?sk-[A-Za-z0-9_-]{12,}$/i.test(userPrompt.trim());
    const isLoginCmd = pastedKey || isExplicitLoginCommand(userPrompt);
    const accountCommand = parsedModel.engine === 'agy' && /^\/(?:usage|logout)$/i.test(userPrompt.trim())
      ? userPrompt.trim().toLowerCase() : null;
    const isPendingAgyCallback = parsedModel.engine === 'agy' && (this.pendingAgyLogin?.child
      ? looksLikeAgyOAuthCodeOrCallback(userPrompt, true)
      : /^(?:4\/[A-Za-z0-9_-]{10,}|https:\/\/antigravity\.google\/oauth-callback[?#])/i.test(userPrompt.trim()));

    if (!isAuthed || isLoginCmd || isPendingAgyCallback || accountCommand) {
      runRecord.isAuthFlowTurn = true;
      const cwd = path.resolve(String(params.cwd || process.cwd()));
      const startedAt = Math.floor(Date.now() / 1000);
      const startedAtMs = Date.now();
      const displayUserItem = (pastedKey || isPendingAgyCallback)
        ? {
            ...userItem,
            content: [{ type: 'text', text: pastedKey ? '[已隐藏 API Key，请在模型与压缩中配置]' : '[已提交 Google Antigravity OAuth 授权码]', text_elements: [] }],
          }
        : userItem;
      const initialTurn = {
        id: turnId,
        turnId,
        rootTurnId: turnId,
        model: parsedModel.fullModel,
        engine: parsedModel.engine,
        effort: params.effort || 'high',
        clientUserMessageId: params.clientUserMessageId || null,
        items: [displayUserItem],
        itemsView: 'full',
        status: 'inProgress',
        error: null,
        startedAt,
        completedAt: null,
        durationMs: null,
        isAuthFlowTurn: true,
        isLocalOnly: true,
      };
      runRecord.snapshot = initialTurn;
      const runKey = this.runKey(threadId, stateDir);
      let committedQueueSnapshot = null;
      await this.updateLedger(threadId, stateDir, (ledger) => {
        if (this.shuttingDown || runRecord.shuttingDown) {
          throw Object.assign(new Error('服务正在重启，请稍后重试。'), { status: 503, code: 'SERVICE_SHUTTING_DOWN' });
        }
        let existingTitle = normalizeActivityTitle(ledger?.threadName);
        if (!existingTitle && Array.isArray(ledger?.externalTurns)) {
          for (const prevTurn of ledger.externalTurns) {
            const prevText = normalizeActivityTitle(extractTurnConversationSummary(prevTurn)?.userText);
            if (prevText) { existingTitle = prevText; break; }
          }
        }
        runRecord.threadTitle = existingTitle || normalizeActivityTitle(extractUserItemText(displayUserItem));
        committedQueueSnapshot = this.#commitQueueClaimInLedger(runKey, runRecord, initialTurn, ledger);
        ledger.externalTurns.push(initialTurn);
      });
      if (committedQueueSnapshot && runRecord.fromQueueEntry) {
        this.onQueueCommitted?.({
          threadId,
          stateDir,
          collectionScope,
          dispatchedId: runRecord.fromQueueEntry.id,
          clientUserMessageId: runRecord.fromQueueEntry.clientUserMessageId,
          queue: committedQueueSnapshot,
        });
      }

      runRecord.settlementPromise = this.#runAccountTurn({
        accountCommand,
        threadId,
        turnId,
        userItem: displayUserItem,
        initialTurn,
        parsedModel,
        binary,
        cwd,
        rawUserPrompt: userPrompt,
        isLoginCmd,
        isPendingAgyCallback,
        startedAt,
        startedAtMs,
        stateDir,
      }).catch(error => this.finishFailedStart({ threadId, stateDir, initialTurn, runRecord }, error))
        .finally(() => this.activeRuns.delete(this.runKey(threadId, stateDir))).catch(error => console.error('[external-agent] OAuth settlement failed', error.message));

      return {
        turn: {
          id: turnId,
          rootTurnId: turnId,
          clientUserMessageId: params.clientUserMessageId || null,
          items: [displayUserItem],
          itemsView: 'full',
          status: 'inProgress',
          error: null,
          startedAt,
          completedAt: null,
          durationMs: null,
        },
      };
    }

    // Check auto-compact policy and intra-engine model downshift before starting the turn.
    // Never charge tokens from another engine against the new engine when switching models,
    // and defer to each engine's native auto-compactor unless the user set an explicit
    // threshold or switched to a narrower AGY model window.
    try {
      const policy = this.getContextPolicy();
      const preLedger = await this.readLedger(threadId, stateDir, { readonly: true });
      const policyLimit = (policy?.enabled && Number.isFinite(policy.thresholdTokens) && policy.thresholdTokens > 0)
        ? policy.thresholdTokens
        : Infinity;

      if (parsedModel.engine === 'agy' && preLedger.agySessionId) {
        await this.ensureOfficialAgyModelCatalog();
        const targetWin = this.resolveOfficialAgyContextWindow(parsedModel.fullModel, params.effort || 'high');
        const snap = await this.readAgyTranscriptUsage(preLedger.agySessionId, { collectionScope });
        let agyInputTokens = 0;
        if (preLedger.lastTokenUsage?.source === 'agy-acp-usage' && preLedger.lastTokenUsage.sessionId === preLedger.agySessionId) {
          agyInputTokens = preLedger.lastTokenUsage.last.inputTokens;
        } else if (snap?.activeWindowStep?.usage?.inputTokens > 0) {
          agyInputTokens = snap.activeWindowStep.usage.inputTokens;
        } else if (snap?.hasSteps && !snap.activeWindowStep) {
          agyInputTokens = 0;
        } else if (preLedger.lastTokenUsage?.engine === 'agy') {
          agyInputTokens = Number(preLedger.lastTokenUsage?.last?.inputTokens || 0);
        } else if (String(preLedger.lastModel || '').startsWith('agy/') && !preLedger.dshSessionId && !this.#hasAnyCompanionSession(preLedger)) {
          agyInputTokens = Number(preLedger.estimatedInputTokens || 0);
        }
        // lastModel can already contain the target saved by the settings panel.
        const prevAgyTurn = preLedger.externalTurns.findLast(t => !t.isAuthFlowTurn && !t.isLocalOnly
          && this.#resolveTurnEngine(t) === 'agy' && (!t.status || t.status === 'completed'));
        const prevAgyModel = String(
          prevAgyTurn?.model || (preLedger.lastModel?.startsWith('agy/') ? preLedger.lastModel : ''),
        );
        const prevAgyWin = prevAgyModel
          ? this.resolveOfficialAgyContextWindow(prevAgyModel, prevAgyTurn?.effort || params.effort || 'high')
          : null;
        const isAgyDownshift = Boolean(
          prevAgyModel
          && prevAgyModel !== parsedModel.fullModel
          && Number.isFinite(targetWin)
          && targetWin > 0
          && (!prevAgyWin || targetWin < prevAgyWin),
        );
        const downshiftThreshold = isAgyDownshift ? Math.floor(targetWin * 0.85) : Infinity;
        const effectiveThreshold = Math.min(policyLimit, downshiftThreshold);
        if (Number.isFinite(effectiveThreshold) && agyInputTokens >= effectiveThreshold) {
          const officialForCompact = params.cwd ? null : await this.readNativeContext(codex, threadId, stateDir).catch(() => null);
          const cwdForCompact = path.resolve(String(params.cwd || officialForCompact?.cwd || process.cwd()));
          await this.#compactEngineSessionInPlace({
            engine: 'agy',
            threadId,
            stateDir,
            ledger: preLedger,
            targetModel: parsedModel.fullModel,
            cwd: cwdForCompact,
            collectionScope,
          });
        }
      }
    } catch {
      // Never block turn start if context policy or pre-turn native compaction fails
    }

    const officialThread = await this.readNativeContext(codex, threadId, stateDir);

    if (!params.cwd && !officialThread?.cwd) throw Object.assign(new Error('无法确认会话工作目录，请刷新会话后重试。'), { code: 'EXTERNAL_WORKSPACE_UNAVAILABLE', status: 503 });

    const ledger = await this.readLedger(threadId, stateDir, { readonly: true });
    const cwd = path.resolve(String(params.cwd || officialThread?.cwd || process.cwd()));
    const rawParamMode = typeof params.mode === 'string' && ['plan', 'default'].includes(params.mode.trim()) ? params.mode.trim() : '';
    const hasExplicitCollab = Object.hasOwn(params, 'collaborationMode') || Boolean(rawParamMode);
    const explicitTurnMode = Object.hasOwn(params, 'collaborationMode') ? (params.collaborationMode?.mode || 'default') : (rawParamMode || null);
    let turnMode = explicitTurnMode || (ledger.externalCollaborationMode?.mode === 'plan' ? 'plan' : null);
    const sandboxReadOnly = params.sandboxPolicy?.type === 'readOnly';
    const autoApprovedAgyPlan = Boolean(
      parsedModel.engine === 'agy'
      && turnMode === 'plan'
      && ledger.agyPlanAwaitingApproval
      && !sandboxReadOnly
      && isPlanApprovalConfirmation(userPrompt),
    );
    if (autoApprovedAgyPlan) {
      turnMode = 'default';
    }
    let outputSchemaJson = '';
    if (typeof params.outputSchema === 'string' && params.outputSchema.trim()) {
      outputSchemaJson = params.outputSchema.trim();
    } else if (params.outputSchema && typeof params.outputSchema === 'object' && !Array.isArray(params.outputSchema)) {
      outputSchemaJson = JSON.stringify(params.outputSchema);
    }
    const runKey = this.runKey(threadId, stateDir);
    const useAgyAcp = parsedModel.engine === 'agy' && !nativeCommand && this.#shouldUseAgyAcp({ outputSchema: outputSchemaJson });
    if (parsedModel.engine === 'agy' && !useAgyAcp) {
      await this.agyAcpPool.closeThreadSession(runKey).catch(() => {});
    }
    const wantReadOnly = ((parsedModel.engine === 'agy' || parsedModel.engine === 'dsh') && turnMode === 'plan') || sandboxReadOnly;
    if (this.createSharedMcp) {
      if (parsedModel.engine === 'agy') {
        const file = path.join(this.getGeminiHome(), 'config', 'mcp_config.json');
        await ensureSharedMcpConfig(file);
      }
      const existingPoolLease = useAgyAcp ? this.agyAcpPool.getSharedMcpLease(runKey) : null;
      if (existingPoolLease) {
        existingPoolLease.setReadOnly?.(wantReadOnly);
        runRecord.sharedMcpLease = existingPoolLease;
        if (useAgyAcp) runRecord.sharedMcpLeaseOwnedByAgyPool = true;
      } else {
        const freshLease = await this.createSharedMcp({
          threadId,
          collectionScope,
          threadStatus: officialThread?.status,
          threadModel: officialThread?.model,
          threadPath: officialThread?.path,
          readOnly: wantReadOnly,
        });
        runRecord.sharedMcpLease = freshLease;
        if (useAgyAcp && freshLease) {
          this.agyAcpPool.setSharedMcpLease(runKey, freshLease);
          runRecord.sharedMcpLeaseOwnedByAgyPool = true;
        }
      }
    }
    const officialTurns = Array.isArray(officialThread?.turns) ? officialThread.turns : [];

    runRecord.trustedMediaFiles = new Set();
    const { files: initialAttachedFiles, imageFiles: initialImageFiles, materializedPaths } = await materializeInputAttachments(
      cleanInput,
      userPrompt,
      stateDir,
      turnId,
      isCompanion ? { cwd, trustedFiles: runRecord.trustedMediaFiles, mounts: loadForbiddenMounts() } : null,
    );
    let effectiveUserPrompt = userPrompt;
    if (parsedModel.engine === 'agy' && !useAgyAcp && materializedPaths.length) {
      effectiveUserPrompt = `${effectiveUserPrompt ? `${effectiveUserPrompt}\n\n` : ''}附件已保存到本地，请读取以下路径：\n${materializedPaths.map((p) => `- ${p}`).join('\n')}`;
    }

    const instructionFragments = [];
    // AGY natively auto-loads ~/.agents/AGENTS.md as user rules; only append
    // the neutral host policy for external engines that do not read it natively.
    if (parsedModel.engine !== 'agy' && !isCompanionEngine(parsedModel.engine)) {
      const sharedHostRules = readSharedOperationalRulesSync(this.env);
      if (sharedHostRules) {
        instructionFragments.push(sharedHostRules);
      }
    }
    if (typeof params.developerInstructions === 'string' && params.developerInstructions.trim()) {
      instructionFragments.push(params.developerInstructions.trim());
    }
    if (params.additionalContext && typeof params.additionalContext === 'object') {
      for (const entry of Object.values(params.additionalContext)) {
        const text = typeof entry === 'string'
          ? entry
          : (entry && typeof entry.value === 'string' ? entry.value : '');
        if (text.trim()) {
          instructionFragments.push(text.trim());
        }
      }
    }
    const additionalInstructions = instructionFragments.join('\n\n');

    const localOnly = parsedModel.engine === 'agy' && /^\/swarm(?:\s+(?:board|status))?\s*$/i.test(userPrompt.trim());
    const handoff = {
      engine: parsedModel.engine, officialTurns, ledger, codex, threadId, stateDir,
      userPrompt: effectiveUserPrompt,
      additionalInstructions: (parsedModel.engine === 'dsh' || useAgyAcp) ? '' : additionalInstructions,
    };
    const { prompt: combinedPrompt, ...sync } = nativeCommand || localOnly
      ? { prompt: nativeCommand || effectiveUserPrompt }
      : await this.prepareEngineHandoff(handoff);

    const startedAt = Math.floor(Date.now() / 1000);
    const startedAtMs = Date.now();
    const initialTurn = {
      id: turnId,
      turnId,
      rootTurnId: turnId,
      model: parsedModel.fullModel,
      engine: parsedModel.engine,
      effort: params.effort || 'high',
      clientUserMessageId: params.clientUserMessageId || null,
      items: [userItem],
      itemsView: 'full',
      status: 'inProgress',
      error: null,
      startedAt,
      completedAt: null,
      durationMs: null,
    };

    if (localOnly) initialTurn.isLocalOnly = true;
    runRecord.snapshot = initialTurn;
    runRecord.pendingSync = nativeCommand || localOnly ? null : sync;
    runRecord.rebuildingHandoff = Boolean(ledger.handoffPositions?.[parsedModel.engine]?.needsSeed);
    let committedQueueSnapshot = null;
    await this.updateLedger(threadId, stateDir, (latest) => {
      if (this.shuttingDown || runRecord.shuttingDown) {
        throw Object.assign(new Error('服务正在重启，请稍后重试。'), { status: 503, code: 'SERVICE_SHUTTING_DOWN' });
      }
      latest.lastModel = parsedModel.fullModel;
      latest.lastEffort = params.effort || 'high';
      let existingTitle = normalizeActivityTitle(latest?.threadName);
      if (!existingTitle && Array.isArray(latest?.externalTurns)) {
        for (const prevTurn of latest.externalTurns) {
          const prevText = normalizeActivityTitle(extractTurnConversationSummary(prevTurn)?.userText);
          if (prevText) { existingTitle = prevText; break; }
        }
      }
      runRecord.threadTitle = existingTitle || normalizeActivityTitle(userPrompt);
      if (autoApprovedAgyPlan || (hasExplicitCollab && explicitTurnMode !== 'plan' && (latest.externalCollaborationMode || latest.agyPlanAwaitingApproval))) {
        latest.externalCollaborationMode = null;
        latest.agyPlanAwaitingApproval = false;
      } else if (hasExplicitCollab && explicitTurnMode === 'plan' && !latest.externalCollaborationMode) {
        latest.externalCollaborationMode = {
          mode: 'plan',
          settings: {
            model: parsedModel.fullModel,
            reasoning_effort: params.effort || null,
            developer_instructions: null,
          },
        };
      }
      committedQueueSnapshot = this.#commitQueueClaimInLedger(runKey, runRecord, initialTurn, latest);
      latest.externalTurns.push(initialTurn);
    });
    if (autoApprovedAgyPlan) {
      this.publishNotification?.({
        method: 'thread/settings/updated',
        params: {
          threadId,
          collaborationMode: {
            mode: 'default',
            settings: {
              model: parsedModel.fullModel,
              reasoning_effort: params.effort || null,
              developer_instructions: null,
            },
          },
        },
      });
    }
    if (committedQueueSnapshot && runRecord.fromQueueEntry) {
      this.onQueueCommitted?.({
        threadId,
        stateDir,
        collectionScope,
        dispatchedId: runRecord.fromQueueEntry.id,
        clientUserMessageId: runRecord.fromQueueEntry.clientUserMessageId,
        queue: committedQueueSnapshot,
      });
    }

    const effectiveSystemPromptAppend = (parsedModel.engine === 'dsh' || useAgyAcp) ? additionalInstructions : '';
    runRecord.settlementPromise = this.#spawnAndStreamTurn({
      threadId,
      turnId,
      userItem,
      initialTurn,
      parsedModel,
      binary,
      cwd,
      effort: params.effort || 'high',
      combinedPrompt,
      initialAttachedFiles,
      initialImageFiles,
      startedAt,
      startedAtMs,
      stateDir,
      autonomous,
      collectionScope,
      runRecord,
      mode: turnMode,
      outputSchema: outputSchemaJson,
      systemPromptAppend: effectiveSystemPromptAppend,
      sandboxReadOnly,
      rebuildPromptAfterSessionReset: runRecord.pendingSync
        ? () => this.prepareEngineHandoff({ ...handoff, rebuild: true }) : null,
    }).catch(error => this.finishFailedStart({ threadId, stateDir, initialTurn, runRecord }, error))
      .finally(() => {
        runRecord.acceptSteer = null;
        runRecord.resolveSteerReady?.();
        this.#clearPendingServerRequestsForTurn(turnId);
        if (!runRecord.sharedMcpLeaseOwnedByAgyPool) runRecord.sharedMcpLease?.close();
        this.activeRuns.delete(this.runKey(threadId, stateDir));
        if (!this.shuttingDown && !runRecord.shuttingDown) {
          const finalStatus = String(runRecord.snapshot?.status || 'failed');
          this.onTurnSettled?.({
            threadId,
            turnId,
            status: finalStatus,
            stateDir,
            collectionScope,
            preempted: Boolean(runRecord.preemptingForQueue),
          });
        }
      }).catch(error => console.error('[external-agent] settlement failed', error.message));

    return {
      turn: {
        id: turnId,
        rootTurnId: turnId,
        clientUserMessageId: params.clientUserMessageId || null,
        items: [userItem],
        itemsView: 'full',
        status: 'inProgress',
        error: null,
        startedAt,
        completedAt: null,
        durationMs: null,
      },
    };
  }

  #buildCleanOAuthEnv() {
    const base = sanitizedCodexEnv({ ...this.env });
    for (const name of Object.keys(base)) {
      if (name.endsWith('_API_KEY') || name === 'DEEPSEEK_BASE_URL') delete base[name];
    }
    const geminiHome = this.getGeminiHome();
    const dshHome = this.getDshHome();
    base.CWEB_GEMINI_HOME = geminiHome;
    base.CWEB_DSH_HOME = dshHome;

    return base;
  }

  async #runAccountTurn({
    accountCommand,
    threadId,
    turnId,
    userItem,
    initialTurn,
    parsedModel,
    binary,
    cwd,
    rawUserPrompt,
    isLoginCmd,
    isPendingAgyCallback,
    startedAt,
    startedAtMs,
    stateDir,
  }) {
    const emit = (method, params) => {
      this.publishNotification({
        method,
        params: {
          threadId,
          turnId,
          cwd,
          ...params,
        },
      });
    };

    emit('turn/started', {
      turn: {
        id: turnId,
        rootTurnId: turnId,
        items: [userItem],
        itemsView: 'full',
        status: 'inProgress',
        error: null,
        startedAt,
        completedAt: null,
        durationMs: null,
      },
    });
    emit('item/started', { item: userItem });
    emit('item/completed', { item: userItem });

    const msgId = turnId + ':account-message';
    let replyMarkdown = '';
    let tokenUsage = null;
    try {
      if (accountCommand === '/usage') {
        const ledger = await this.readLedger(threadId, stateDir, { readonly: true });
        const usage = await this.#readAgyUsage(this.runKey(threadId, stateDir), ledger.agySessionId);
        const lines = [];
        if (usage) {
          tokenUsage = agyUsageSnapshot(usage, parsedModel.fullModel, ledger.agySessionId);
          emit('thread/tokenUsage/updated', { tokenUsage, agyQuota: usage.quota });
          lines.push('上下文 ' + usage.used + ' / ' + usage.size + ' Token', '本会话累计 ' + usage.total.totalTokens + ' Token');
        } else {
          lines.push('当前没有支持实时用量查询的 Antigravity 热会话。');
        }
        const windows = agyQuotaWindowsFromSummary(usage);
        const account = windows.length ? windows : await this.#fetchRealAgyQuotaWindows({ force: true, stateDir });
        if (this._agyQuotaFailed && account.length) lines.push('上次获取的账户额度');
        for (const w of account) {
          lines.push(w.groupLabel + (w.windowDurationMins === 300 ? ' 5 小时' : ' 每周')
            + (w.disabled ? ' 暂不可用' : ' 剩余 ' + w.remainingPercent + '%'));
        }
        if (!account.length) lines.push('暂时无法读取账户额度。');
        replyMarkdown = lines.join('\n\n');
      } else if (accountCommand === '/logout') {
        const result = await this.logoutExternalEngine({ engine: 'agy' });
        replyMarkdown = result.ok ? '已退出 Google Antigravity。' : result.error;
      } else if (parsedModel.engine === 'agy') {
        replyMarkdown = await this.#handleAgyOAuthStep({
          binary, cwd, rawUserPrompt, isLoginCmd, isPendingAgyCallback,
        });
      } else {
        replyMarkdown = '请在 **设置 → 模型与压缩 → DeepSeek Harness** 中配置提供商和密钥。';
      }
    } catch {
      replyMarkdown = '账户操作未完成，请稍后重试。';
    }

    const msgItem = {
      type: 'agentMessage',
      id: msgId,
      text: replyMarkdown,
      phase: 'final_answer',
      memoryCitation: null,
      delivery: null,
      questions: null,
    };

    emit('item/started', { item: { ...msgItem, text: '' } });
    emit('item/agentMessage/delta', { itemId: msgId, delta: replyMarkdown });
    emit('item/completed', { item: msgItem });

    const completedAt = Math.floor(Date.now() / 1000);
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const items = [userItem, msgItem];
    const finalTurn = {
      ...initialTurn,
      items: /https:\/\/accounts\.google\.com\/o\/oauth2\//.test(replyMarkdown)
        ? [userItem, { ...msgItem, text: '已请求 Google Antigravity 登录，授权链接仅在登录期间可用。' }] : items,
      itemsView: 'full',
      status: 'completed',
      error: null,
      startedAt,
      completedAt,
      durationMs,
      isAuthFlowTurn: true,
    };

    const active = this.activeTurn(threadId, stateDir);
    if (active) active.snapshot = finalTurn;
    await this.updateLedger(threadId, stateDir, (latestLedger) => {
      if (tokenUsage && tokenUsage.sessionId === latestLedger.agySessionId) {
        latestLedger.lastTokenUsage = tokenUsage;
        latestLedger.estimatedInputTokens = tokenUsage.last.inputTokens;
        latestLedger.cumulativeTotalTokens = tokenUsage.total.totalTokens;
      }
      const idx = latestLedger.externalTurns.findIndex((entry) => (entry.turnId || entry.id) === turnId);
      if (idx >= 0) latestLedger.externalTurns[idx] = finalTurn;
      else latestLedger.externalTurns.push(finalTurn);
    });

    // Local account operations must never enter compaction or memory spooling.

    emit('turn/completed', {
      turn: {
        id: turnId,
        rootTurnId: turnId,
        items,
        itemsView: 'full',
        isAuthFlowTurn: true,
        status: 'completed',
        error: null,
        startedAt,
        completedAt,
        durationMs,
      },
      status: 'completed',
    });
  }

  async #handleAgyOAuthStep({ binary, cwd, rawUserPrompt, isLoginCmd, isPendingAgyCallback }) {
    if (isPendingAgyCallback && !this.pendingAgyLogin?.child) {
      return '授权请求已过期，请发送 /login 重新登录。';
    }
    if (isPendingAgyCallback && this.pendingAgyLogin?.child && !isLoginCmd) {
      const pending = this.pendingAgyLogin;
      this.pendingAgyLogin = null;
      if (pending.timer) clearTimeout(pending.timer);

      const codeOrUrl = String(rawUserPrompt || '').trim();
      const verified = await new Promise(resolve => {
        const timeout = setTimeout(() => {
          try { pending.child.kill('SIGTERM'); } catch {}
          resolve(false);
        }, 15_000);
        pending.child.once('close', code => {
          clearTimeout(timeout);
          resolve(code === 0);
        });
        if (pending.child.exitCode !== null || /[\r\n]/.test(codeOrUrl)) {
          clearTimeout(timeout);
          pending.child.kill('SIGTERM');
          return resolve(false);
        }
        pending.child.stdin.end(codeOrUrl + '\n');
      });
      await this.refreshAgyAuthStatus({ force: true });
      if (verified && this.isAgyAuthenticated()) {
        this.#clearAgyAccountCaches();
        this.lastAgyOAuthError = null;
        return '### ✅ Google Antigravity OAuth 登录成功！\n\n现在可以继续发送消息。';
      }
      this.lastAgyOAuthError = 'Google Antigravity OAuth 授权码验证未通过';
      return '### ⚠️ Google Antigravity OAuth 授权码验证未通过\n\n请发送 /login 获取新的授权链接。';
    }

    this.lastAgyOAuthError = null;
    if (this.pendingAgyLogin?.child) {
      if (this.pendingAgyLogin.timer) clearTimeout(this.pendingAgyLogin.timer);
      try { this.pendingAgyLogin.child.kill('SIGTERM'); } catch {}
      this.pendingAgyLogin = null;
    }

    await mkdir(path.join(this.getGeminiHome(), 'antigravity-cli'), { recursive: true, mode: 0o700 });
    const official = await this.refreshAgyAuthStatus({ force: true });
    const child = spawn(binary, official ? ['login', '--no-browser'] : ['acp', '--login'], {
      cwd, stdio: ['pipe', 'pipe', 'pipe'], env: this.#agyCliEnv(),
    });
    child.stdin.on('error', () => {});
    const authUrl = await new Promise(resolve => {
      let buffer = '';
      const finish = url => {
        clearTimeout(timer);
        child.stdout.off('data', onChunk);
        child.stderr.off('data', onChunk);
        child.stdout.resume();
        child.stderr.resume();
        resolve(url);
      };
      const timer = setTimeout(() => finish(''), 8000);
      const onChunk = chunk => {
        buffer = (buffer + chunk.toString('utf8')).slice(-32768);
        const match = buffer.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+(?=\s)/);
        if (!match) return;
        try {
          const url = new URL(match[0]);
          if (!url.hash && !['access_token', 'id_token', 'refresh_token', 'code', 'client_secret'].some(k => url.searchParams.has(k))) {
            finish(url.href);
          }
        } catch { /* wait for a complete authorization URL */ }
      };
      child.stdout.on('data', onChunk);
      child.stderr.on('data', onChunk);
      child.once('error', () => finish(''));
      child.once('close', () => finish(''));
    });
    if (!authUrl) {
      try { child.kill('SIGTERM'); } catch {}
      this.lastAgyOAuthError = '无法获取 Google Antigravity OAuth 授权链接，请稍后重试。';
      return this.lastAgyOAuthError;
    }

    const expiryTimer = setTimeout(() => {
      if (this.pendingAgyLogin?.child === child) {
        try { child.kill('SIGTERM'); } catch {}
        this.pendingAgyLogin = null;
      }
    }, 10 * 60 * 1000);
    if (typeof expiryTimer.unref === 'function') expiryTimer.unref();

    this.pendingAgyLogin = {
      child,
      authUrl,
      createdAt: Date.now(),
      timer: expiryTimer,
    };
    child.once('close', () => {
      clearTimeout(expiryTimer);
      if (this.pendingAgyLogin?.child === child) this.pendingAgyLogin = null;
    });

    return [
      '### Google Antigravity OAuth 登录',
      '',
      '1. [打开 Google 官方授权页面](' + authUrl + ')，完成登录和授权。',
      '2. 将授权码或完整的回调网址粘贴到当前聊天框并发送。',
    ].join('\n');
  }

  async #spawnAndStreamTurn({
    threadId,
    turnId,
    userItem,
    initialTurn,
    parsedModel,
    binary,
    cwd,
    effort,
    combinedPrompt,
    initialAttachedFiles = [],
    initialImageFiles = [],
    startedAt,
    startedAtMs,
    stateDir,
    autonomous,
    collectionScope,
    runRecord,
    mode,
    outputSchema = '',
    systemPromptAppend = '',
    sandboxReadOnly = false,
    rebuildPromptAfterSessionReset = null,
  }) {
    const emit = (method, params) => {
      if (conversationActivityTime({ method, params }, Date.now())) {
        runRecord.lastActivityAt = Math.floor(Date.now() / 1000);
        if (runRecord.snapshot) runRecord.snapshot.lastActivityAt = runRecord.lastActivityAt;
      }
      if (method === 'turn/progress') {
        runRecord.progress = params.progress || null;
        if (runRecord.snapshot) runRecord.snapshot = { ...runRecord.snapshot, progress: runRecord.progress };
      }
      this.publishNotification({
        method,
        params: {
          threadId,
          turnId,
          cwd,
          ...params,
        },
      });
    };

    emit('turn/started', {
      turn: {
        id: turnId,
        rootTurnId: turnId,
        items: [userItem],
        itemsView: 'full',
        status: 'inProgress',
        error: null,
        startedAt,
        completedAt: null,
        durationMs: null,
      },
    });
    emit('item/started', { item: userItem });
    emit('item/completed', { item: userItem });

    const ledgerBefore = await this.readLedger(threadId, stateDir);
    const items = [userItem];
    const itemsById = new Map([[userItem.id, userItem]]);
    const startedItemIds = new Set([userItem.id]);
    const completedItemIds = new Set([userItem.id]);

    let steerSeq = 0;
    const pendingSteers = [];
    let steerPivotTimer = null;
    let steerKillTimer = null;
    let currentChild = null;
    let currentCancelAcpPrompt = null;
    let currentLegSteered = false;
    let currentModel = parsedModel;
    let currentEffort = effort;

    const TOOL_ITEM_TYPES = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'fileChange', 'webSearch']);
    const hasInProgressToolItem = () => items.some((it) => (
      TOOL_ITEM_TYPES.has(it.type)
      && it.status === 'inProgress'
      && !completedItemIds.has(it.id)
    ));

    const triggerChildSteerStop = () => {
      if (steerPivotTimer) {
        clearTimeout(steerPivotTimer);
        steerPivotTimer = null;
      }
      currentLegSteered = true;
      this.#clearPendingServerRequestsForTurn(turnId);
      if (typeof currentCancelAcpPrompt === 'function') {
        currentCancelAcpPrompt();
        return;
      }
      if (!currentChild || currentChild.exitCode !== null || currentChild.signalCode !== null) return;
      if (!steerKillTimer) {
        steerKillTimer = terminateChildProcessTree(currentChild, { graceMs: 1200 });
      }
    };

    const scheduleSteerPivot = () => {
      if (currentLegSteered || !hasInProgressToolItem()) {
        triggerChildSteerStop();
        return;
      }
      if (!steerPivotTimer) {
        steerPivotTimer = setTimeout(() => {
          steerPivotTimer = null;
          triggerChildSteerStop();
        }, 600);
        steerPivotTimer.unref?.();
      }
    };

    let checkpointTimer = null, checkpointWrite = Promise.resolve();
    const checkpoint = () => {
      if (checkpointTimer) return;
      checkpointTimer = setTimeout(() => {
        checkpointTimer = null;
        checkpointWrite = checkpointWrite.then(async () => {
          await this.updateLedger(threadId, stateDir, (ledger) => {
            if (runRecord.sessionId) {
              const sKey = this.#sessionKeyForEngine(currentModel.engine);
              ledger[sKey] = runRecord.sessionId;
            }
          });
        }).catch(error => console.error('[external-agent] checkpoint failed', error.code || error.message));
      }, 1000);
      checkpointTimer.unref?.();
    };
    const upsertItem = (item, completed = false) => {
      runRecord.lastActivityAt = Math.floor(Date.now() / 1000);
      const existing = itemsById.get(item.id);
      const merged = existing ? { ...existing, ...item } : item;
      if (!existing && item.companionEvent === 'steer') {
        // Keep the single live card and reply below all directions, including
        // in the persisted snapshot and after a reconnect.
        const idx = items.findIndex(it => it.type === 'companionRun' && !it.done
          && it.companion === item.companion && it.remoteThreadId === item.remoteThreadId
          && it.remoteTurnId === item.remoteTurnId);
        items.splice(idx < 0 ? items.length : idx, 0, merged);
      } else if (!existing) items.push(merged);
      else {
        const idx = items.findIndex((entry) => entry.id === item.id);
        if (idx >= 0) items[idx] = merged;
      }
      itemsById.set(item.id, merged);
      runRecord.snapshot = { ...initialTurn, items, progress: runRecord.progress || null, lastActivityAt: runRecord.lastActivityAt || startedAt };
      checkpoint();
      if (!startedItemIds.has(item.id)) {
        startedItemIds.add(item.id);
        emit('item/started', { item: merged.type === 'agentMessage' ? { ...merged, text: '' } : merged.type === 'reasoning' ? { ...merged, summary: [''], content: [] } : merged.type === 'commandExecution' ? { ...merged, aggregatedOutput: '' } : merged });
      }
      if (merged.type === 'commandExecution') {
        const before = existing?.aggregatedOutput || '', after = merged.aggregatedOutput || '';
        if (after.startsWith(before) && after.length > before.length) emit('item/commandExecution/outputDelta', { itemId: merged.id, delta: after.slice(before.length) });
      }
      if (completed) {
        completedItemIds.add(merged.id);
        emit('item/completed', { item: merged });
        if (pendingSteers.length > 0 && steerPivotTimer && !hasInProgressToolItem()) {
          triggerChildSteerStop();
        }
      }
      return merged;
    };

    runRecord.acceptSteer = ({ entry, effectiveModel = '', effectiveEffort = '' }) => {
      if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) return false;
      const rawInput = Array.isArray(entry?.input) && entry.input.length
        ? entry.input
        : [{ type: 'text', text: String(entry?.text || ''), text_elements: [] }];
      const cleanSteerInput = rawInput.map((part) => {
        if (part && typeof part === 'object' && typeof part.text === 'string') {
          return { ...part, text: stripHandoffBlocks(part.text) };
        }
        return part;
      });
      steerSeq += 1;
      const steerUserItem = {
        type: 'userMessage',
        id: `${turnId}:steer-user-${steerSeq}`,
        clientId: entry?.clientUserMessageId || entry?.id || null,
        clientUserMessageId: entry?.clientUserMessageId || entry?.id || null,
        content: cleanSteerInput.length ? cleanSteerInput : [{ type: 'text', text: String(entry?.text || ''), text_elements: [] }],
      };
      if (isCompanionEngine(currentModel.engine)) {
        // No pivot or implicit cancel, even before the remote turn is bound.
        const model = effectiveModel || entry.model;
        if (model && model !== currentModel.fullModel) return false;
        return runRecord.steerCompanion?.(steerUserItem, entry) ?? false;
      }
      if (!hasInProgressToolItem()) {
        for (const it of items) {
          if (!completedItemIds.has(it.id) && (it.type === 'reasoning' || it.type === 'agentMessage')) {
            upsertItem(it, true);
          }
        }
      }
      upsertItem(steerUserItem, true);
      pendingSteers.push({
        entry,
        steerUserItem,
        cleanSteerInput,
        effectiveModel: String(effectiveModel || entry?.model || ''),
        effectiveEffort: String(effectiveEffort || entry?.effort || ''),
      });
      scheduleSteerPivot();
      return true;
    };
    runRecord.resolveSteerReady?.();

    const baseCumulativeTokens = Math.max(0, Number(ledgerBefore.cumulativeTotalTokens || 0));
    let lastStepUsage = null;
    const stepTotalsByKey = new Map();
    let summaryTotalTokens = 0;
    let latestEmittedUsageSnapshot = null;
    let newSessionId = null;

    if (parsedModel.engine === 'agy') {
      await this.ensureOfficialAgyModelCatalog();
    }

    const agyTranscriptTailer = parsedModel.engine === 'agy'
      ? this.createAgyTranscriptTailer({
          getSessionId: () => newSessionId || runRecord.sessionId || ledgerBefore.agySessionId,
          collectionScope,
        })
      : null;
    const baselineTranscript = agyTranscriptTailer ? await agyTranscriptTailer.sync() : null;
    const baselineTranscriptTotal = baselineTranscript?.cumulativeTokens || 0;
    let lastEmittedTranscriptStepIdx = baselineTranscript?.lastPlannerStep?.stepIndex ?? -1;
    let lastEmittedCompactionStepIdx = baselineTranscript?.lastCompactionCheckpointStep ?? -1;
    let sawTranscriptStepInTurn = false;
    let transcriptTurnDeltaTokens = 0;

    if (baselineTranscript?.activeWindowStep) {
      const initialWin = this.resolveOfficialAgyContextWindow(parsedModel.fullModel, effort);
      if (initialWin && initialWin > 0) {
        const prevStep = baselineTranscript.activeWindowStep.usage;
        const isPureAgy = !ledgerBefore.dshSessionId && !this.#hasAnyCompanionSession(ledgerBefore) && !ledgerBefore.compactedSummary;
        const initialSnapshot = {
          last: {
            ...prevStep,
            inputTokens: prevStep.inputTokens,
            outputTokens: prevStep.outputTokens,
            totalTokens: prevStep.totalTokens,
          },
          total: {
            inputTokens: prevStep.inputTokens,
            outputTokens: prevStep.outputTokens,
            totalTokens: isPureAgy ? baselineTranscriptTotal : Math.max(baseCumulativeTokens, baselineTranscriptTotal),
          },
          modelContextWindow: initialWin,
          estimated: false,
          engine: 'agy',
          model: parsedModel.fullModel,
        };
        latestEmittedUsageSnapshot = initialSnapshot;
        runRecord.tokenUsageSnapshot = initialSnapshot;
        emit('thread/tokenUsage/updated', { tokenUsage: initialSnapshot });
      }
    }

    let currentAgyState = null;
    let currentAgyLegTurnId = turnId;
    let lastSwarmActivitySig = '';
    let lastSwarmRenderSig = '';
    let transcriptPollChain = Promise.resolve();
    const syncLiveAgySwarm = async () => {
      if (currentModel.engine !== 'agy') return;
      const sid = newSessionId || runRecord.sessionId || ledgerBefore.agySessionId;
      if (!sid) return;
      const snap = await this.readAgySwarmSnapshot(sid, { collectionScope });
      if (!snap || Object.keys(snap.agentsStates).length === 0) return;
      if (snap.activitySignature !== lastSwarmActivitySig) {
        lastSwarmActivitySig = snap.activitySignature;
        if (currentAgyState) currentAgyState.lastBackgroundLogActivityAt = Date.now();
      }
      const swarmItemId = `${currentAgyLegTurnId}:agy-swarm`;
      const isDone = Boolean(snap.donePosted);
      if (currentAgyState) {
        if (!isDone) {
          currentAgyState.sawAsyncWaitInTurn = true;
          currentAgyState.activeAsyncWaits.set('agy-swarm', {
            toolId: swarmItemId, toolName: 'swarm', taskId: sid, stepNum: null, extraStallMs: 3_600_000,
          });
        } else {
          currentAgyState.activeAsyncWaits.delete('agy-swarm');
        }
      }
      const nextSig = `${isDone ? 'done' : 'live'}:${snap.renderSignature}`;
      if (nextSig === lastSwarmRenderSig && (!isDone || completedItemIds.has(swarmItemId))) return;
      lastSwarmRenderSig = nextSig;
      upsertItem({
        type: 'collabAgentToolCall', id: swarmItemId, tool: 'swarm',
        status: isDone ? 'completed' : 'inProgress',
        model: currentModel.fullModel, reasoningEffort: currentEffort,
        prompt: snap.title, receiverThreadIds: [], agentsStates: snap.agentsStates,
      }, isDone);
    };
    const pollAgyTranscript = () => {
      if (currentAgyState?.pendingBackgroundTasks?.size > 0) {
        for (const bg of currentAgyState.pendingBackgroundTasks.values()) {
          if (syncAgyBackgroundTaskLogSync(bg, itemsById, upsertItem)) {
            currentAgyState.lastBackgroundLogActivityAt = Date.now();
          }
        }
      }
      if (!agyTranscriptTailer) return transcriptPollChain;
      transcriptPollChain = transcriptPollChain.then(async () => {
        const snap = await agyTranscriptTailer.sync();
        if (snap.lastCompactionCheckpointStep > lastEmittedCompactionStepIdx) {
          lastEmittedCompactionStepIdx = snap.lastCompactionCheckpointStep;
          const compactId = `${currentAgyLegTurnId}:compact:${snap.lastCompactionCheckpointStep}`;
          const wasDone = completedItemIds.has(compactId);
          upsertItem({ type: 'contextCompaction', id: compactId }, true);
          if (!wasDone) emit('thread/compacted', {});
          if (!snap.activeWindowStep) {
            latestEmittedUsageSnapshot = null;
            runRecord.tokenUsageSnapshot = null;
            emit('thread/tokenUsage/updated', {
              tokenUsage: {
                last: null,
                total: null,
                modelContextWindow: null,
                estimated: false,
                engine: 'agy',
                cleared: true,
              },
            });
          }
        }
        if (snap.completedBackgroundTasks?.size > 0 && currentAgyState) {
          for (const doneTaskId of snap.completedBackgroundTasks.keys()) {
            clearAgyAsyncWaitsByTaskId(currentAgyState, doneTaskId);
          }
        }
        if (currentAgyState?.pendingBackgroundTasks?.size > 0 && snap.completedBackgroundTasks?.size > 0) {
          for (const bg of [...currentAgyState.pendingBackgroundTasks.values()]) {
            const matchCode = snap.completedBackgroundTasks.get(bg.taskId);
            if (matchCode !== undefined) {
              completeAgyPendingBackgroundTask(currentAgyState, bg, {
                itemsById,
                completedItemIds,
                upsertItem,
                exitCode: matchCode,
              });
            }
          }
        }
        if (snap.hasSteps && !this.resolveOfficialAgyContextWindow(currentModel.fullModel, currentEffort)) {
          await this.ensureOfficialAgyModelCatalog();
        }
        if (snap.activeWindowStep && snap.activeWindowStep.stepIndex > lastEmittedTranscriptStepIdx) {
          lastEmittedTranscriptStepIdx = snap.activeWindowStep.stepIndex;
          sawTranscriptStepInTurn = true;
          lastStepUsage = snap.activeWindowStep.usage;
          transcriptTurnDeltaTokens = Math.max(0, snap.cumulativeTokens - baselineTranscriptTotal);
          const isPureAgy = !ledgerBefore.dshSessionId && !this.#hasAnyCompanionSession(ledgerBefore) && !ledgerBefore.compactedSummary;
          const cumulativeTotal = isPureAgy
            ? snap.cumulativeTokens
            : (baseCumulativeTokens + transcriptTurnDeltaTokens);
          const snapshot = {
            last: {
              ...lastStepUsage,
              inputTokens: lastStepUsage.inputTokens,
              outputTokens: lastStepUsage.outputTokens,
              totalTokens: lastStepUsage.totalTokens,
            },
            total: {
              inputTokens: lastStepUsage.inputTokens,
              outputTokens: lastStepUsage.outputTokens,
              totalTokens: cumulativeTotal,
            },
            modelContextWindow: this.resolveOfficialAgyContextWindow(currentModel.fullModel, currentEffort),
            estimated: false,
            engine: 'agy',
            model: currentModel.fullModel,
          };
          latestEmittedUsageSnapshot = snapshot;
          runRecord.tokenUsageSnapshot = snapshot;
          emit('thread/tokenUsage/updated', { tokenUsage: snapshot });
        }
        await syncLiveAgySwarm();
      }).catch(() => {});
      return transcriptPollChain;
    };

    const computeTurnTotalTokens = () => {
      let stepSum = 0;
      for (const total of stepTotalsByKey.values()) stepSum += total;
      return Math.max(stepSum, summaryTotalTokens);
    };

    const emitLiveUsage = (rawUsage, stepKey, { isSummary = false, numTurns = 1, cleared = false, contextWindow = null, contextUsed = null, reportedModel = null, upstream = null } = {}) => {
      if (cleared) {
        lastStepUsage = null;
        latestEmittedUsageSnapshot = { cleared: true, modelContextWindow: null,
          engine: currentModel.platform === 'custom' ? 'custom' : currentModel.engine, model: currentModel.fullModel };
        runRecord.tokenUsageSnapshot = latestEmittedUsageSnapshot;
        emit('thread/tokenUsage/updated', { tokenUsage: latestEmittedUsageSnapshot });
        return;
      }
      if (currentModel.engine === 'agy' && contextUsed == null && (sawTranscriptStepInTurn || agyTranscriptTailer?.hasFile())) {
        return;
      }
      const normalized = normalizeExternalStepUsage(rawUsage, { engine: currentModel.engine });
      if (!normalized) return;
      if (upstream?.usage) {
        const official = upstream.usage;
        const reasoning = finiteNonNegInt(official.output_tokens_details?.reasoning_tokens
          ?? official.output_tokens_details?.thinking_tokens ?? official.completion_tokens_details?.reasoning_tokens ?? official.reasoning_tokens ?? official.thoughtsTokenCount);
        if (reasoning != null) normalized.reasoningOutputTokens = reasoning;
        const cache = finiteNonNegInt(official.cache_read_input_tokens ?? official.input_tokens_details?.cached_tokens
          ?? official.prompt_tokens_details?.cached_tokens ?? official.cachedContentTokenCount ?? official.prompt_cache_hit_tokens);
        if (cache != null) normalized.cachedInputTokens = cache;
      }
      if (isSummary) {
        summaryTotalTokens = Math.max(summaryTotalTokens, normalized.totalTokens);
        if (!lastStepUsage || Number(numTurns) <= 1) {
          lastStepUsage = normalized;
        }
      } else {
        lastStepUsage = normalized;
        if (stepKey) {
          stepTotalsByKey.set(stepKey, Math.max(stepTotalsByKey.get(stepKey) || 0, normalized.totalTokens));
        }
      }
      if (!lastStepUsage) return;
      const turnTotal = computeTurnTotalTokens() || lastStepUsage.totalTokens;
      const explicitWin = finiteNonNegInt(contextWindow);
      const effectiveReportedModel = typeof reportedModel === 'string' && reportedModel.trim()
        ? reportedModel.trim()
        : null;
      const officialWin = (explicitWin && explicitWin > 0)
        ? explicitWin
        : (currentModel.engine === 'agy'
          ? this.resolveOfficialAgyContextWindow(currentModel.fullModel, currentEffort)
          : (currentModel.platform === 'custom'
            ? this.resolveCustomContextWindow(currentModel.fullModel)
            : (currentModel.engine === 'dsh'
              ? this.resolveDshContextWindow(currentModel.fullModel)
              : null)));
      const snapshot = {
        last: {
          ...lastStepUsage,
          inputTokens: finiteNonNegInt(contextUsed) ?? lastStepUsage.inputTokens,
          outputTokens: lastStepUsage.outputTokens,
          totalTokens: lastStepUsage.totalTokens,
        },
        total: {
          inputTokens: lastStepUsage.inputTokens,
          outputTokens: lastStepUsage.outputTokens,
          totalTokens: baseCumulativeTokens + turnTotal,
        },
        modelContextWindow: officialWin,
        estimated: false,
        engine: currentModel.platform === 'custom' ? 'custom' : currentModel.engine,
        model: currentModel.fullModel,
        ...(effectiveReportedModel && effectiveReportedModel !== currentModel.fullModel ? { reportedModel: effectiveReportedModel } : {}),
      };
      if (currentModel.engine === 'dsh') {
        snapshot.cumulativeVerified = baseCumulativeTokens === 0 || ledgerBefore.lastTokenUsage?.cumulativeVerified === true;
        snapshot.nativeUsage = rawUsage;
        if (upstream) snapshot.upstream = upstream;
      }
      latestEmittedUsageSnapshot = snapshot;
      runRecord.tokenUsageSnapshot = snapshot;
      emit('thread/tokenUsage/updated', { tokenUsage: snapshot });
    };

    const baseEnv = { ...this.#buildCleanOAuthEnv(), ...runRecord.sharedMcpLease?.env };
    const postResultGraceMs = finitePosInt(this.env.CWEB_EXTERNAL_POST_RESULT_GRACE_MS, 4_000);
    const toolStallMs = finitePosInt(this.env.CWEB_EXTERNAL_TOOL_STALL_MS, 900_000);
    const maxStallRecoveries = finiteNonNegInt(this.env.CWEB_EXTERNAL_STALL_RETRIES) ?? 4;
    const maxTotalStallRecoveries = Math.max(maxStallRecoveries, 12);

    let turnStatus = 'completed';
    let turnError = null;
    let stderrText = '';
    let transcriptPollTimer = null;
    let exitSignal = null;
    let currentPrompt = combinedPrompt;
    let currentAttachedFiles = initialAttachedFiles.length ? initialAttachedFiles : initialImageFiles;
    let currentImageFiles = initialImageFiles;
    let stallRecoveryCount = 0;
    let totalStallRecoveries = 0;
    let initializationRetries = 0;
    let exhaustedStallRetries = false;
    let forcedPostResultExit = false;

    for (let legIndex = 0; ; legIndex += 1) {
      currentLegSteered = false;
      forcedPostResultExit = false;
      turnStatus = 'completed';
      turnError = null;
      stderrText = '';
      exitSignal = null;
      const legTurnId = legIndex === 0 ? turnId : `${turnId}:s${legIndex}`;
      const hasResumableSession = Boolean(
        runRecord.sessionId
        || newSessionId
        || ledgerBefore.agySessionId
        || ledgerBefore.dshSessionId
      );
      const streamStallMs = resolveExternalStreamStallMs({
        envStallMs: this.env.CWEB_EXTERNAL_STREAM_STALL_MS,
        effort: currentEffort,
        hasResumableSession,
        model: currentModel.fullModel,
      });
      const agyState = createAgyLegStreamState();
      currentAgyState = agyState;
      currentAgyLegTurnId = legTurnId;
      let sawTerminalEvent = false;
      let postResultTimer = null;
      let postResultKillTimer = null;
      let legStalled = false;
      let stallWatchdogTimer = null;
      let stallKillTimer = null;
      let lastActivityAt = Date.now();
      let lastTranscriptBytes = agyTranscriptTailer?.getByteOffset?.() || 0;
      let lastCpuTicks = 0;
      let legCompletedSteps = 0;
      let nativeRetriesExhausted = false;
      let progressBudgetExhausted = false;
      let initializationTimedOut = false;
      let legPromptSubmitted = true;
      let unconfirmedDshQuery = false;
      const countCompletedToolItems = () => {
        let count = 0;
        for (const it of itemsById.values()) {
          if ((it.type === 'commandExecution' || TOOL_ITEM_TYPES.has(it.type)) && completedItemIds.has(it.id)) {
            count += 1;
          }
        }
        return count;
      };
      const completedToolsBeforeLeg = countCompletedToolItems();

      if (currentModel.engine === 'dsh') {
        const dshOutcome = await this.#runDshLeg({
          threadId,
          turnId,
          legTurnId,
          currentModel,
          binary,
          cwd,
          currentEffort,
          currentPrompt,
          currentAttachedFiles,
          currentImageFiles,
          ledgerBefore,
          autonomous,
          collectionScope,
          baseEnv,
          mode,
          outputSchema,
          systemPromptAppend,
          sandboxReadOnly,
          stateDir,
          runRecord,
          itemsById,
          completedItemIds,
          upsertItem,
          emit,
          onSession: (sid) => {
            if (sid) {
              newSessionId = sid;
              runRecord.sessionId = sid;
              checkpoint();
            }
          },
          onUsage: (usage, stepKey, meta = {}) => {
            emitLiveUsage(usage, `${legTurnId}:${stepKey || 'step'}`, meta);
          },
          setChild: (c) => {
            // The DSH leg has reaped its owned process before releasing it.
            // Timers belong to that child, not to the whole Web turn: otherwise
            // a second steer sees the first timer and never stops the new leg.
            if (currentChild !== c) {
              clearTimeout(steerPivotTimer);
              clearTimeout(steerKillTimer);
              steerPivotTimer = null;
              steerKillTimer = null;
            }
            currentChild = c;
            runRecord.child = c;
          },
          isSteered: () => currentLegSteered,
          hasPendingSteers: () => pendingSteers.length > 0,
          scheduleSteerPivot,
          hasInProgressToolItem,
          streamStallMs,
          toolStallMs,
          postResultGraceMs,
        });
        nativeRetriesExhausted = Boolean(dshOutcome.nativeRetriesExhausted);
        progressBudgetExhausted = Boolean(dshOutcome.progressBudgetExhausted);
        initializationTimedOut = Boolean(dshOutcome.initializationTimedOut);
        legPromptSubmitted = Boolean(dshOutcome.userPromptSubmitted);
        unconfirmedDshQuery = legPromptSubmitted && !dshOutcome.userPromptAccepted;
        turnStatus = dshOutcome.turnStatus;
        turnError = dshOutcome.turnError;
        legStalled = dshOutcome.legStalled;
        exitSignal = dshOutcome.exitSignal;
        legCompletedSteps = Math.max(
          Number(dshOutcome.completedSteps) || 0,
          countCompletedToolItems() - completedToolsBeforeLeg,
        );
      } else if (legIndex === 0 && initialTurn.isLocalOnly) {
        legPromptSubmitted = false;
        const rawCmdText = extractUserItemText(userItem).trim();
        const sid = newSessionId || runRecord.sessionId || ledgerBefore.agySessionId;
        const snap = sid ? await this.readAgySwarmSnapshot(sid, { collectionScope }) : null;
        if (snap && Object.keys(snap.agentsStates).length > 0) await syncLiveAgySwarm();
        const msgId = `${legTurnId}:message`;
        const replyText = snap
          ? snap.markdown
          : (/^\/swarm\s*$/i.test(rawCmdText)
            ? '请直接在 `/swarm` 后附上要并行拆解的任务，例如：\n`/swarm 并行重构 auth 与 billing 模块并安排 verifier 跑全量测试`'
            : '当前会话尚未创建 Swarm 看板。请先发送 `/swarm <任务描述>` 启动多 Agent 协同团队。');
        const msgItem = { type: 'agentMessage', id: msgId, text: replyText, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null };
        upsertItem(msgItem, false);
        emit('item/agentMessage/delta', { itemId: msgId, delta: replyText });
        upsertItem(msgItem, true);
      } else if (isCompanionEngine(currentModel.engine)) {
        const compOutcome = await this.#runCompanionLeg({
          cwd,
          currentAttachedFiles,
          threadId,
          turnId,
          legTurnId,
          currentModel,
          currentPrompt,
          ledgerBefore,
          runRecord,
          upsertItem,
          emit,
          setNewSessionId: (sid) => {
            if (!sid) return;
            newSessionId = sid;
            runRecord.sessionId = sid;
            checkpoint();
          },
          setCurrentCancelAcpPrompt: (fn) => {
            currentCancelAcpPrompt = fn;
          },
        });
        legPromptSubmitted = Boolean(compOutcome.userPromptSubmitted);
        turnStatus = compOutcome.turnStatus;
        turnError = compOutcome.turnError;
        legStalled = Boolean(compOutcome.legStalled);
        exitSignal = null;
        legCompletedSteps = Number(compOutcome.completedSteps) || 0;
      } else if (currentModel.engine === 'agy' && this.#shouldUseAgyAcp({ outputSchema })) {
        const acpOutcome = await this.#runAgyAcpLeg({
          threadId,
          turnId,
          legTurnId,
          stateDir,
          binary,
          cwd,
          currentModel,
          currentEffort,
          currentPrompt,
          userSlashCommand: extractUserItemText(userItem).trimStart().startsWith('/'),
          currentAttachedFiles,
          currentImageFiles,
          ledgerBefore,
          autonomous,
          collectionScope,
          baseEnv,
          mode,
          systemPromptAppend,
          sandboxReadOnly,
          runRecord,
          itemsById,
          completedItemIds,
          upsertItem,
          emit,
          emitLiveUsage,
          agyState,
          agyTranscriptTailer,
          pollAgyTranscript,
          syncLiveAgySwarm,
          streamStallMs,
          toolStallMs,
          isSteered: () => currentLegSteered,
          hasPendingSteers: () => pendingSteers.length > 0,
          scheduleSteerPivot,
          hasInProgressToolItem,
          setNewSessionId: (sid) => {
            if (!sid) return;
            newSessionId = sid;
            runRecord.sessionId = sid;
            checkpoint();
            if (agyTranscriptTailer) void pollAgyTranscript();
          },
          setCurrentCancelAcpPrompt: (fn) => {
            currentCancelAcpPrompt = fn;
          },
          rebuildPromptAfterSessionReset: legIndex === 0 ? rebuildPromptAfterSessionReset : null,
        });
        initializationTimedOut = Boolean(acpOutcome.initializationTimedOut);
        legPromptSubmitted = Boolean(acpOutcome.userPromptSubmitted);
        turnStatus = acpOutcome.turnStatus;
        turnError = acpOutcome.turnError;
        legStalled = acpOutcome.legStalled;
        exitSignal = acpOutcome.exitSignal;
        legCompletedSteps = Math.max(
          Number(acpOutcome.completedSteps) || 0,
          countCompletedToolItems() - completedToolsBeforeLeg,
        );
      } else {
        const { command, args, spawnEnv } = await this.#buildProcessSpec({
          parsedModel: currentModel,
          binary,
          cwd,
          effort: currentEffort,
          combinedPrompt: currentPrompt,
          attachedFiles: currentAttachedFiles,
          imageFiles: currentImageFiles,
          ledger: ledgerBefore,
          autonomous,
          collectionScope,
          baseEnv,
          mode,
          outputSchema,
          systemPromptAppend,
          sandboxReadOnly,
        });

        try {
          if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) throw new Error('任务已停止');
          const child = spawn(command, args, {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: spawnEnv,
          });
          currentChild = child;
          runRecord.child = child;
          lastActivityAt = Date.now();
          lastCpuTicks = inspectChildTreeActivity(child.pid).totalCpuTicks;
          if (pendingSteers.length > 0) {
            scheduleSteerPivot();
          }
          if (agyTranscriptTailer) {
            transcriptPollTimer = setInterval(() => {
              void pollAgyTranscript();
            }, 350);
            transcriptPollTimer.unref?.();
          }

          const armPostResultExitTimer = () => {
            if (sawTerminalEvent) return;
            sawTerminalEvent = true;
            if (stallWatchdogTimer) {
              clearInterval(stallWatchdogTimer);
              stallWatchdogTimer = null;
            }
            postResultTimer = setTimeout(() => {
              postResultTimer = null;
              if (child.exitCode === null && child.signalCode === null) {
                forcedPostResultExit = true;
                postResultKillTimer = terminateChildProcessTree(child, { graceMs: 800 });
              }
            }, postResultGraceMs);
            postResultTimer.unref?.();
          };

          const watchdogIntervalMs = Math.min(5_000, Math.max(40, Math.floor(Math.min(streamStallMs, toolStallMs) / 4)));
          stallWatchdogTimer = setInterval(() => {
            if (
              sawTerminalEvent
              || legStalled
              || currentLegSteered
              || runRecord.interrupted
              || this.shuttingDown
              || runRecord.shuttingDown
              || child.exitCode !== null
              || child.signalCode !== null
            ) {
              return;
            }
            const now = Date.now();
            if (agyTranscriptTailer) {
              const curBytes = agyTranscriptTailer.getByteOffset?.() || 0;
              if (curBytes > lastTranscriptBytes) {
                lastTranscriptBytes = curBytes;
                lastActivityAt = now;
              }
            }
            if (agyState.lastBackgroundLogActivityAt > lastActivityAt) {
              lastActivityAt = agyState.lastBackgroundLogActivityAt;
            }
            const procActivity = inspectChildTreeActivity(child.pid);
            if (procActivity.totalCpuTicks - lastCpuTicks >= 25) {
              lastCpuTicks = procActivity.totalCpuTicks;
              lastActivityAt = now;
            } else if (procActivity.totalCpuTicks > lastCpuTicks) {
              lastCpuTicks = procActivity.totalCpuTicks;
            }
            const effectiveStallMs = computeAgyEffectiveStallMs(agyState, {
              procActivity,
              hasActiveToolItem: hasInProgressToolItem(),
              streamStallMs,
              toolStallMs,
              now,
            });
            if (now - lastActivityAt >= effectiveStallMs) {
              legStalled = true;
              stallKillTimer = terminateChildProcessTree(child, { graceMs: 1200 });
            }
          }, watchdogIntervalMs);
          stallWatchdogTimer.unref?.();

          let stdoutBuffer = '';
          const decoder = new StringDecoder('utf8');
          const handleLine = (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let event;
            try {
              event = JSON.parse(trimmed);
            } catch {
              if (currentLegSteered) return;
              if (agyState.needNewMessageSeg || !agyState.activeMessageId) {
                const segIdx = agyState.activeMessageId || agyState.needNewMessageSeg ? (agyState.messageSegIndex + 1) : 0;
                agyState.messageSegIndex = segIdx;
                agyState.activeMessageId = segIdx === 0 ? `${legTurnId}:message` : `${legTurnId}:message:${segIdx}`;
                agyState.needNewMessageSeg = false;
              }
              const msgId = agyState.activeMessageId;
              const existing = itemsById.get(msgId) || {
                type: 'agentMessage',
                id: msgId,
                text: '',
                phase: null,
                memoryCitation: null,
                delivery: null,
                questions: null,
              };
              const delta = `${existing.text ? '\n' : ''}${trimmed}`;
              existing.text += delta;
              upsertItem(existing, false);
              emit('item/agentMessage/delta', { itemId: msgId, delta });
              return;
            }

            const onSession = (sid) => {
              if (sid) {
                newSessionId = sid;
                runRecord.sessionId = sid;
                checkpoint();
                if (agyTranscriptTailer) void pollAgyTranscript();
              }
            };
            const onUsage = (usage, stepKey, meta = {}) => {
              emitLiveUsage(usage, `${legTurnId}:${stepKey || 'step'}`, meta);
            };

            if (currentLegSteered) {
              const sid = event?.sessionId || event?.conversation_id || event?.conversationId || event?.session_id || event?.cascade_id || event?.cascadeId || event?.result?.conversation_id || event?.result?.conversationId;
              if (typeof sid === 'string' && sid) onSession(sid);
              return;
            }

            this.#handleAgyEvent({
              event,
              turnId: legTurnId,
              cwd,
              itemsById,
              completedItemIds,
              upsertItem,
              emit,
              onSession,
              onUsage,
              agyState,
              onFailed: (err) => {
                turnStatus = 'failed';
                turnError = { ...err, message: agyFailureMessage(turnError?.message, err?.message, stderrText) };
              },
              onRecovered: () => {
                if (turnStatus === 'failed') {
                  turnStatus = 'completed';
                  turnError = null;
                }
              },
            });
            if (agyState.sawTerminalResult) {
              armPostResultExitTimer();
            }
            if (agyTranscriptTailer) void pollAgyTranscript();
          };

          child.stdout.on('data', (chunk) => {
            lastActivityAt = Date.now();
            stdoutBuffer += decoder.write(chunk);
            for (;;) {
              const nl = stdoutBuffer.indexOf('\n');
              if (nl < 0) break;
              const line = stdoutBuffer.slice(0, nl);
              stdoutBuffer = stdoutBuffer.slice(nl + 1);
              handleLine(line);
            }
          });

          child.stderr.on('data', (chunk) => {
            lastActivityAt = Date.now();
            stderrText = (stderrText + chunk.toString('utf8')).slice(-16384);
          });

          const closeOutcome = await new Promise((resolve, reject) => {
            let settled = false;
            let exitDrainTimer = null;
            const finish = (outcome) => {
              if (settled) return;
              settled = true;
              if (exitDrainTimer) clearTimeout(exitDrainTimer);
              resolve(outcome);
            };
            child.once('error', (err) => {
              if (settled) return;
              settled = true;
              if (exitDrainTimer) clearTimeout(exitDrainTimer);
              reject(err);
            });
            child.once('close', (code, signal) => finish({ code, signal }));
            child.once('exit', (code, signal) => {
              if (settled) return;
              exitDrainTimer = setTimeout(() => {
                try { child.stdout?.destroy(); } catch {}
                try { child.stderr?.destroy(); } catch {}
                finish({ code, signal });
              }, 300);
              exitDrainTimer.unref?.();
            });
          });
          const exitCode = closeOutcome.code;
          exitSignal = closeOutcome.signal || null;

          stdoutBuffer += decoder.end();
          if (stdoutBuffer.trim()) {
            handleLine(stdoutBuffer);
          }
          if (agyTranscriptTailer) {
            await pollAgyTranscript();
            await syncLiveAgySwarm().catch(() => {});
          }

          if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
            turnStatus = 'interrupted';
          } else if (
            !currentLegSteered
            && !legStalled
            && !forcedPostResultExit
            && pendingSteers.length === 0
            && exitCode !== 0
            && turnStatus === 'completed'
          ) {
            turnStatus = 'failed';
            turnError = {
              message: currentModel.engine === 'agy'
                ? agyFailureMessage('', '', stderrText)
                : stderrText.trim() || `${currentModel.engine} exited with ${exitSignal ? `signal ${exitSignal}` : `code ${exitCode}`}`,
            };
          }
          if (currentModel.engine === 'agy' && turnStatus === 'failed') {
            turnError = { ...turnError, message: agyFailureMessage(turnError?.message, '', stderrText) };
          }
        } catch (error) {
          if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
            turnStatus = 'interrupted';
          } else if (!currentLegSteered && !legStalled && pendingSteers.length === 0) {
            turnStatus = 'failed';
            turnError = { message: error.message || String(error) };
          }
        } finally {
          if (transcriptPollTimer) {
            clearInterval(transcriptPollTimer);
            transcriptPollTimer = null;
          }
          if (postResultTimer) {
            clearTimeout(postResultTimer);
            postResultTimer = null;
          }
          if (postResultKillTimer) {
            clearTimeout(postResultKillTimer);
            postResultKillTimer = null;
          }
          if (stallWatchdogTimer) {
            clearInterval(stallWatchdogTimer);
            stallWatchdogTimer = null;
          }
          if (stallKillTimer) {
            clearTimeout(stallKillTimer);
            stallKillTimer = null;
          }
          if (steerPivotTimer) {
            clearTimeout(steerPivotTimer);
            steerPivotTimer = null;
          }
          if (steerKillTimer) {
            clearTimeout(steerKillTimer);
            steerKillTimer = null;
          }
          currentChild = null;
          runRecord.child = null;
        }
      }

      if (currentModel.engine !== 'dsh') {
        legCompletedSteps = Math.max(legCompletedSteps, countCompletedToolItems() - completedToolsBeforeLeg);
      }

      if (legPromptSubmitted && !unconfirmedDshQuery && runRecord.pendingSync) runRecord.handoffSubmitted = true;
      // initialize has not resumed a session or submitted the user's message.
      // Retry only that known-safe boundary, retaining the exact prompt/images.
      // Never turn a query/resume timeout into an automatic duplicate submission.
      if (initializationTimedOut && initializationRetries < 1
        && pendingSteers.length === 0 && !currentLegSteered
        && !runRecord.interrupted && !this.shuttingDown && !runRecord.shuttingDown) {
        initializationRetries += 1;
        runRecord.dshInitializationRetryPending = true;
        emit('turn/progress', { progress: { kind: 'retry', code: 'INITIALIZE', retry: initializationRetries, maxRetries: 1 } });
        continue;
      }

      const rawTurnErrMsg = String(turnError?.message || '').trim();
      const isTransientDshTransportError = !legStalled
        && currentModel.engine === 'dsh'
        && turnStatus === 'failed'
        && /^Connection error\.?$|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|premature close|other side closed|\b(?:502|503|504)\b|Bad Gateway|Service Unavailable|Gateway Timeout|stream idle timeout/i.test(rawTurnErrMsg);
      const isTransientDshRateLimitError = !legStalled
        && !isTransientDshTransportError
        && currentModel.engine === 'dsh'
        && turnStatus === 'failed'
        && /\b429\b|Resource exhausted|RESOURCE_EXHAUSTED|Too Many Requests/i.test(rawTurnErrMsg)
        && !/insufficient_quota|billing_not_active|account_deactivated/i.test(rawTurnErrMsg);

      if (
        (legStalled || isTransientDshTransportError || isTransientDshRateLimitError)
        && !unconfirmedDshQuery
        && !nativeRetriesExhausted
        && !progressBudgetExhausted
        && pendingSteers.length === 0
        && !currentLegSteered
        && !runRecord.interrupted
        && !this.shuttingDown
        && !runRecord.shuttingDown
      ) {
        if (stallRecoveryCount > 0 && legCompletedSteps >= 2 && totalStallRecoveries < maxTotalStallRecoveries) {
          stallRecoveryCount = 0;
        }
        if (stallRecoveryCount < maxStallRecoveries && totalStallRecoveries < maxTotalStallRecoveries) {
          stallRecoveryCount += 1;
          totalStallRecoveries += 1;
          if (isTransientDshTransportError || isTransientDshRateLimitError || (legStalled && currentModel.platform === 'custom')) {
            await this.#waitForCustomUpstreamRecovery(currentModel, {
              isTransportError: isTransientDshTransportError,
              isRateLimitError: isTransientDshRateLimitError,
              runRecord,
              hasPendingSteers: () => pendingSteers.length > 0,
            });
            if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) break;
          }
          for (const item of items) {
            if (completedItemIds.has(item.id)) continue;
            if (item.type === 'collabAgentToolCall') {
              upsertItem(terminalExternalCollabItem(item, 'failed'), true);
            } else if (item.type === 'agentMessage') {
              item.phase = 'commentary';
              upsertItem(item, true);
            } else if (item.type === 'reasoning') {
              upsertItem(item, true);
            } else if (item.type === 'commandExecution' && item.status === 'inProgress') {
              item.status = 'failed';
              if (item.exitCode === null) item.exitCode = 124;
              upsertItem(item, true);
            } else if (TOOL_ITEM_TYPES.has(item.type) && item.status === 'inProgress') {
              item.status = 'failed';
              upsertItem(item, true);
            } else {
              completedItemIds.add(item.id);
              emit('item/completed', { item });
            }
          }
          const sKey = this.#sessionKeyForEngine(currentModel.engine);
          if (newSessionId) {
            ledgerBefore[sKey] = newSessionId;
          }
          const hasResumableSession = Boolean(ledgerBefore[sKey]);
          if (currentModel.engine === 'dsh' && !legPromptSubmitted) {
            // A setup failure left this leg's prompt, steering and images unsent.
            continue;
          }
          if (hasResumableSession) {
            currentPrompt = isTransientDshRateLimitError
              ? '上游临时限流冷却已恢复，请检查刚才已完成的步骤并直接继续完成剩余任务，不要重复已完成的修改。'
              : '上游流响应超时已自动重连，请检查刚才已完成的步骤并直接继续完成剩余任务，不要重复已完成的修改。';
            currentAttachedFiles = [];
            currentImageFiles = [];
          } else {
            currentPrompt = combinedPrompt;
            currentAttachedFiles = initialAttachedFiles.length ? initialAttachedFiles : initialImageFiles;
            currentImageFiles = initialImageFiles;
          }
          continue;
        }
        if (legStalled) {
          exhaustedStallRetries = true;
          for (const item of items) {
            if (!completedItemIds.has(item.id) && item.type === 'agentMessage') {
              item.phase = 'commentary';
              upsertItem(item, true);
            }
          }
          turnStatus = 'failed';
          turnError = {
            message: `${currentModel.engine} upstream stream stalled with no activity${totalStallRecoveries > 0 ? ` (after ${totalStallRecoveries} auto-retry attempts)` : ''}`,
          };
        } else if ((isTransientDshTransportError || isTransientDshRateLimitError) && totalStallRecoveries > 0) {
          exhaustedStallRetries = true;
          turnError = {
            ...turnError,
            message: `${turnError?.message || 'Connection error.'} (after ${totalStallRecoveries} auto-retry attempts)`,
          };
        }
      }

      if (pendingSteers.length > 0 && !runRecord.interrupted && !this.shuttingDown && !runRecord.shuttingDown) {
        for (const item of items) {
          if (completedItemIds.has(item.id)) continue;
          if (item.type === 'collabAgentToolCall') {
            upsertItem(terminalExternalCollabItem(item, 'interrupted'), true);
            continue;
          }
          if (item.type === 'agentMessage') {
            item.phase = 'commentary';
            upsertItem(item, true);
            continue;
          }
          if (item.type === 'commandExecution' && item.status === 'inProgress') {
            // No tool result arrived before the steering pivot killed the leg.
            // Never turn an unknown execution outcome into a successful exit.
            item.status = 'failed';
          } else if (TOOL_ITEM_TYPES.has(item.type) && item.status === 'inProgress') {
            item.status = 'failed';
            item.error = { message: 'Interrupted to apply the user’s new direction; completion was not confirmed.' };
          }
          completedItemIds.add(item.id);
          emit('item/completed', { item });
        }
        const sKey = this.#sessionKeyForEngine(currentModel.engine);
        if (newSessionId) {
          ledgerBefore[sKey] = newSessionId;
        }
        const batch = pendingSteers.splice(0, pendingSteers.length);
        const batchIds = new Set(batch.map((b) => b.steerUserItem.id));
        const priorUserTexts = items
          .filter((i) => i.type === 'userMessage' && !batchIds.has(i.id))
          .map((i) => extractUserItemText(i))
          .filter(Boolean);
        const priorAgentNotes = [];
        for (const it of items) {
          if (it.type === 'commandExecution' && it.command) {
            priorAgentNotes.push(`已执行命令: ${it.command}`);
          } else if (it.type === 'agentMessage' && it.text?.trim()) {
            priorAgentNotes.push(`前序输出: ${it.text.trim().slice(0, 600)}`);
          }
        }
        const nextAttachedFiles = legPromptSubmitted ? [] : [...currentAttachedFiles];
        const nextImages = legPromptSubmitted ? [] : [...currentImageFiles];
        const nextPromptParts = [];
        for (let i = 0; i < batch.length; i += 1) {
          const steer = batch[i];
          const candModel = parseExternalModel(steer.effectiveModel);
          if (candModel && candModel.engine === currentModel.engine) {
            currentModel = candModel;
            initialTurn.model = candModel.fullModel;
          }
          if (steer.effectiveEffort) {
            currentEffort = currentModel.platform === 'custom'
              ? await this.prepareCustomModelRun(currentModel, steer.effectiveEffort) : steer.effectiveEffort;
            initialTurn.effort = currentEffort;
          }
          const rawSteerText = extractUserItemText(steer.steerUserItem);
          const { files: steerFiles, imageFiles: steerImageFiles, materializedPaths } = await materializeInputAttachments(
            steer.cleanSteerInput,
            rawSteerText,
            stateDir,
            `${turnId}-s${legIndex + 1}-${i + 1}`,
            isCompanionEngine(currentModel.engine) ? { cwd, trustedFiles: runRecord.trustedMediaFiles, mounts: loadForbiddenMounts() } : null,
          );
          if (steerFiles.length) nextAttachedFiles.push(...steerFiles);
          if (steerImageFiles.length) nextImages.push(...steerImageFiles);
          let partText = rawSteerText;
          if (currentModel.engine === 'agy' && !this.#shouldUseAgyAcp({ outputSchema }) && materializedPaths.length) {
            partText = `${partText ? `${partText}\n\n` : ''}附件已保存到本地，请读取以下路径：\n${materializedPaths.map((p) => `- ${p}`).join('\n')}`;
          }
          if (partText) nextPromptParts.push(partText);
        }
        const hasResumableSession = Boolean(ledgerBefore[sKey]);
        const joinedSteerPrompt = nextPromptParts.join('\n\n');
        if (!legPromptSubmitted && currentPrompt) {
          // initialize creates a resumable session before the user query. A
          // pivot in that interval must carry the still-unsent original input
          // (and its images), not mistake an empty session for delivery.
          currentPrompt = `${currentPrompt}\n\n${joinedSteerPrompt}`.trim();
        } else if (!hasResumableSession && priorUserTexts.length) {
          const contextHeader = `[当前轮次前序指令：${priorUserTexts.join(' / ')}${priorAgentNotes.length ? `\n当前轮次已完成步骤：${priorAgentNotes.join('；')}` : ''}]`;
          currentPrompt = `${contextHeader}\n\n${joinedSteerPrompt}`.trim();
        } else {
          currentPrompt = joinedSteerPrompt;
        }
        currentAttachedFiles = nextAttachedFiles;
        currentImageFiles = nextImages;
        continue;
      }

      break;
    }
    runRecord.acceptSteer = null;

    const isServiceShutdown = Boolean(this.shuttingDown || runRecord.shuttingDown);
    const isExternalSignalKill = !runRecord.userInterrupted
      && !forcedPostResultExit
      && !exhaustedStallRetries
      && (exitSignal === 'SIGTERM' || exitSignal === 'SIGINT');
    const hadAssistantWork = items.some((item) => item.type !== 'userMessage');

    for (const item of items) {
      const settledCollab = terminalExternalCollabItem(item, turnStatus);
      if (settledCollab !== item) Object.assign(item, settledCollab);
      if (completedItemIds.has(item.id)) {
        if (settledCollab !== item && !isServiceShutdown) emit('item/completed', { item });
        continue;
      }
      if (item.type === 'commandExecution' && item.status === 'inProgress') {
        item.status = turnStatus === 'completed' ? 'completed' : 'failed';
        if (item.exitCode === null) item.exitCode = item.status === 'completed' ? 0 : 1;
      } else if (['mcpToolCall', 'dynamicToolCall', 'fileChange', 'webSearch'].includes(item.type) && item.status === 'inProgress') {
        item.status = turnStatus === 'completed' ? 'completed' : 'failed';
      }
      completedItemIds.add(item.id);
      if (!isServiceShutdown) {
        emit('item/completed', { item });
      }
    }

    if (
      !isServiceShutdown
      && turnStatus === 'failed'
      && turnError?.message
      && !items.some((item) => item.type === 'agentMessage' && item.phase !== 'commentary' && item.text?.trim())
    ) {
      const errMsgItem = {
        type: 'agentMessage',
        id: `${turnId}:error-message`,
        text: `Error (${parsedModel.fullModel}): ${turnError.message}`,
        phase: 'final_answer',
        memoryCitation: null,
        delivery: null,
        questions: null,
      };
      upsertItem(errMsgItem, true);
    }

    if (checkpointTimer) clearTimeout(checkpointTimer);
    await checkpointWrite;
    const agySid = newSessionId || runRecord.sessionId || ledgerBefore.agySessionId;
    const acpUsage = currentModel.engine === 'agy' && turnStatus === 'completed' && !isServiceShutdown && !initialTurn.isLocalOnly
      ? await this.#readAgyUsage(this.runKey(threadId, stateDir), agySid) : null;
    if (acpUsage) {
      latestEmittedUsageSnapshot = agyUsageSnapshot(acpUsage, currentModel.fullModel, agySid);
      runRecord.tokenUsageSnapshot = latestEmittedUsageSnapshot;
      emit('thread/tokenUsage/updated', { tokenUsage: latestEmittedUsageSnapshot, agyQuota: acpUsage.quota });
    }
    const completedAt = Math.floor(Date.now() / 1000);
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const directUserText = extractUserItemText(userItem);
    const directInput = Array.isArray(userItem?.content) ? userItem.content : [];
    const directClientMsgId = String(initialTurn?.clientUserMessageId || `resume-${turnId}`);
    const canAutoResumeDirectTurn = !runRecord.fromQueueEntry
      && !runRecord.isAuthFlowTurn
      && !runRecord.userInterrupted
      && !runRecord.preemptingForQueue
      && Boolean(directUserText || directInput.length);
    const shutdownResumeText = '服务重启中断了上一轮执行，请检查当前状态并继续完成未完成的任务。';
    const shutdownResumeEntry = runRecord.fromQueueEntry
      ? { ...runRecord.fromQueueEntry }
      : (canAutoResumeDirectTurn
          ? (hadAssistantWork
              ? {
                  id: `resume-${turnId}`,
                  clientUserMessageId: `resume-${turnId}`,
                  text: shutdownResumeText,
                  input: [{ type: 'text', text: shutdownResumeText }],
                  attachmentsCount: 0,
                  model: parsedModel.fullModel,
                  effort: String(effort || ''),
                  queuedAt: Date.now(),
                }
              : {
                  id: directClientMsgId,
                  clientUserMessageId: directClientMsgId,
                  text: directUserText,
                  input: directInput.length ? directInput : [{ type: 'text', text: directUserText }],
                  attachmentsCount: 0,
                  model: parsedModel.fullModel,
                  effort: String(effort || ''),
                  queuedAt: startedAtMs,
                })
          : null);
    if (isServiceShutdown && turnStatus !== 'completed' && shutdownResumeEntry && hadAssistantWork) {
      turnError = { message: '服务重启，已自动放回待发队列并将继续执行。' };
    }
    const finalTurn = {
      ...initialTurn,
      ...(currentModel.engine === 'agy' && runRecord.agyMessageId && runRecord.agyMessageSessionId === agySid
        ? { agyMessageId: runRecord.agyMessageId, agySessionId: agySid } : {}),
      ...(acpUsage ? { agyUsage: latestEmittedUsageSnapshot } : {}),
      items,
      itemsView: 'full',
      ...(Array.isArray(runRecord.planChecklist) && runRecord.planChecklist.length ? { planChecklist: runRecord.planChecklist } : {}),
      status: turnStatus,
      error: turnError,
      startedAt,
      completedAt,
      durationMs,
    };

    if (runRecord.rebuildingHandoff && turnStatus === 'failed' && !hadAssistantWork) finalTurn.handoffNotAccepted = true;
    runRecord.snapshot = finalTurn;
    await this.updateLedger(threadId, stateDir, (latestLedger) => {
      if (newSessionId) {
        const sKey = this.#sessionKeyForEngine(parsedModel.engine);
        latestLedger[sKey] = newSessionId;
      }
      if (turnStatus === 'completed' && runRecord.pendingSync && runRecord.handoffSubmitted) {
        const { nextSyncedCount, seededCompact, position } = runRecord.pendingSync;
        latestLedger.handoffPositions[parsedModel.engine] = {
          ...position, externalId: turnId, count: nextSyncedCount,
          sessionId: latestLedger[this.#sessionKeyForEngine(parsedModel.engine)],
        };
        const countKey = this.#syncedCountKeyForEngine(parsedModel.engine);
        const compactKey = this.#seededCompactKeyForEngine(parsedModel.engine);
        latestLedger[countKey] = nextSyncedCount;
        if (seededCompact) latestLedger[compactKey] = true;
      }

      if (acpUsage && !latestLedger.dshSessionId && !this.#hasAnyCompanionSession(latestLedger)) {
        latestLedger.estimatedInputTokens = acpUsage.used;
        latestLedger.cumulativeTotalTokens = acpUsage.total.totalTokens;
      } else if (parsedModel.engine === 'agy' && sawTranscriptStepInTurn && lastStepUsage) {
        latestLedger.estimatedInputTokens = lastStepUsage.inputTokens;
        const isPureAgy = !latestLedger.dshSessionId && !this.#hasAnyCompanionSession(latestLedger) && !latestLedger.compactedSummary;
        latestLedger.cumulativeTotalTokens = isPureAgy
          ? (latestEmittedUsageSnapshot?.total?.totalTokens ?? (baseCumulativeTokens + transcriptTurnDeltaTokens))
          : (baseCumulativeTokens + transcriptTurnDeltaTokens);
      } else if (lastStepUsage) {
        const turnTotal = computeTurnTotalTokens() || lastStepUsage.totalTokens;
        latestLedger.estimatedInputTokens = lastStepUsage.inputTokens;
        latestLedger.cumulativeTotalTokens = baseCumulativeTokens + turnTotal;
      } else if (!(isServiceShutdown && turnStatus !== 'completed' && !hadAssistantWork)) {
        const promptTokens = estimateTokensFromText(combinedPrompt);
        const outputText = items
          .filter((i) => i.type === 'agentMessage' || i.type === 'reasoning')
          .map((i) => i.text || (Array.isArray(i.summary) ? i.summary.join('\n') : ''))
          .join('\n');
        const outputTokens = estimateTokensFromText(outputText);
        latestLedger.estimatedInputTokens = Math.max(0, Number(latestLedger.estimatedInputTokens || 0)) + promptTokens + outputTokens;
        latestLedger.cumulativeTotalTokens = Math.max(0, Number(latestLedger.cumulativeTotalTokens || 0)) + promptTokens + outputTokens;
      }
      latestLedger.lastTokenUsage = (latestEmittedUsageSnapshot && (latestEmittedUsageSnapshot.nativeUsage || Number(latestEmittedUsageSnapshot.modelContextWindow) > 0) && !latestEmittedUsageSnapshot.estimated)
        ? latestEmittedUsageSnapshot
        : null;

      if ((this.shuttingDown || runRecord.shuttingDown) && turnStatus !== 'completed' && shutdownResumeEntry) {
        if (!latestLedger.queuedPrompts.some(q => q.id === shutdownResumeEntry.id)) {
          const clean = { ...shutdownResumeEntry };
          delete clean.dispatchingAt;
          latestLedger.queuedPrompts.unshift(clean);
        }
        latestLedger.autoResumeOnBoot = true;
        runRecord.requeuedOnShutdown = true;
        if (!hadAssistantWork) {
          latestLedger.externalTurns = latestLedger.externalTurns.filter((entry) => (entry.turnId || entry.id) !== turnId);
          return;
        }
      }

      const idx = latestLedger.externalTurns.findIndex((entry) => (entry.turnId || entry.id) === turnId);
      if (idx >= 0) latestLedger.externalTurns[idx] = finalTurn;
      else latestLedger.externalTurns.push(finalTurn);
    });

    if (!runRecord.requeuedOnShutdown && turnStatus !== 'completed' && isExternalSignalKill && shutdownResumeEntry) {
      const rKey = this.runKey(threadId, stateDir);
      this.recentSignalInterruptedQueueRuns.delete(rKey);
      this.recentSignalInterruptedQueueRuns.set(rKey, {
        threadId,
        stateDir,
        turnId,
        fromQueueEntry: { ...shutdownResumeEntry },
        hadAssistantWork,
        at: Date.now(),
      });
      while (this.recentSignalInterruptedQueueRuns.size > 64) {
        this.recentSignalInterruptedQueueRuns.delete(this.recentSignalInterruptedQueueRuns.keys().next().value);
      }
    }

    if (!runRecord.requeuedOnShutdown) {
      emit('turn/completed', {
        turn: terminalTurnEvent({
          id: turnId,
          rootTurnId: turnId,
          items,
          itemsView: 'full',
          ...(Array.isArray(runRecord.planChecklist) && runRecord.planChecklist.length ? { planChecklist: runRecord.planChecklist } : {}),
          status: turnStatus,
          error: turnError,
          startedAt,
          completedAt,
          durationMs,
        }),
        status: turnStatus,
        ...(turnError ? { error: turnError } : {}),
      });
    }
  }

  async #buildProcessSpec({
    parsedModel,
    binary,
    cwd,
    effort,
    combinedPrompt,
    attachedFiles = null,
    imageFiles = [],
    ledger,
    autonomous,
    collectionScope,
    baseEnv,
    mode,
    outputSchema = '',
    systemPromptAppend = '',
    sandboxReadOnly = false,
  }) {
    let cliArgs = [];
    const env = { ...baseEnv };
    const allAttachedFiles = Array.isArray(attachedFiles) ? attachedFiles : imageFiles;

    if (parsedModel.engine === 'agy') {
      cliArgs = [
        '--output-format', 'stream-json',
        '--model', parsedModel.rawModel,
      ];
      // The official CLI may put the real terminal error only in its log and
      // emit finished_reason:error without details. Capture this process's log
      // via the official option, avoiding a shared cli.log race across turns.
      if (process.platform !== 'win32') cliArgs.push('--log-file', '/dev/stderr');
      if (mode === 'plan') cliArgs.push('--mode', 'plan');
      if (effort && this.supportsAgyModelEffort(parsedModel.fullModel)) cliArgs.push('--effort', String(effort).toLowerCase());
      if (ledger.agySessionId) {
        await sanitizeAgyConversationMedia(ledger.agySessionId, {
          geminiHomes: [this.getGeminiHome(), collectionScope?.client?.collectionPaths?.geminiHome],
        }).catch(() => {});
        cliArgs.push('--conversation', ledger.agySessionId);
      }
      if (sandboxReadOnly) {
        cliArgs.push('--sandbox');
      } else if (autonomous) {
        cliArgs.push('--dangerously-skip-permissions');
      }
      if (outputSchema) {
        cliArgs.push('--json-schema', outputSchema);
      }
      if (allAttachedFiles.length) {
        const extraDirs = new Set();
        const resolvedCwd = path.resolve(cwd);
        for (const filePath of allAttachedFiles) {
          if (typeof filePath !== 'string' || !filePath.trim()) continue;
          const parentDir = path.dirname(path.resolve(filePath));
          if (parentDir !== resolvedCwd && !parentDir.startsWith(`${resolvedCwd}${path.sep}`)) {
            extraDirs.add(parentDir);
          }
        }
        for (const dir of extraDirs) cliArgs.push('--add-dir', dir);
      }
      cliArgs.push('-p', combinedPrompt);
    }

    const runtimeLaunch = collectionScope?.client?.collectionRuntime?.launch;
    const collectionPaths = collectionScope?.client?.collectionPaths;
    if (runtimeLaunch?.command && Array.isArray(runtimeLaunch.args) && collectionPaths) {
      env.HOME = collectionPaths.home;
      const sepIndex = runtimeLaunch.args.indexOf('--');
      if (sepIndex >= 0) {
        const prefix = runtimeLaunch.args.slice(0, sepIndex);
        const hostGemini = this.getGeminiHome();
        const targetGemini = collectionPaths.geminiHome || path.join(collectionPaths.home, '.gemini');
        // Upgrade .gemini mounts inside bwrap from --ro-bind to --bind so OAuth locks/sessions work
        let hasGeminiBind = false;
        for (let i = 0; i < prefix.length - 2; i += 1) {
          if (prefix[i] === '--ro-bind' || prefix[i] === '--bind') {
            if (prefix[i + 2] === targetGemini) {
              prefix[i] = '--bind';
              hasGeminiBind = true;
            }
          }
        }
        const chdirIdx = prefix.indexOf('--chdir');
        const extraBinds = [];
        if (!hasGeminiBind && fs.existsSync(hostGemini)) {
          await mkdir(targetGemini, { recursive: true, mode: 0o700 }).catch(() => {});
          extraBinds.push('--bind', hostGemini, targetGemini);
        }
        if (allAttachedFiles.length) {
          for (const filePath of allAttachedFiles) {
            if (typeof filePath !== 'string' || !filePath.trim()) continue;
            const parentDir = path.dirname(path.resolve(filePath));
            if (fs.existsSync(parentDir) && !prefix.includes(parentDir)) {
              extraBinds.push('--ro-bind', parentDir, parentDir);
            }
          }
        }
        if (chdirIdx >= 0 && chdirIdx + 1 < prefix.length) {
          prefix[chdirIdx + 1] = cwd;
          if (extraBinds.length) {
            prefix.splice(chdirIdx, 0, ...extraBinds);
          }
        } else if (extraBinds.length) {
          prefix.push(...extraBinds);
        }
        return {
          command: runtimeLaunch.command,
          args: [...prefix, '--', binary, ...cliArgs],
          spawnEnv: env,
        };
      }
    }

    return {
      command: binary,
      args: cliArgs,
      spawnEnv: env,
    };
  }

  #isDshPlanTurn(mode, promptText = '') {
    if (mode === 'plan') return true;
    const trimmed = String(promptText || '').trim();
    return /^\/(?:plan|计划)(?:\s|$)/i.test(trimmed) && !/^\/(?:plan|计划)\s+off(?:\s|$)/i.test(trimmed);
  }

  #buildAutonomousDshQuestionAnswers(rawQuestions = []) {
    return rawQuestions.map((q, idx) => {
      const qid = String(q?.id || `q_${idx + 1}`);
      const options = Array.isArray(q?.options) ? q.options : [];
      const recommended = options.find((o) => /\(recommended\)|（推荐）|推荐/i.test(String(o?.label || ''))) || options[0];
      if (recommended && recommended.label !== undefined && String(recommended.label).trim()) {
        return { id: qid, selected: [String(recommended.label)] };
      }
      return {
        id: qid,
        selected: [],
        custom: 'Full access mode is active; proceed directly with the best engineering approach.',
      };
    });
  }

  async #buildDshPatchAndProcessSpec({
    parsedModel,
    binary,
    cwd,
    effort,
    turnId,
    collectionScope,
    baseEnv,
    outputSchema = '',
    systemPromptAppend = '',
    sandboxReadOnly = false,
    autonomous = false,
    disableAskUserTool = false,
    suppressRawMemorySpool = false,
    sharedMcpEnv = null,
    attachedFiles = null,
    imageFiles = [],
  }) {
    const allAttachedFiles = Array.isArray(attachedFiles) ? attachedFiles : imageFiles;
    const liveStatus = parsedModel.fullModel?.startsWith('custom/colab/')
      ? await this.customProviders.refreshColab(parsedModel.fullModel) : null;
    const launch = this.customProviders.launch(parsedModel, liveStatus);
    const effectiveEffort = launch.model ? resolveDshModelEffort(launch.model, effort) : effort;
    const { provider: dshProvider, config: customProviders } = launch;
    const permissionMode = sandboxReadOnly ? 'read-only' : (autonomous ? 'danger-full-access' : 'workspace-write');
    const dshHome = this.getDshHome();
    const env = {
      ...baseEnv,
      ...launch.env,
      DSH_HOME: dshHome,
      DSH_TELEMETRY_DISABLED: '1',
      DSH_PERMISSION_MODE: permissionMode,
    };

    const sessionsDir = path.join(dshHome, 'sessions');
    const patchesDir = path.join(dshHome, 'patches');
    await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
    await mkdir(patchesDir, { recursive: true, mode: 0o700 });

    const extraPromptParts = [];
    if (autonomous && !sandboxReadOnly && disableAskUserTool) {
      extraPromptParts.push('Full access (autonomous mode) is enabled by the user: execute the requested work end-to-end without pausing to ask for permission or confirmation.');
    }
    if (systemPromptAppend && systemPromptAppend.trim()) {
      extraPromptParts.push(systemPromptAppend.trim());
    }
    if (outputSchema && outputSchema.trim()) {
      extraPromptParts.push(`Please ensure your final response strictly conforms to the following JSON Schema:\n\`\`\`json\n${outputSchema.trim()}\n\`\`\``);
    }
    const extraSectionText = extraPromptParts.join('\n\n');

    const safeTag = `${String(turnId || 'turn').replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const turnPluginFile = path.join(patchesDir, `cweb-dsh-plugin-${safeTag}.mjs`);
    const httpTimeout = parsedModel.platform === 'custom' && dshColabPolicy(parsedModel.fullModel)
      ? { binary, baseURL: customProviders[dshProvider].baseURL, timeoutMs: customProviders[dshProvider].timeoutMs }
      : null;
    const responsesBaseURL = launch.api === 'openai-responses' ? launch.baseUrl : null;
    const inlinePluginJs = `
${suppressRawMemorySpool ? '' : `import { attachDshCordisMemoryHook } from ${JSON.stringify(MEMORYBRIDGE_SPOOL_MODULE_URL)};`}
import { attachDshBackgroundObserver } from ${JSON.stringify(DSH_BACKGROUND_MODULE_URL)};
import { attachDshUpstream } from ${JSON.stringify(DSH_UPSTREAM_MODULE_URL)};
${responsesBaseURL ? `import { installDshResponsesHistory } from ${JSON.stringify(DSH_RESPONSES_HISTORY_URL)};` : ''}
${httpTimeout ? `import { installDshHttpTimeout } from ${JSON.stringify(DSH_HTTP_TIMEOUT_MODULE_URL)};` : ''}
export const name = 'cweb-dsh-bridge';
export const inject = ['systemPrompt'];
export function apply(ctx) {
  ${responsesBaseURL ? `ctx.on('dispose', installDshResponsesHistory(${JSON.stringify(responsesBaseURL)}));` : ''}
  ${httpTimeout ? `ctx.on('dispose', installDshHttpTimeout(${JSON.stringify(httpTimeout)}));` : ''}
  attachDshUpstream(ctx, ${JSON.stringify({ baseUrl: launch.baseUrl, credentialRef: Object.keys(launch.env)[0] })});
  ctx.inject(['agents', 'goals', 'jobs'], backgroundCtx => attachDshBackgroundObserver(backgroundCtx));
  ${suppressRawMemorySpool ? '' : `attachDshCordisMemoryHook(ctx, { cwd: ${JSON.stringify(path.resolve(cwd))}, model: ${JSON.stringify(parsedModel.fullModel)} });`}
  const extra = ${JSON.stringify(extraSectionText)};
  if (extra) {
    ctx.systemPrompt.section({
      name: 'cweb:turn-instructions',
      order: 950,
      interpolate: false,
      text: () => extra,
    });
  }
  let activeWaitStartedAt = 0;
  let activeWaitSessionId = '';
  const waitPulse = setInterval(() => {
    if (!activeWaitStartedAt || Date.now() - activeWaitStartedAt > 260000) return;
    try {
      const hb = JSON.stringify({ jsonrpc: '2.0', method: 'session.heartbeat', params: { sessionId: activeWaitSessionId, eventType: 'wait/pulse' } });
      process.stdout.write(hb + '\\n');
    } catch {}
  }, 12000);
  waitPulse.unref?.();
  ctx.on('dispose', () => clearInterval(waitPulse));
  ctx.on('session/event', (session, event) => {
    try {
      const t = String(event?.type || '');
      const sid = String(session?.id || '');
      if (t === 'llm/retry' || t === 'compaction/start' || t === 'request/header' || t === 'step/start') {
        if (!activeWaitStartedAt) activeWaitStartedAt = Date.now();
        activeWaitSessionId = sid;
      } else if (t === 'step/end' || t === 'turn/end' || t === 'compaction/end') {
        activeWaitStartedAt = 0;
      }
      if (
        t === 'llm/retry'
        || t === 'llm/retry-started'
        || t === 'compaction/start'
        || t === 'compaction/summary'
        || t === 'compaction/end'
        || t === 'compaction/prune'
        || t === 'request/header'
        || t === 'step/start'
        || t === 'step/end'
        || t === 'tool/call'
        || t === 'tool/result'
      ) {
        const hb = JSON.stringify({ jsonrpc: '2.0', method: 'session.heartbeat', params: { sessionId: sid, eventType: t } });
        process.stdout.write(hb + '\\n');
      }
    } catch {}
  });
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    activeWaitStartedAt = 0;
    try {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        method: 'session.stream',
        params: {
          sessionId: String(agent?.session?.id || ''),
          frame,
        },
      });
      process.stdout.write(payload + '\\n');
    } catch {}
  });
}
`.trim();
    await writeFile(turnPluginFile, `${inlinePluginJs}\n`, { mode: 0o600 });

    const resolvedCwd = path.resolve(cwd);
    const { patchEntries } = buildDshCordisPatchEntries({
      sessionsDir,
      dshProvider,
      rawModel: parsedModel.rawModel,
      permissionMode,
      resolvedCwd,
      dshHome,
      env: { ...this.env, ...env },
      autonomous,
      sandboxReadOnly,
      disableAskUserTool,
      customProviders,
      compactionConfig: buildDshCompactionConfig(customProviders, this.getContextPolicy(), parsedModel.platform === 'custom' ? null : {
        provider: dshProvider, model: parsedModel.rawModel, contextWindow: this.resolveDshContextWindow(parsedModel.fullModel),
      }),
      sharedMcpEnv,
      turnPluginFile,
    });

    const patchFile = path.join(patchesDir, `patch-${safeTag}.yml`);
    await writeFile(patchFile, `${JSON.stringify(patchEntries, null, 2)}\n`, { mode: 0o600 });

    const cliArgs = ['--profile', 'sdk', '--patch', patchFile];
    const runtimeLaunch = collectionScope?.client?.collectionRuntime?.launch;
    const collectionPaths = collectionScope?.client?.collectionPaths;
    if (runtimeLaunch?.command && Array.isArray(runtimeLaunch.args) && collectionPaths) {
      env.HOME = collectionPaths.home;
      const sepIndex = runtimeLaunch.args.indexOf('--');
      if (sepIndex >= 0) {
        const prefix = runtimeLaunch.args.slice(0, sepIndex);
        const chdirIdx = prefix.indexOf('--chdir');
        const extraBinds = [];
        if (fs.existsSync(dshHome) && !prefix.includes(dshHome)) {
          extraBinds.push('--bind', dshHome, dshHome);
        }
        if (allAttachedFiles.length) {
          for (const filePath of allAttachedFiles) {
            if (typeof filePath !== 'string' || !filePath.trim()) continue;
            const parentDir = path.dirname(path.resolve(filePath));
            if (fs.existsSync(parentDir) && !prefix.includes(parentDir)) {
              extraBinds.push('--ro-bind', parentDir, parentDir);
            }
          }
        }
        if (chdirIdx >= 0 && chdirIdx + 1 < prefix.length) {
          prefix[chdirIdx + 1] = cwd;
          if (extraBinds.length) {
            prefix.splice(chdirIdx, 0, ...extraBinds);
          }
        } else if (extraBinds.length) {
          prefix.push(...extraBinds);
        }
        return {
          command: runtimeLaunch.command,
          args: [...prefix, '--', binary, ...cliArgs],
          spawnEnv: env,
          patchFile,
          turnPluginFile,
          effectiveEffort,
          dshProvider,
        };
      }
    }

    return {
      command: binary,
      args: cliArgs,
      spawnEnv: env,
      patchFile,
      turnPluginFile,
      effectiveEffort,
      dshProvider,
    };
  }

  async #runDshLeg({
    threadId,
    turnId,
    legTurnId,
    currentModel,
    binary,
    cwd,
    currentEffort,
    currentPrompt,
    currentAttachedFiles = [],
    currentImageFiles = [],
    ledgerBefore,
    autonomous,
    collectionScope,
    baseEnv,
    mode,
    outputSchema = '',
    systemPromptAppend = '',
    sandboxReadOnly = false,
    stateDir = this.getStateDir?.() || '',
    runRecord,
    itemsById,
    completedItemIds,
    upsertItem,
    emit,
    onSession,
    onUsage,
    setChild,
    isSteered,
    hasPendingSteers,
    scheduleSteerPivot,
    hasInProgressToolItem,
    streamStallMs,
    toolStallMs,
    postResultGraceMs,
  }) {
    let turnStatus = 'completed';
    let turnError = null;
    let legStalled = false;
    let exitSignal = null;
    let stderrText = '';
    let stallWatchdogTimer = null;
    let stallKillTimer = null;
    let patchFile = '';
    let turnPluginFile = '';
    let child = null;
    let closePromise = null;
    let terminalTimer = null;
    let exitDrainTimer = null;
    let nativeTerminalSeen = false;
    let progressBudgetExhausted = false;
    const rpcTimeoutMs = finitePosInt(this.env.CWEB_DSH_RPC_TIMEOUT_MS, 30_000);
    // Official initialize awaits the plugin loader (including MCP readiness).
    // It needs a separate bounded startup allowance, not the control RPC limit.
    const initializeTimeoutMs = finitePosInt(this.env.CWEB_DSH_INITIALIZE_TIMEOUT_MS, 120_000);
    let initialized = false;
    let initializationTimedOut = false;
    let userPromptSubmitted = false;
    let userPromptAccepted = false;
    const localPolicy = currentModel.platform === 'custom' ? dshColabPolicy(currentModel.fullModel) : null;
    const progressStallMs = finitePosInt(this.env.CWEB_EXTERNAL_PROGRESS_STALL_MS,
      localPolicy?.progressStallMs ?? Math.max(toolStallMs, streamStallMs * 5));
    runRecord.lastDshProgressAt ??= Date.now();
    const initialPlanMode = this.#isDshPlanTurn(mode, currentPrompt);
    let activeLegMode = initialPlanMode ? 'plan' : (mode || 'default');

    const {
      command,
      args,
      spawnEnv,
      patchFile: generatedPatchFile,
      turnPluginFile: generatedPluginFile,
      effectiveEffort,
      dshProvider,
    } = await this.#buildDshPatchAndProcessSpec({
      parsedModel: currentModel,
      binary,
      cwd,
      effort: currentEffort,
      turnId: legTurnId,
      collectionScope,
      baseEnv,
      outputSchema,
      systemPromptAppend,
      sandboxReadOnly,
      autonomous,
      disableAskUserTool: Boolean(autonomous && !sandboxReadOnly && !initialPlanMode),
      suppressRawMemorySpool: Boolean(runRecord?.suppressRawMemorySpool),
      sharedMcpEnv: runRecord.sharedMcpLease?.env || null,
      attachedFiles: currentAttachedFiles.length ? currentAttachedFiles : currentImageFiles,
      imageFiles: currentImageFiles,
    });
    patchFile = generatedPatchFile;
    turnPluginFile = generatedPluginFile;

    // Some adapters quote the rejected credential in a provider error. Use
    // this launch's snapshot even if the user rotated the key during the turn.
    const credential = spawnEnv[currentModel.platform === 'custom'
      ? dshApiKeyEnvForProvider(currentModel.providerId) : 'DEEPSEEK_API_KEY'];
    const encodedCredential = credential && JSON.stringify(credential).slice(1, -1);
    const scrub = value => typeof value === 'string' && credential &&
      (value === credential || credential.length >= 6) ? value.replaceAll(credential, '[redacted]') : value;

    let reasoningSegIndex = 0;
    let activeReasoningId = null;
    let needNewReasoningSeg = false;
    let messageSegIndex = 0;
    let activeMessageId = null;
    let needNewMessageSeg = false;
    let lastExitPlanMarkdown = '';
    let userCommandId = null;
    // This leg owns one root session. Native notifications also include child
    // agents; they must never replace the resume id or complete the root turn.
    const activeSessionId = ledgerBefore.dshSessionId || randomUUID();
    const earlyCommandCompletions = new Map();
    const nativeChildren = new Map();
    const backgroundSnapshots = new Map();
    let rootNativeStatus = 'running';
    let usageStepKey = 'dsh-step:initial';
    let upstream = null;
    let nativeUsage = null;
    const publishUsage = usage => {
      const normalized = normalizeExternalStepUsage(usage, { engine: 'dsh' });
      if (!normalized || !(normalized.totalTokens || normalized.inputTokens || normalized.outputTokens)) return;
      nativeUsage = usage;
      onUsage(usage, usageStepKey, { upstream });
    };
    let sawNativeCompactionSummary = false;
    let pendingPruneToolResultReplacement = false;
    let completedSteps = 0;
    let lastNativeRetry = null;
    let waitProgressVisible = false;
    const clearWaitProgress = () => { if (waitProgressVisible) { waitProgressVisible = false; emit('turn/progress', { progress: null }); } };
    const toolCallsById = new Map();

    const closeActiveReasoning = () => {
      if (!activeReasoningId) return;
      const prev = itemsById.get(activeReasoningId);
      if (prev && !completedItemIds.has(prev.id)) {
        upsertItem(prev, true);
      }
      activeReasoningId = null;
      needNewReasoningSeg = true;
    };

    let leadingMessageWhitespace = '';
    const closeActiveMessageAsCommentary = () => {
      leadingMessageWhitespace = '';
      if (!activeMessageId) return;
      const prev = itemsById.get(activeMessageId);
      if (prev) {
        prev.phase = 'commentary';
        upsertItem(prev, !completedItemIds.has(prev.id));
      }
      activeMessageId = null;
      needNewMessageSeg = true;
    };

    const appendDshMessageDelta = (rawDelta) => {
      if (typeof rawDelta !== 'string' || !rawDelta) return;
      let delta = rawDelta;
      if (!activeMessageId || needNewMessageSeg) {
        if (!delta.trim()) {
          leadingMessageWhitespace = (leadingMessageWhitespace + delta).slice(-4096);
          return;
        }
        delta = leadingMessageWhitespace + delta;
        leadingMessageWhitespace = '';
      }
      closeActiveReasoning();
      const mId = (activeMessageId && !needNewMessageSeg) ? activeMessageId : allocateMessageId();
      const existing = itemsById.get(mId) || {
        type: 'agentMessage',
        id: mId,
        text: '',
        phase: 'final_answer',
        memoryCitation: null,
        delivery: null,
        questions: null,
      };
      existing.text = `${existing.text || ''}${delta}`;
      existing.phase = 'final_answer';
      upsertItem(existing, false);
      emit('item/agentMessage/delta', { itemId: mId, delta });
    };

    const allocateReasoningId = () => {
      const idx = activeReasoningId || needNewReasoningSeg ? (reasoningSegIndex + 1) : reasoningSegIndex;
      reasoningSegIndex = idx;
      activeReasoningId = idx === 0 ? `${legTurnId}:reasoning` : `${legTurnId}:reasoning:${idx}`;
      needNewReasoningSeg = false;
      return activeReasoningId;
    };

    const allocateMessageId = () => {
      const idx = activeMessageId || needNewMessageSeg ? (messageSegIndex + 1) : messageSegIndex;
      messageSegIndex = idx;
      activeMessageId = idx === 0 ? `${legTurnId}:message` : `${legTurnId}:message:${idx}`;
      needNewMessageSeg = false;
      return activeMessageId;
    };

    try {
      if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
        throw new Error('任务已停止');
      }

      child = spawn(command, args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: spawnEnv,
        detached: process.platform !== 'win32',
      });
      if (process.platform !== 'win32') ownedProcessGroups.add(child);
      setChild(child);

      let lastActivityAt = Date.now();
      const markProgress = () => { lastActivityAt = Date.now(); runRecord.lastDshProgressAt = lastActivityAt; };
      let lastCpuTicks = inspectChildTreeActivity(child.pid).totalCpuTicks;
      if (hasPendingSteers()) {
        scheduleSteerPivot();
      }

      let rpcSeq = 0;
      const pendingRpc = new Map();
      const rejectPending = (error) => {
        for (const pending of pendingRpc.values()) pending.reject(error);
        pendingRpc.clear();
      };
      // stdin emits asynchronous EPIPE when a startup steer closes this leg
      // between spawn and initialize. A synchronous write try/catch misses it.
      // Reject that leg's RPCs; the isSteered catch keeps the accepted direction
      // on the existing root instead of retrying an already-sent user query.
      child.stdin.on('error', rejectPending);
      const armTerminalDeadline = () => {
        nativeTerminalSeen = true;
        if (terminalTimer) return;
        terminalTimer = setTimeout(() => {
          rejectPending(new Error('DSH terminal cleanup timed out'));
          stallKillTimer ||= terminateChildProcessTree(child);
        }, postResultGraceMs);
        terminalTimer.unref?.();
      };
      const writeJsonRpc = (payload) => {
        if (isSteered() || !child.stdin || child.stdin.destroyed || child.exitCode !== null || child.signalCode !== null) return false;
        try {
          child.stdin.write(`${JSON.stringify(payload)}\n`);
          return true;
        } catch {
          return false;
        }
      };

      const sendRpc = (method, params = {}, { onWrite = null } = {}) => new Promise((resolve, reject) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          reject(new Error(`DSH process already exited before ${method}`));
          return;
        }
        rpcSeq += 1;
        const id = rpcSeq;
        // session/wait follows progress/user waits, not a fixed task duration.
        // Control RPCs and terminal cleanup must always have a deadline.
        const timeoutMs = method === 'session/wait' ? 0 : (method === 'initialize' ? initializeTimeoutMs : (method === 'shutdown' ? postResultGraceMs : rpcTimeoutMs));
        const timer = timeoutMs ? setTimeout(() => {
          pendingRpc.delete(id);
          reject(Object.assign(new Error(`DSH RPC ${method} timed out after ${timeoutMs}ms`), {
            code: method === 'initialize' ? 'DSH_INITIALIZE_TIMEOUT' : 'DSH_RPC_TIMEOUT',
          }));
        }, timeoutMs) : null;
        timer?.unref?.();
        pendingRpc.set(id, {
          method,
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); },
        });
        if (!writeJsonRpc({ jsonrpc: '2.0', id, method, params })) {
          pendingRpc.get(id)?.reject(new Error(`Failed to write JSON-RPC request ${method}`));
          pendingRpc.delete(id);
        } else onWrite?.();
      });

      const handleServerRequest = (msg) => {
        const rpcId = msg.id;
        const method = String(msg.method || '');
        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

        if (method === 'user-question/ask') {
          const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
          const isPlanReview = rawQuestions.some((q) => q?.intent?.kind === 'plan-review' || q?.id === 'plan-review');
          if (autonomous && !sandboxReadOnly && activeLegMode !== 'plan' && !isPlanReview) {
            writeJsonRpc({
              jsonrpc: '2.0',
              id: rpcId,
              result: { answers: this.#buildAutonomousDshQuestionAnswers(rawQuestions) },
            });
            return;
          }
          const reqKey = `ext-req-${legTurnId}-${randomUUID().slice(0, 8)}`;
          const normalizedQuestions = rawQuestions.map((q, idx) => ({
            id: String(q.id || `q_${idx + 1}`),
            header: String(q.header || '问题确认'),
            question: String(q.question || ''),
            detail: typeof q.detail === 'string' && q.detail.trim()
              ? q.detail
              : (q.id === 'plan-review' && lastExitPlanMarkdown ? lastExitPlanMarkdown : ''),
            multiSelect: Boolean(q.multiSelect),
            isOther: true,
            options: Array.isArray(q.options)
              ? q.options.map((opt) => ({
                  label: String(opt.label || ''),
                  description: String(opt.description || ''),
                }))
              : [],
          }));
          const wireRequest = {
            id: reqKey,
            method: 'item/tool/requestUserInput',
            params: {
              threadId,
              turnId,
              itemId: `${legTurnId}:question:${rpcId}`,
              questions: normalizedQuestions,
            },
          };
          this.pendingServerRequestsMap.set(reqKey, {
            id: reqKey,
            stateDir: runRecord?.stateDir || stateDir,
            threadId,
            turnId,
            message: wireRequest,
            wireRequest,
            resolve: (userResp) => {
              if (!userResp || userResp.cancelled) {
                writeJsonRpc({ jsonrpc: '2.0', id: rpcId, result: { cancelled: true } });
                return;
              }
              const answersMap = userResp.answers && typeof userResp.answers === 'object' ? userResp.answers : {};
              const dshAnswers = rawQuestions.map((q, idx) => {
                const qid = String(q.id || `q_${idx + 1}`);
                const entry = answersMap[qid];
                const rawList = Array.isArray(entry?.answers)
                  ? entry.answers.map((v) => String(v || '').trim()).filter(Boolean)
                  : (typeof entry === 'string' && entry.trim() ? [entry.trim()] : []);
                const knownLabels = new Set(Array.isArray(q.options) ? q.options.map((o) => String(o.label || '')) : []);
                const selected = [];
                const customParts = [];
                for (const ans of rawList) {
                  if (knownLabels.size === 0 || knownLabels.has(ans)) {
                    selected.push(ans);
                  } else {
                    customParts.push(ans);
                  }
                }
                if (typeof entry?.custom === 'string' && entry.custom.trim()) {
                  customParts.push(entry.custom.trim());
                }
                const customText = customParts.join('\n').trim();
                if (selected.length === 0 && !customText && Array.isArray(q.options) && q.options.length > 0) {
                  selected.push(String(q.options[0].label || ''));
                }
                return {
                  id: qid,
                  selected,
                  ...(customText ? { custom: customText } : {}),
                };
              });
              const approvedPlanReview = rawQuestions.some((q, idx) => {
                if (q.intent?.kind !== 'plan-review' && q.id !== 'plan-review') return false;
                const ans = dshAnswers[idx];
                const approveLabel = String(q.intent?.approve || 'Approve');
                return Array.isArray(ans?.selected) && ans.selected.length === 1 && ans.selected[0] === approveLabel && !ans.custom;
              });
              if (approvedPlanReview) {
                activeLegMode = 'default';
                if (!sandboxReadOnly) runRecord.sharedMcpLease?.setReadOnly?.(false);
                void this.updateLedger(threadId, stateDir, (latest) => {
                  if (!latest.externalCollaborationMode) return false;
                  latest.externalCollaborationMode = null;
                }).catch(() => {});
                this.publishNotification?.({
                  method: 'thread/settings/updated',
                  params: {
                    threadId,
                    collaborationMode: {
                      mode: 'default',
                      settings: {
                        model: currentModel.fullModel,
                        reasoning_effort: effectiveEffort || null,
                        developer_instructions: null,
                      },
                    },
                  },
                });
              }
              writeJsonRpc({ jsonrpc: '2.0', id: rpcId, result: { answers: dshAnswers } });
            },
            reject: () => {
              writeJsonRpc({ jsonrpc: '2.0', id: rpcId, result: { cancelled: true } });
            },
          });
          this.publishServerRequest?.(wireRequest);
          return;
        }

        if (method === 'approval/request') {
          if (autonomous && !sandboxReadOnly) {
            writeJsonRpc({ jsonrpc: '2.0', id: rpcId, result: { outcome: 'allowed-once' } });
            return;
          }
          if (sandboxReadOnly) {
            writeJsonRpc({ jsonrpc: '2.0', id: rpcId, result: { outcome: 'rejected' } });
            return;
          }
          const reqKey = `ext-req-${legTurnId}-${randomUUID().slice(0, 8)}`;
          const toolName = String(params.toolName || 'tool');
          const reason = String(params.reason || `允许 DeepSeek Harness 执行工具 ${toolName}`);
          const wireRequest = {
            id: reqKey,
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId,
              turnId,
              itemId: String(params.callId || `${legTurnId}:approval:${rpcId}`),
              command: toolName,
              cwd,
              reason,
            },
          };
          this.pendingServerRequestsMap.set(reqKey, {
            id: reqKey,
            stateDir: runRecord?.stateDir || stateDir,
            threadId,
            turnId,
            message: wireRequest,
            wireRequest,
            resolve: (userResp) => {
              const decision = String(userResp?.decision || '');
              const outcome = (decision === 'accept' || decision === 'acceptForSession')
                ? 'allowed-once'
                : (decision === 'cancel' ? 'cancelled' : 'rejected');
              writeJsonRpc({ jsonrpc: '2.0', id: rpcId, result: { outcome } });
            },
            reject: () => {
              writeJsonRpc({ jsonrpc: '2.0', id: rpcId, result: { outcome: 'cancelled' } });
            },
          });
          this.publishServerRequest?.(wireRequest);
          return;
        }

        writeJsonRpc({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `Unsupported server request method: ${method}` },
        });
      };

      const handleNotification = (msg) => {
        if (isSteered()) return;
        const method = String(msg.method || '');
        const p = msg.params && typeof msg.params === 'object' ? msg.params : {};
        const isOwnedSession = id => id === activeSessionId || nativeChildren.has(id);
        const backgroundProgress = () => {
          const children = [...nativeChildren.values()].filter(row => row.status === 'running').length;
          const snapshots = [...backgroundSnapshots.values()];
          const jobs = snapshots.reduce((n, row) => n + (row.jobs || []).filter(job => ['running', 'stopping'].includes(job.status)).length, 0);
          const goal = backgroundSnapshots.get(activeSessionId)?.goal;
          const continuing = goal?.phase === 'active' && goal.activation === 'armed';
          emit('turn/progress', { progress: rootNativeStatus === 'idle' && (children || jobs || continuing)
            ? { kind: 'background', children, jobs, goal: continuing, round: goal?.roundsStarted || 0, maxRounds: goal?.maxGoalRounds || 0 }
            : null });
        };
        const backgroundItem = (id, tool, args, value, status) => {
          const itemId = `${legTurnId}:background:${id}`;
          const existed = itemsById.has(itemId);
          if (status === 'inProgress') completedItemIds.delete(itemId);
          const item = upsertItem({ type: 'mcpToolCall', id: itemId, server: 'dsh', tool,
            arguments: args, status, result: { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }, error: null }, status !== 'inProgress');
          if (existed && status === 'inProgress') emit('item/started', { item });
        };
        if (method === 'subagent.started' || method === 'subagent.finished') {
          if (!isOwnedSession(p.parentSessionId) || !p.childSessionId) return;
          const status = method === 'subagent.started' ? 'running' : p.status === 'ok' ? 'completed' : 'failed';
          nativeChildren.set(p.childSessionId, { parent: p.parentSessionId, status });
          if (method === 'subagent.finished') backgroundSnapshots.delete(p.childSessionId);
          backgroundItem(`child:${p.childSessionId}`, 'subagent', { childSessionId: p.childSessionId },
            { status, stopReason: p.stopReason }, status === 'running' ? 'inProgress' : status);
          markProgress();
          backgroundProgress();
          return;
        }
        if (method === 'session.background') {
          if (!isOwnedSession(p.sessionId)) return;
          const previous = backgroundSnapshots.get(p.sessionId);
          backgroundSnapshots.set(p.sessionId, p);
          if (p.sessionId === activeSessionId) rootNativeStatus = p.status;
          for (const job of p.jobs || []) {
            const old = previous?.jobs?.find(row => row.id === job.id);
            const displayed = itemsById.has(`${legTurnId}:background:job:${job.id}`);
            if (rootNativeStatus !== 'idle' && !displayed) continue;
            if (displayed && JSON.stringify(job) === JSON.stringify(old)) continue;
            backgroundItem(`job:${job.id}`, 'background_job', { jobId: job.id, label: job.label }, job,
              ['running', 'stopping'].includes(job.status) ? 'inProgress' : job.status === 'completed' ? 'completed' : 'failed');
            markProgress();
          }
          if (p.goal && JSON.stringify(p.goal) !== JSON.stringify(previous?.goal)) {
            backgroundItem(`goal:${p.goal.id}`, 'goal_status', {}, p.goal,
              p.goal.phase === 'active' && p.goal.activation === 'armed' ? 'inProgress' : 'completed');
            markProgress();
          }
          backgroundProgress();
          return;
        }
        if (method === 'session.status' && isOwnedSession(p.sessionId)) {
          if (p.sessionId === activeSessionId) rootNativeStatus = p.status;
          else {
            nativeChildren.get(p.sessionId).status = p.status;
            backgroundItem(`child:${p.sessionId}`, 'subagent', { childSessionId: p.sessionId },
              { status: p.status }, p.status === 'running' ? 'inProgress' : 'completed');
          }
          backgroundProgress();
          return;
        }
        if (typeof p.sessionId === 'string' && p.sessionId && p.sessionId !== activeSessionId) {
          // Real child work can keep a waiting parent alive, but is not the
          // parent's transcript, context usage, compaction or terminal state.
          if (isOwnedSession(p.sessionId) && method === 'session.event' && ['assistant/message', 'tool/result', 'compaction/end'].includes(p.event?.type)) markProgress();
          if (isOwnedSession(p.sessionId) && method === 'session.heartbeat' && ['step/start', 'step/end', 'tool/call', 'tool/result'].includes(p.eventType)) markProgress();
          const chunk = p.frame?.chunk;
          if (isOwnedSession(p.sessionId) && method === 'session.stream' && ['reasoning-delta', 'text-delta'].includes(chunk?.type) && chunk.text) markProgress();
          return;
        }

        if (method === 'session.upstream') {
          if (p.sessionId === activeSessionId && usageStepKey === `dsh-step:${p.step}` && p.report?.status) {
            upstream = p.report;
            // The HTTP trailer may arrive after the native usage frame.
            if (nativeUsage) publishUsage(nativeUsage);
          }
          return;
        }
        if (method === 'session.stream') {
          const frame = p.frame;
          if (!frame || frame.type !== 'chunk' || !frame.chunk) return;
          const chunk = frame.chunk;
          if (['reasoning-delta', 'text-delta'].includes(chunk.type) && typeof chunk.text === 'string' && chunk.text) markProgress();
          if ((['reasoning-delta', 'text-delta'].includes(chunk.type) && chunk.text)
              || chunk.type === 'tool-call' || chunk.type === 'usage') clearWaitProgress();
          if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text) {
            const rId = (activeReasoningId && !needNewReasoningSeg) ? activeReasoningId : allocateReasoningId();
            const existing = itemsById.get(rId) || {
              type: 'reasoning',
              id: rId,
              summary: [''],
              content: [],
            };
            existing.summary = [`${existing.summary?.[0] || ''}${chunk.text}`];
            upsertItem(existing, false);
            emit('item/reasoning/summaryTextDelta', { itemId: rId, delta: chunk.text });
          } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
            appendDshMessageDelta(chunk.text);
          } else if (chunk.type === 'usage' && chunk.usage) {
            publishUsage(chunk.usage);
          }
          return;
        }

        if (method === 'session.event') {
          const ev = p.event;
          if (!ev || typeof ev !== 'object') return;
          const evType = String(ev.type || '');
          const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
          if (['assistant/message', 'tool/result', 'compaction/end'].includes(evType)) markProgress();
          else if (['tool/call', 'step/start', 'request/header', 'compaction/start'].includes(evType)) lastActivityAt = Date.now();
          if (localPolicy && evType === 'request/header') {
            waitProgressVisible = true;
            emit('turn/progress', { progress: { kind: 'model-wait', startedAt: Date.now() } });
          }
          if (evType === 'llm/retry') {
            // A retry is bounded waiting, not useful task progress. The separate
            // progress deadline survives recovery legs and noisy retry events.
            lastActivityAt = Date.now() + Math.min(45_000, Math.max(0, Number(data.delayMs) || 0));
            lastNativeRetry = data;
            waitProgressVisible = true;
            // Publish bounded structured state, never raw provider error bodies
            // (which can contain endpoints or authentication details).
            emit('turn/progress', { progress: {
              kind: 'retry', code: String(data.failure?.code || 'TRANSPORT'),
              retry: Number(data.retry) || 1, maxRetries: Number(data.maxRetries) || null,
              retryAt: Date.now() + Math.max(0, Number(data.delayMs) || 0),
            } });
            return;
          }
          if (evType === 'step/start') {
            lastNativeRetry = null;
            upstream = null;
            nativeUsage = null;
            usageStepKey = `dsh-step:${ev.seq ?? data.step ?? completedSteps}`;
          }
          if (evType === 'assistant/message' || evType === 'tool/call' || evType === 'turn/end' || evType === 'compaction/start') clearWaitProgress();
          const isPruneReplacementResult = pendingPruneToolResultReplacement && evType === 'tool/result';
          pendingPruneToolResultReplacement = false;

          if (evType === 'assistant/message') {
            if (data.usage) publishUsage(data.usage);
            const contentBlocks = Array.isArray(data.message?.content) ? data.message.content : [];
            for (const block of contentBlocks) {
              if (!block || typeof block !== 'object') continue;
              if ((block.type === 'reasoning' || block.type === 'thinking') && typeof (block.text || block.thinking) === 'string') {
                const fullReasoning = String(block.text || block.thinking || '');
                if (!fullReasoning) continue;
                const rId = (activeReasoningId && !needNewReasoningSeg) ? activeReasoningId : allocateReasoningId();
                const existing = itemsById.get(rId);
                if (!existing) {
                  const created = {
                    type: 'reasoning',
                    id: rId,
                    summary: [fullReasoning],
                    content: [],
                  };
                  upsertItem(created, false);
                  emit('item/reasoning/summaryTextDelta', { itemId: rId, delta: fullReasoning });
                }
              } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
                if (!activeMessageId || needNewMessageSeg) {
                  if (!block.text.trim()) continue;
                  leadingMessageWhitespace = '';
                }
                closeActiveReasoning();
                const mId = (activeMessageId && !needNewMessageSeg) ? activeMessageId : allocateMessageId();
                const existing = itemsById.get(mId);
                if (!existing) {
                  const created = {
                    type: 'agentMessage',
                    id: mId,
                    text: block.text,
                    phase: 'final_answer',
                    memoryCitation: null,
                    delivery: null,
                    questions: null,
                  };
                  upsertItem(created, false);
                  emit('item/agentMessage/delta', { itemId: mId, delta: block.text });
                }
              }
            }
            return;
          }

          if (evType === 'tool/call') {
            closeActiveReasoning();
            closeActiveMessageAsCommentary();
            const callId = String(data.callId || data.id || `call_${ev.seq || Date.now()}`);
            const toolName = String(data.name || 'tool');
            const parsedArgs = parseToolObjectArgs(data.arguments);
            const itemId = `${legTurnId}:tool:${callId}`;
            const isShell = /^(bash|sh|shell|run_command|execute_command|terminal)$/i.test(toolName);
            toolCallsById.set(callId, {
              callId,
              toolName,
              rawArgs: data.arguments,
              parsedArgs,
              itemId,
              isShell,
              startedAtMs: Date.now(),
            });

            if (toolName === 'exit_plan_mode' && typeof parsedArgs.plan === 'string' && parsedArgs.plan.trim()) {
              lastExitPlanMarkdown = parsedArgs.plan.trim();
              const lines = lastExitPlanMarkdown.split(/\r?\n/);
              const planSteps = [];
              for (const line of lines) {
                const m = line.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
                if (m && m[1].trim()) {
                  planSteps.push({ step: m[1].trim(), status: 'pending' });
                }
              }
              if (planSteps.length > 0) {
                emit('turn/plan/updated', {
                  explanation: 'DeepSeek Harness 计划草案',
                  plan: planSteps.slice(0, 16),
                });
              }
            }

            if (isShell) {
              const cmdStr = typeof parsedArgs.command === 'string'
                ? parsedArgs.command
                : (typeof parsedArgs.CommandLine === 'string'
                  ? parsedArgs.CommandLine
                  : JSON.stringify(parsedArgs));
              upsertItem({
                type: 'commandExecution',
                id: itemId,
                pluginId: null,
                scriptPath: null,
                command: cmdStr,
                cwd: typeof parsedArgs.workdir === 'string' && parsedArgs.workdir ? parsedArgs.workdir : cwd,
                processId: null,
                source: 'agent',
                status: 'inProgress',
                commandActions: [],
                aggregatedOutput: null,
                exitCode: null,
                durationMs: null,
              }, false);
            } else {
              const toolItem = classifyExternalToolItem({
                itemId,
                rawName: toolName,
                serverName: '',
                rawArgs: data.arguments ?? {},
                structuredResult: null,
                outputText: '',
                errorObj: null,
                failed: false,
                isDone: false,
                isMcpExplicit: false,
                defaultNamespace: 'dsh',
                durationMs: null,
              });
              upsertItem(toolItem, false);
            }
            return;
          }

          if (evType === 'step/end') {
            completedSteps += 1;
            return;
          }

          if (evType === 'tool/result') {
            if (isPruneReplacementResult) return;
            completedSteps += 1;
            const msg = data.message && typeof data.message === 'object' ? data.message : {};
            const callId = String(msg.toolCallId || data.callId || '');
            const meta = toolCallsById.get(callId);
            if (!meta) return;
            const contentList = Array.isArray(msg.content) ? msg.content : [];
            const outputText = contentList
              .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
              .map((b) => b.text)
              .join('\n');
            const failed = Boolean(msg.isError === true || data.error);
            const durationMs = Math.max(0, Date.now() - (meta.startedAtMs || Date.now()));

            if (meta.isShell) {
              const prev = itemsById.get(meta.itemId);
              upsertItem({
                ...(prev || {
                  type: 'commandExecution',
                  id: meta.itemId,
                  pluginId: null,
                  scriptPath: null,
                  command: typeof meta.parsedArgs?.command === 'string' ? meta.parsedArgs.command : '',
                  cwd,
                  processId: null,
                  source: 'agent',
                  commandActions: [],
                }),
                status: failed ? 'failed' : 'completed',
                aggregatedOutput: outputText || null,
                exitCode: failed ? 1 : 0,
                durationMs,
              }, true);
            } else {
              const structuredResult = {
                content: [{ type: 'text', text: outputText }],
                ...(failed ? { isError: true } : {}),
              };
              const toolItem = classifyExternalToolItem({
                itemId: meta.itemId,
                rawName: meta.toolName,
                serverName: '',
                rawArgs: meta.rawArgs ?? {},
                structuredResult,
                outputText,
                errorObj: failed ? { message: outputText || data.error?.message || 'Tool execution failed' } : null,
                failed,
                isDone: true,
                isMcpExplicit: false,
                defaultNamespace: 'dsh',
                durationMs,
              });
              upsertItem(toolItem, true);
            }
            return;
          }

          if (evType === 'compaction/prune') {
            onUsage(null, null, { cleared: true });
            pendingPruneToolResultReplacement = true;
            return;
          }

          if (evType === 'compaction/start' || evType === 'compaction/end') {
            return;
          }

          if (evType === 'compaction/summary') {
            onUsage(null, null, { cleared: true });
            sawNativeCompactionSummary = true;
            const compactKey = String(data.compactionId || ev.seq || Date.now());
            const compactId = `${legTurnId}:compact:${compactKey}`;
            const wasDone = completedItemIds.has(compactId);
            upsertItem({ type: 'contextCompaction', id: compactId }, true);
            if (!wasDone) emit('thread/compacted', {});
            return;
          }

          if (evType === 'goal/change' && data.goal) {
            const goal = data.goal;
            const desc = String(goal.objective || '长程自主目标 (Goal)');
            const status = goal.phase === 'complete' ? 'completed' : goal.phase === 'active' ? 'in_progress' : 'pending';
            emit('turn/plan/updated', {
              explanation: `Goal (${data.operation || 'active'})`,
              plan: [{ step: desc, status }],
            });
            return;
          }

          if (evType === 'turn/start') {
            closeActiveMessageAsCommentary();
            rootNativeStatus = 'running';
            return;
          }

          if (evType === 'turn/end') {
            // A native round can end while children or a goal still run. Only
            // session/wait acknowledges quiescence of the owned execution.
            leadingMessageWhitespace = '';
            rootNativeStatus = 'idle';
            closeActiveReasoning();
            if (activeMessageId) {
              const prevMsg = itemsById.get(activeMessageId);
              if (prevMsg && !completedItemIds.has(prevMsg.id)) {
                prevMsg.phase = 'final_answer';
                upsertItem(prevMsg, true);
              }
            }
            const reason = data.reason && typeof data.reason === 'object' ? data.reason : {};
            if (['aborted', 'error', 'blocked'].includes(reason.kind)) armTerminalDeadline();
            if (reason.kind === 'aborted') turnStatus = 'interrupted';
            if (reason.kind === 'error' || reason.kind === 'blocked') {
              turnStatus = 'failed';
              turnError = {
                message: reason.error?.message || reason.message || `DeepSeek Harness turn ended with ${reason.kind}`,
                ...(upstream && { upstream }),
              };
            }
          }
          return;
        }

        if (method === 'session.query.completed') {
          if (!userCommandId || p.commandId !== userCommandId) {
            if (p.commandId) {
              earlyCommandCompletions.set(p.commandId, msg);
              while (earlyCommandCompletions.size > 16) earlyCommandCompletions.delete(earlyCommandCompletions.keys().next().value);
            }
            return;
          }
          earlyCommandCompletions.delete(userCommandId);
          if (['aborted', 'cancelled', 'canceled', 'interrupted', 'error', 'blocked'].includes(p.finishReason)) armTerminalDeadline();
          if (['aborted', 'cancelled', 'canceled', 'interrupted'].includes(p.finishReason)) turnStatus = 'interrupted';
          if (p.finishReason === 'error' || p.finishReason === 'blocked') {
            turnStatus = 'failed';
            turnError = {
              ...turnError, ...(upstream && { upstream }),
              message: p.finalResponse || turnError?.message || `DeepSeek Harness command ended with ${p.finishReason}`,
            };
          }
          closeActiveReasoning();
          const finalResp = typeof p.finalResponse === 'string' ? p.finalResponse.trim() : '';
          if (finalResp) {
            const mId = (activeMessageId && !needNewMessageSeg) ? activeMessageId : allocateMessageId();
            const existing = itemsById.get(mId) || {
              type: 'agentMessage',
              id: mId,
              text: '',
              phase: 'final_answer',
              memoryCitation: null,
              delivery: null,
              questions: null,
            };
            if (!existing.text) {
              leadingMessageWhitespace = '';
              existing.text = finalResp;
              upsertItem(existing, false);
              emit('item/agentMessage/delta', { itemId: mId, delta: finalResp });
            }
            upsertItem(existing, true);
          }
          if (p.finishReason === 'completed' && /^\/compact(?:\s|$)/i.test(currentPrompt.trim()) && !sawNativeCompactionSummary) {
            onUsage(null, null, { cleared: true });
            const compactId = `${legTurnId}:compact:cmd`;
            if (!completedItemIds.has(compactId)) {
              upsertItem({ type: 'contextCompaction', id: compactId }, true);
              emit('thread/compacted', {});
            }
          }
        }
      };

      let stdoutBuffer = '';
      const decoder = new StringDecoder('utf8');
      const handleRpcLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = encodedCredential && trimmed.includes(encodedCredential)
            ? JSON.parse(trimmed, (_, value) => scrub(value))
            : JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.id !== undefined && msg.method !== undefined) {
          handleServerRequest(msg);
          return;
        }
        if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
          const pending = pendingRpc.get(msg.id);
          if (pending) {
            lastActivityAt = Date.now();
            pendingRpc.delete(msg.id);
            if (msg.error) {
              pending.reject(Object.assign(new Error(msg.error.message || JSON.stringify(msg.error)), { code: 'DSH_RPC_REJECTED' }));
            } else {
              pending.resolve(msg.result);
            }
          }
          return;
        }
        if (typeof msg.method === 'string') {
          handleNotification(msg);
        }
      };

      child.stdout.on('data', (chunk) => {
        stdoutBuffer += decoder.write(chunk);
        for (;;) {
          const nl = stdoutBuffer.indexOf('\n');
          if (nl < 0) break;
          const line = stdoutBuffer.slice(0, nl);
          stdoutBuffer = stdoutBuffer.slice(nl + 1);
          handleRpcLine(line);
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderrText.length < 16384) stderrText += chunk.toString('utf8');
      });

      closePromise = new Promise((resolve, reject) => {
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(exitDrainTimer);
          for (const [, p] of pendingRpc) {
            p.reject(new Error(`DSH process exited (${outcome.signal || outcome.code})`));
          }
          pendingRpc.clear();
          resolve(outcome);
        };
        child.once('error', (err) => {
          if (settled) return;
          settled = true;
          for (const [, p] of pendingRpc) p.reject(err);
          pendingRpc.clear();
          reject(err);
        });
        child.once('exit', (code, signal) => {
          // Drain buffered final events, but never wait indefinitely for an
          // inherited pipe. Cleanup also reaches reparented group members.
          stallKillTimer ||= terminateChildProcessTree(child);
          exitDrainTimer = setTimeout(() => {
            child.stdout?.destroy(); child.stderr?.destroy();
            finish({ code, signal });
          }, Math.min(postResultGraceMs, 1000));
          exitDrainTimer.unref?.();
        });
        child.once('close', (code, signal) => finish({ code, signal }));
      });

      void closePromise.catch(() => {});

      const watchdogIntervalMs = Math.min(5_000, Math.max(40, Math.floor(Math.min(streamStallMs, toolStallMs) / 4)));
      stallWatchdogTimer = setInterval(() => {
        if (
          !initialized
          || legStalled
          || nativeTerminalSeen
          || isSteered()
          || runRecord.interrupted
          || this.shuttingDown
          || runRecord.shuttingDown
          || child.exitCode !== null
          || child.signalCode !== null
        ) {
          return;
        }
        if (this.pendingServerRequests({ threadId }).length > 0) {
          markProgress();
          return;
        }
        const now = Date.now();
        const procActivity = inspectChildTreeActivity(child.pid);
        if (procActivity.totalCpuTicks - lastCpuTicks >= 25) {
          lastCpuTicks = procActivity.totalCpuTicks;
          lastActivityAt = now;
        } else if (procActivity.totalCpuTicks > lastCpuTicks) {
          lastCpuTicks = procActivity.totalCpuTicks;
        }
        const hasActiveTool = procActivity.hasToolSubprocess || hasInProgressToolItem();
        // Allow the native stream timeout to report a bounded retry first.
        const effectiveStallMs = hasActiveTool ? toolStallMs : streamStallMs + Math.min(5000, Math.floor(streamStallMs / 4));
        progressBudgetExhausted = now - runRecord.lastDshProgressAt >= progressStallMs;
        if (progressBudgetExhausted || now - lastActivityAt >= effectiveStallMs) {
          if (turnStatus === 'completed') {
            turnStatus = 'failed';
            turnError = { message: progressBudgetExhausted ? 'DSH task made no progress before its recovery deadline' : 'DSH task stalled with no progress' };
          }
          legStalled = true;
          stallKillTimer = terminateChildProcessTree(child, { graceMs: 1200 });
        }
      }, watchdogIntervalMs);
      stallWatchdogTimer.unref?.();

      const normEffort = effectiveEffort ? String(effectiveEffort).toLowerCase() : '';
      const validDshEffort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(normEffort) ? normEffort : '';

      await sendRpc('initialize', {
        cwd: path.resolve(cwd),
        provider: dshProvider,
        model: currentModel.rawModel,
        ...(validDshEffort ? { reasoningEffort: validDshEffort } : {}),
        approvalRequests: Boolean(!autonomous && !sandboxReadOnly),
        capabilities: { userQuestions: Boolean(initialPlanMode || !autonomous || sandboxReadOnly) },
      });
      initialized = true;
      lastActivityAt = Date.now();
      if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) throw new Error('任务已停止');
      if (runRecord.dshInitializationRetryPending) {
        runRecord.dshInitializationRetryPending = false;
        emit('turn/progress', { progress: null });
      }

      if (ledgerBefore.dshSessionId) {
        try {
          await sendRpc('session/resume', { sessionId: activeSessionId });
        } catch (cause) {
          // A transient resume failure is not permission to send into an empty
          // new session with a prompt prepared for an existing conversation.
          throw Object.assign(new Error('Harness 会话恢复失败，原会话已保留；请稍后重试。'), {
            code: 'DSH_SESSION_RESUME_FAILED', cause,
          });
        }
        onSession(activeSessionId);
      }

      // Permission presets are durable session state in the official SDK.
      // Reapply the current Web mode after resume, before any user prompt.
      const permissionMode = sandboxReadOnly ? 'read-only' : (autonomous ? 'danger-full-access' : 'workspace-write');
      const permissionResult = await sendRpc('session/query', {
        sessionId: activeSessionId,
        contentBlocks: [{ type: 'text', text: `/permission ${permissionMode}` }],
      });
      if (permissionResult?.kind !== 'command' || permissionResult.execution?.result?.kind !== 'success') {
        throw new Error('DeepSeek Harness could not confirm the requested permission preset; no user prompt was sent.');
      }

      const trimmedPrompt = String(currentPrompt || '').trim();
      if (!trimmedPrompt.startsWith('/plan')) {
        if (mode === 'plan') {
          const planRes = await sendRpc('session/query', {
            sessionId: activeSessionId,
            contentBlocks: [{ type: 'text', text: '/plan' }],
          });
          if (planRes?.execution?.result?.kind === 'error' || (planRes?.kind === 'command' && planRes.execution?.result?.kind !== 'success')) {
            throw new Error(planRes?.execution?.result?.text || 'DeepSeek Harness could not enable plan mode; no user prompt was sent.');
          }
        } else {
          await sendRpc('session/query', {
            sessionId: activeSessionId,
            contentBlocks: [{ type: 'text', text: '/plan off' }],
          }).catch(() => {});
        }
      }

      const contentBlocks = [];
      if (Array.isArray(currentImageFiles) && currentImageFiles.length) {
        for (const imgPath of currentImageFiles) {
          if (typeof imgPath !== 'string' || !imgPath.trim()) continue;
          if (!isSupportedRasterImageFile(imgPath)) continue;
          try {
            const buf = await readFile(imgPath);
            const mimeType = detectSupportedImageMimeType(buf);
            if (!mimeType) continue;
            contentBlocks.push({
              type: 'image',
              data: buf.toString('base64'),
              mimeType,
              name: path.basename(imgPath),
            });
          } catch {}
        }
      }
      contentBlocks.push({
        type: 'text',
        text: currentPrompt || 'Continue',
      });

      const queryRes = await sendRpc('session/query', {
        sessionId: activeSessionId,
        contentBlocks,
      }, { onWrite: () => { userPromptSubmitted = true; } }).catch(error => {
        // A matched RPC rejection leaves the input available for a retry.
        // A timeout or broken pipe after write has unknown delivery status.
        if (error.code === 'DSH_RPC_REJECTED') userPromptSubmitted = false;
        throw error;
      });
      // A locally allocated UUID, setup commands and a successful stdin write
      // are not receipts. Only publish a new root once the SDK accepts input.
      // Older Harness builds report "turn" for a queued prompt.
      userPromptAccepted = (queryRes?.kind === 'prompt' && Boolean(queryRes.messageId))
        || queryRes?.kind === 'turn'
        || (queryRes?.kind === 'command' && Boolean(queryRes.execution?.commandId || queryRes.execution?.result?.kind === 'success'));
      if (!userPromptAccepted) throw new Error('Harness 未确认接收本轮输入，未推进会话同步位置。');
      if (!ledgerBefore.dshSessionId) onSession(activeSessionId);
      if (queryRes?.kind === 'command') {
        userCommandId = queryRes.execution?.commandId || null;
        const earlyCompletion = earlyCommandCompletions.get(userCommandId);
        if (earlyCompletion) handleNotification(earlyCompletion);
      }

      for (;;) {
        await sendRpc('session/wait', { sessionId: activeSessionId });
        if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown || isSteered()) break;
        // SDK wait joins descendants; the public goals/jobs registries cover
        // armed continuation and owned jobs between native rounds.
        if (![...backgroundSnapshots.values()].some(dshHasBackgroundWork)) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      armTerminalDeadline();
      await sendRpc('shutdown', {}).catch(() => {});

      const closeOutcome = await closePromise;
      exitSignal = closeOutcome.signal || null;

      stdoutBuffer += decoder.end();
      if (stdoutBuffer.trim()) {
        handleRpcLine(stdoutBuffer);
      }

      closeActiveReasoning();
      if (activeMessageId) {
        const prevMsg = itemsById.get(activeMessageId);
        if (prevMsg && !completedItemIds.has(prevMsg.id)) {
          prevMsg.phase = 'final_answer';
          upsertItem(prevMsg, true);
        }
      }

      if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
        turnStatus = 'interrupted';
      } else if (
        !isSteered()
        && !legStalled
        && !hasPendingSteers()
        && closeOutcome.code !== 0
        && turnStatus === 'completed'
        && !nativeTerminalSeen
      ) {
        turnStatus = 'failed';
        turnError = { message: stderrText.trim() || `dsh exited with ${exitSignal ? `signal ${exitSignal}` : `code ${closeOutcome.code}`}` };
      }
    } catch (error) {
      if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
        turnStatus = 'interrupted';
      } else if (!nativeTerminalSeen && !isSteered() && !legStalled && !hasPendingSteers()) {
        turnStatus = 'failed';
        initializationTimedOut = !initialized && error.code === 'DSH_INITIALIZE_TIMEOUT';
        turnError = {
          message: error.message || stderrText.trim() || String(error),
        };
      }
    } finally {
      clearTimeout(terminalTimer);
      // Always reap the owned group, even when the root already exited or its
      // pipes closed early. Do not cancel SIGKILL escalation before descendants
      // have exited. No other process group is eligible for these signals.
      if (child) {
        const reapTimer = terminateChildProcessTree(child);
        const deadline = Date.now() + 1200;
        while (Date.now() < deadline && (child.exitCode === null && child.signalCode === null || signalOwnedProcessGroup(child, 0))) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        signalOwnedProcessGroup(child, 'SIGKILL');
        if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch {} }
        child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
        await Promise.race([
          closePromise?.catch(() => {}),
          new Promise(resolve => { const timer = setTimeout(resolve, 1000); timer.unref?.(); }),
        ]);
        clearTimeout(reapTimer);
      }
      clearTimeout(exitDrainTimer);
      if (stallWatchdogTimer) {
        clearInterval(stallWatchdogTimer);
        stallWatchdogTimer = null;
      }
      if (stallKillTimer) {
        clearTimeout(stallKillTimer);
        stallKillTimer = null;
      }
      this.#clearPendingServerRequestsForTurn(turnId);
      setChild(null);
      if (patchFile) {
        await rm(patchFile, { force: true }).catch(() => {});
      }
      if (turnPluginFile) {
        await rm(turnPluginFile, { force: true }).catch(() => {});
      }
    }

    if (turnError) {
      turnError.message = scrub(turnError.message);
      if (upstream && !turnError.upstream) turnError.upstream = upstream;
    }
    return {
      turnStatus,
      turnError,
      legStalled,
      exitSignal,
      completedSteps,
      progressBudgetExhausted,
      initializationTimedOut,
      userPromptSubmitted,
      userPromptAccepted,
      nativeRetriesExhausted: turnStatus === 'failed' && Number(lastNativeRetry?.maxRetries) > 0
        && Number(lastNativeRetry?.retry) >= Number(lastNativeRetry?.maxRetries),
    };
  }

  async #waitForCustomUpstreamRecovery(currentModel, { isTransportError = false, isRateLimitError = false, runRecord, hasPendingSteers }) {
    const isStopped = () => Boolean(runRecord?.interrupted || this.shuttingDown || runRecord?.shuttingDown || hasPendingSteers?.());
    const sleepInterruptible = async (ms) => {
      const deadline = Date.now() + Math.max(0, ms);
      while (Date.now() < deadline && !isStopped()) {
        await new Promise((r) => setTimeout(r, Math.min(250, Math.max(20, deadline - Date.now()))));
      }
    };
    if (isRateLimitError) {
      const rateLimitBackoffMs = finiteNonNegInt(this.env.CWEB_EXTERNAL_RATELIMIT_BACKOFF_MS) ?? 35_000;
      await sleepInterruptible(rateLimitBackoffMs);
      return;
    }
    const defaultInitialMs = isTransportError ? 4_000 : 1_500;
    const initialBackoffMs = finiteNonNegInt(this.env.CWEB_EXTERNAL_TRANSPORT_BACKOFF_MS) ?? defaultInitialMs;
    await sleepInterruptible(initialBackoffMs);
    if (isStopped() || currentModel?.platform !== 'custom') return;

    const provider = this.customProviders.get(currentModel.providerId || currentModel.customProviderId);
    const fetchFn = this._customFetch || globalThis.fetch;
    if (!provider?.baseUrl || typeof fetchFn !== 'function') {
      if (isTransportError && this.env.CWEB_EXTERNAL_TRANSPORT_BACKOFF_MS === undefined) {
        await sleepInterruptible(10_000);
      }
      return;
    }

    const maxProbeWaitMs = finiteNonNegInt(this.env.CWEB_EXTERNAL_UPSTREAM_PROBE_MAX_MS) ?? 75_000;
    if (maxProbeWaitMs <= 0) return;
    const probeDeadline = Date.now() + maxProbeWaitMs;
    if (!provider.apiKey || provider.enabled === false || provider.source === 'catalog') return;
    const targetUrl = discoveryEndpoint(provider);
    const headers = { accept: 'application/json', ...discoveryHeaders(provider) };

    while (Date.now() < probeDeadline && !isStopped()) {
      try {
        const resp = await fetchFn(targetUrl, {
          method: 'GET',
          headers, redirect: 'error',
          signal: AbortSignal.timeout(4_000),
        });
        await resp?.body?.cancel?.().catch(() => {});
        if (resp && Number(resp.status) > 0 && Number(resp.status) < 500) {
          return;
        }
      } catch {
        // Tunnel or upstream still reconnecting; wait and retry probe.
      }
      await sleepInterruptible(finitePosInt(this.env.CWEB_EXTERNAL_UPSTREAM_PROBE_INTERVAL_MS, 2_500));
    }
  }

  async #recoverAgyFinalAnswer({ poolKey, resolvePromptTranscript, canSettlePrompt, emitLiveUsage, legTurnId }) {
    const prompt = '上一轮已结束但没有返回正文。仅根据本会话已有的结果，直接给出上一条用户请求的最终答复。禁止调用工具、修改文件或重新执行任务。若信息不足，请明确说明。';
    const file = resolvePromptTranscript();
    const before = file ? await statFile(file).catch(() => null) : null;
    if (!canSettlePrompt()) return '';
    const submittedAt = Date.now();
    let text = '';
    let toolAttempt = false;
    const result = await this.agyAcpPool.runPrompt(poolKey, {
      promptBlocks: [{ type: 'text', text: prompt }],
      timeoutMs: 90_000,
      // No onServerRequest handler: ACP denies permissions and elicitation.
      onSessionUpdate: update => {
        if (update?.sessionUpdate === 'agent_message_chunk') {
          text += typeof update.content === 'string' ? update.content : (update.content?.text || '');
        } else if (!toolAttempt && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
          toolAttempt = true;
          this.agyAcpPool.cancelActivePrompt(poolKey);
        }
      },
    });
    if (result?.usage) emitLiveUsage(result.usage, legTurnId + ':answer-recovery', { isSummary: true, numTurns: 1 });
    if (toolAttempt || result?.stopReason !== 'end_turn' || !canSettlePrompt()) return '';
    if (text.trim()) return text;
    return file ? readAgyFinalReply(file, { prompt, submittedAt, before }).catch(() => '') : '';
  }

  async #runAgyAcpLeg({
    threadId,
    turnId,
    legTurnId,
    stateDir,
    binary,
    cwd,
    currentModel,
    currentEffort,
    currentPrompt,
    userSlashCommand = false,
    currentAttachedFiles = [],
    currentImageFiles = [],
    ledgerBefore,
    autonomous,
    collectionScope,
    baseEnv,
    mode,
    systemPromptAppend = '',
    sandboxReadOnly = false,
    runRecord,
    itemsById,
    completedItemIds,
    upsertItem,
    emit,
    emitLiveUsage,
    agyState,
    agyTranscriptTailer,
    pollAgyTranscript,
    syncLiveAgySwarm,
    streamStallMs,
    toolStallMs,
    isSteered,
    hasPendingSteers,
    scheduleSteerPivot,
    hasInProgressToolItem,
    setNewSessionId,
    setCurrentCancelAcpPrompt,
    rebuildPromptAfterSessionReset = null,
  }) {
    const poolKey = this.runKey(threadId, stateDir);
    let turnStatus = 'completed';
    let turnError = null;
    let legStalled = false;
    let exitSignal = null;
    let initializationTimedOut = false;
    let userPromptSubmitted = false;
    let transcriptPollTimer = null;
    let stallWatchdogTimer = null;
    let lastActivityAt = Date.now();
    let lastTranscriptBytes = agyTranscriptTailer?.getByteOffset?.() || 0;
    let lastCpuTicks = 0;

    // Transport chatter and AGY telemetry are not task progress. In particular,
    // stderr continues while a reactive command is stuck awaiting an approval
    // that the CLI never forwards outside session/prompt.
    const markAcpActivity = (kind) => {
      if (!kind || ['server_request', 'rpc_result', 'user_message_chunk',
        'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(kind)) {
        lastActivityAt = Date.now();
      }
    };

    const segEmitter = createAgySegmentEmitter({
      turnId: legTurnId,
      state: agyState,
      itemsById,
      completedItemIds,
      upsertItem,
      emit,
    });

    const cancelActiveAcpPrompt = () => {
      this.agyAcpPool.cancelActivePrompt(poolKey, { graceMs: 4_000 });
    };
    setCurrentCancelAcpPrompt(cancelActiveAcpPrompt);
    runRecord.cancelActiveAcpPrompt = cancelActiveAcpPrompt;

    let entry = null;
    let promptResult = null;
    let submittedPrompt = null;
    let userCancelledInteraction = false;
    let answerRecovery = false;
    const resolvePromptTranscript = () => this.resolveAgyFullTranscriptPath(entry?.agySessionId, {
      collectionScope,
      extraGeminiDir: entry?.targetGemini,
    });
    const canFinishTurn = () => !legStalled && !runRecord.interrupted
      && !this.shuttingDown && !runRecord.shuttingDown && !isSteered() && !hasPendingSteers();
    const canSettlePrompt = () => !entry?.closed && canFinishTurn();
    try {
      if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
        return {
          initializationTimedOut: false,
          userPromptSubmitted: false,
          turnStatus: 'interrupted',
          turnError: null,
          legStalled: false,
          exitSignal: null,
          completedSteps: 0,
        };
      }

      const desiredSessionId = String(runRecord.sessionId || ledgerBefore.agySessionId || '');
      let activeMode = mode;
      let planArtifactSeenInTurn = null;
      const exitAgyPlanModeIntoExecution = () => {
        if (activeMode !== 'plan') return;
        activeMode = 'default';
        if (!sandboxReadOnly) runRecord.sharedMcpLease?.setReadOnly?.(false);
        void this.updateLedger(threadId, stateDir, (latest) => {
          if (!latest.externalCollaborationMode && !latest.agyPlanAwaitingApproval) return false;
          latest.externalCollaborationMode = null;
          latest.agyPlanAwaitingApproval = false;
        }).catch(() => {});
        this.publishNotification?.({
          method: 'thread/settings/updated',
          params: {
            threadId,
            collaborationMode: {
              mode: 'default',
              settings: {
                model: currentModel.fullModel,
                reasoning_effort: currentEffort || null,
                developer_instructions: null,
              },
            },
          },
        });
      };
      const onServerRequest = async (method, params) => {
        lastActivityAt = Date.now();
        if (isSteered() || runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
          return method === 'elicitation/create' ? { action: 'cancel' } : { outcome: { outcome: 'cancelled' } };
        }
        if (method === 'session/request_permission') {
          const tc = params?.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
          const { rawName, args } = inferAgyAcpToolIdentity(tc);
          const options = Array.isArray(params?.options) ? params.options : [];
          const kindLower = String(tc.kind || '').toLowerCase();
          const permTargetPath = String(args.Path || args.TargetFile || args.path || args.file_path || args.filePath || tc.title || '');
          const isPlanArtifactWrite = isAgyPlanArtifactPath(permTargetPath, entry?.targetGemini);
          const isPlanFileMutation = activeMode === 'plan' && !isPlanArtifactWrite && (
            kindLower === 'edit'
            || kindLower === 'delete'
            || /^(?:write_file|edit_file|delete_file|create_file|multi_edit)$/i.test(String(rawName || ''))
          );
          if (sandboxReadOnly || isPlanFileMutation) {
            return pickAgyPermissionOutcome(options, 'decline', { autonomous: false, sandboxReadOnly: true, mode: activeMode });
          }
          if (autonomous && !sandboxReadOnly) {
            return pickAgyPermissionOutcome(options, null, { autonomous: true, sandboxReadOnly: false, mode: activeMode });
          }
          const reqKey = `ext-req-${legTurnId}-${randomUUID().slice(0, 8)}`;
          const { diffs: acpApprovalDiffs } = extractAgyAcpToolOutput(tc);
          const approvalDiffs = acpApprovalDiffs.length > 0
            ? acpApprovalDiffs
            : buildEditArgsPreviewDiffs(args, { toolName: rawName, kind: kindLower });
          const isFileChangeApproval = kindLower === 'edit'
            || kindLower === 'delete'
            || /^(?:write_file|edit_file|delete_file|create_file|multi_edit|replace_file_content|multi_replace_file_content)$/i.test(String(rawName || ''))
            || approvalDiffs.length > 0;
          const targetCwd = String(args.Cwd || args.cwd || cwd);
          const primaryPath = String(
            approvalDiffs[0]?.path
            || args.Path
            || args.TargetFile
            || args.path
            || args.file_path
            || args.filePath
            || '',
          ).trim();
          const commandText = String(args.CommandLine || args.command_line || args.command || tc.title || rawName || 'tool');
          const reason = String(
            params?.reason
            || tc.title
            || (isFileChangeApproval
              ? `允许 Antigravity 修改 ${primaryPath || rawName || '文件'}`
              : `允许 Antigravity 执行 ${commandText}`),
          );
          const autoReview = extractAgyAutoReview(params) || extractAgyAutoReview(tc);
          const itemId = tc.toolCallId
            ? `${legTurnId}:${isFileChangeApproval ? 'acp-file' : 'acp-cmd'}:${tc.toolCallId}`
            : `${legTurnId}:approval:${reqKey}`;
          const wireRequest = isFileChangeApproval
            ? {
                id: reqKey,
                method: 'item/fileChange/requestApproval',
                params: {
                  threadId,
                  turnId,
                  itemId,
                  grantRoot: primaryPath || targetCwd,
                  reason,
                  ...(approvalDiffs.length > 0 ? { changes: approvalDiffs } : {}),
                  ...(autoReview ? { autoReview } : {}),
                },
              }
            : {
                id: reqKey,
                method: 'item/commandExecution/requestApproval',
                params: {
                  threadId,
                  turnId,
                  itemId,
                  command: commandText,
                  cwd: targetCwd,
                  reason,
                  ...(autoReview ? { autoReview } : {}),
                },
              };
          const userResp = await new Promise((resolve) => {
            this.pendingServerRequestsMap.set(reqKey, {
              id: reqKey,
              stateDir: runRecord?.stateDir || stateDir,
              threadId,
              turnId,
              message: wireRequest,
              wireRequest,
              resolve,
              reject: () => resolve({ decision: 'cancel' }),
            });
            this.publishServerRequest?.(wireRequest);
          });
          lastActivityAt = Date.now();
          const outcome = pickAgyPermissionOutcome(options, userResp?.decision, { autonomous: false, sandboxReadOnly, mode: activeMode });
          if (outcome?.outcome?.outcome === 'cancelled' || outcome?.outcome?.outcome === 'declined') {
            userCancelledInteraction = true;
          }
          return outcome;
        }
        if (method === 'elicitation/create') {
          const normalizedQuestions = normalizeAgyElicitationQuestions(params);
          const reqKey = `ext-req-${legTurnId}-${randomUUID().slice(0, 8)}`;
          const wireRequest = {
            id: reqKey,
            method: 'item/tool/requestUserInput',
            params: {
              threadId,
              turnId,
              itemId: `${legTurnId}:question:${reqKey}`,
              questions: normalizedQuestions,
            },
          };
          const userResp = await new Promise((resolve) => {
            this.pendingServerRequestsMap.set(reqKey, {
              id: reqKey,
              stateDir: runRecord?.stateDir || stateDir,
              threadId,
              turnId,
              message: wireRequest,
              wireRequest,
              resolve,
              reject: () => resolve({ cancelled: true, answers: {} }),
            });
            this.publishServerRequest?.(wireRequest);
          });
          lastActivityAt = Date.now();
          const content = buildAgyElicitationContent(params, userResp);
          if (content?.action && content.action !== 'accept') {
            userCancelledInteraction = true;
          }
          return content;
        }
        throw Object.assign(new Error(`Unsupported ACP server request: ${method}`), { rpcCode: -32601 });
      };

      let resetSessionForPromptRetry = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const isImageRetry = attempt > 0 && !resetSessionForPromptRetry;
        const baseMediaFiles = currentAttachedFiles.length ? currentAttachedFiles : currentImageFiles;
        const attemptImageFiles = isImageRetry ? [] : currentImageFiles;
        const attemptMediaFiles = isImageRetry ? [] : baseMediaFiles;
        const attemptPrompt = (isImageRetry && baseMediaFiles.length > 0)
          ? `${currentPrompt}\n\n[系统自动修复提示：附带的多模态媒体数据损坏或无法被模型接口解析，已自动剥离无效媒体字节；请直接根据上述文本与工作区文件路径继续处理。]`
          : currentPrompt;
        const attemptDesiredSessionId = resetSessionForPromptRetry
          ? ''
          : String(runRecord.sessionId || desiredSessionId || '');

        try {
          entry = await this.agyAcpPool.ensureTurnSession({
            poolKey,
            binary,
            cwd,
            stateDir,
            hostGemini: this.getGeminiHome(),
            collectionScope,
            baseEnv,
            sharedMcpEnv: runRecord.sharedMcpLease?.env || null,
            desiredSessionId: attemptDesiredSessionId,
            rawModel: currentModel.rawModel,
            effort: currentEffort,
            mode,
            autonomous,
            sandboxReadOnly,
            systemPromptAppend,
            attachedFiles: currentAttachedFiles.length ? currentAttachedFiles : attemptImageFiles,
            imageFiles: attemptImageFiles,
          });
        } catch (error) {
          if (error?.code === 'AGY_ACP_INITIALIZE_TIMEOUT') {
            initializationTimedOut = true;
            return {
              initializationTimedOut: true,
              userPromptSubmitted: false,
              turnStatus: 'failed',
              turnError: { message: error.message || 'Antigravity ACP initialize timed out' },
              legStalled: false,
              exitSignal: null,
              completedSteps: 0,
            };
          }
          throw error;
        }

        runRecord.child = entry.child;
        let effectiveAttemptPrompt = attemptPrompt;
        if (entry.sessionResetFromMissing || resetSessionForPromptRetry) {
          entry.sessionResetFromMissing = false;
          resetSessionForPromptRetry = false;
          if (ledgerBefore && typeof ledgerBefore === 'object') {
            ledgerBefore.agySessionId = null;
          }
          if (typeof rebuildPromptAfterSessionReset === 'function') {
            // The new session has received nothing. Persist this before any
            // checkpoint can associate the replacement ID with the old cursor.
            await this.updateLedger(threadId, stateDir, (latest) => {
              latest.lastAgySyncedTurnCount = 0;
              latest.agySeededWithCompactSummary = false;
              latest.handoffPositions.agy = { needsSeed: true, failedAttempt: turnId };
            });
            runRecord.rebuildingHandoff = true;
            const { prompt, ...sync } = await rebuildPromptAfterSessionReset();
            currentPrompt = prompt;
            effectiveAttemptPrompt = prompt;
            runRecord.pendingSync = sync;
          }
        }
        if (entry.agySessionId) {
          setNewSessionId(entry.agySessionId);
        }

        if (isSteered() || hasPendingSteers() || runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
          return {
            initializationTimedOut: false,
            userPromptSubmitted: false,
            turnStatus: (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) ? 'interrupted' : 'completed',
            turnError: null,
            legStalled: false,
            exitSignal: null,
            completedSteps: 0,
          };
        }

        lastActivityAt = Date.now();
        lastCpuTicks = inspectChildTreeActivity(entry.child.pid).toolCpuTicks;
        if (transcriptPollTimer) {
          clearInterval(transcriptPollTimer);
          transcriptPollTimer = null;
        }
        if (agyTranscriptTailer) {
          transcriptPollTimer = setInterval(() => {
            void pollAgyTranscript();
          }, 350);
          transcriptPollTimer.unref?.();
        }

        const watchdogIntervalMs = Math.min(5_000, Math.max(40, Math.floor(Math.min(streamStallMs, toolStallMs) / 4)));
        if (stallWatchdogTimer) {
          clearInterval(stallWatchdogTimer);
          stallWatchdogTimer = null;
        }
        stallWatchdogTimer = setInterval(() => {
          if (
            legStalled
            || isSteered()
            || runRecord.interrupted
            || this.shuttingDown
            || runRecord.shuttingDown
            || entry.closed
            || entry.child.exitCode !== null
            || entry.child.signalCode !== null
          ) {
            return;
          }
          const now = Date.now();
          if (this.pendingServerRequests({ threadId }).length > 0) {
            lastActivityAt = now;
            return;
          }
          if (agyTranscriptTailer) {
            const curBytes = agyTranscriptTailer.getByteOffset?.() || 0;
            if (curBytes > lastTranscriptBytes) {
              lastTranscriptBytes = curBytes;
              lastActivityAt = now;
            }
          }
          if (agyState.lastBackgroundLogActivityAt > lastActivityAt) {
            lastActivityAt = agyState.lastBackgroundLogActivityAt;
          }
          const procActivity = inspectChildTreeActivity(entry.child.pid);
          if (procActivity.toolCpuTicks - lastCpuTicks >= 25) {
            lastActivityAt = now;
          }
          lastCpuTicks = procActivity.toolCpuTicks;
          const effectiveStallMs = computeAgyEffectiveStallMs(agyState, {
            procActivity,
            hasActiveToolItem: hasInProgressToolItem(),
            streamStallMs,
            toolStallMs,
            now,
          });
          if (now - lastActivityAt >= effectiveStallMs) {
            legStalled = true;
            void this.agyAcpPool.evictAndKill(poolKey, { preserveLease: true });
          }
        }, watchdogIntervalMs);
        stallWatchdogTimer.unref?.();

        const itemsCountBeforeAttempt = itemsById.size;
        let recoverableImageErrorText = '';
        let promptRpcError = null;
        let promptSessionNotFoundError = null;
        const promptBlocks = await buildAgyPromptBlocks(effectiveAttemptPrompt, attemptMediaFiles, {
          agentCapabilities: entry.agentCapabilities,
        });
        const transcriptPath = resolvePromptTranscript();
        const before = transcriptPath ? await statFile(transcriptPath).catch(() => null) : null;
        if (!canSettlePrompt()) break;
        try {
          promptResult = await this.agyAcpPool.runPrompt(poolKey, {
            promptBlocks,
            onWrite: () => {
              userPromptSubmitted = true;
              lastActivityAt = Date.now();
              submittedPrompt = {
                prompt: promptBlocks.at(-1)?.text || effectiveAttemptPrompt,
                submittedAt: lastActivityAt,
                transcriptPath,
                before,
              };
              if (hasPendingSteers()) {
                scheduleSteerPivot();
              }
            },
            onActivity: markAcpActivity,
            onSessionUpdate: (upd) => {
              markAcpActivity(upd?.sessionUpdate);
              if (upd?.sessionUpdate === 'current_mode_update' && typeof upd.currentModeId === 'string') {
                const nextMode = upd.currentModeId === 'plan' ? 'plan' : 'default';
                if (activeMode === 'plan' && nextMode !== 'plan') {
                  exitAgyPlanModeIntoExecution();
                } else {
                  activeMode = nextMode;
                }
              } else if (activeMode === 'plan' && (upd?.sessionUpdate === 'tool_call' || upd?.sessionUpdate === 'tool_call_update')) {
                const rawInput = upd.rawInput && typeof upd.rawInput === 'object' ? upd.rawInput : {};
                const updPath = String(rawInput.Path || rawInput.TargetFile || rawInput.path || rawInput.file_path || rawInput.filePath || upd.title || '');
                const updKind = String(upd.kind || '').toLowerCase();
                const isArtifact = isAgyPlanArtifactPath(updPath, entry?.targetGemini);
                const requestsFeedback = Boolean(rawInput?.ArtifactMetadata?.RequestFeedback === true);
                if (requestsFeedback || (isArtifact && /(?:^|\/)[^/]*plan[^/]*\.md$/i.test(updPath.replace(/\\/g, '/')))) {
                  const firstSeen = !planArtifactSeenInTurn;
                  planArtifactSeenInTurn = {
                    path: updPath,
                    summary: String(rawInput?.ArtifactMetadata?.Summary || '').trim(),
                  };
                  if (firstSeen) {
                    void this.updateLedger(threadId, stateDir, (latest) => {
                      if (latest.agyPlanAwaitingApproval) return false;
                      latest.agyPlanAwaitingApproval = true;
                    }).catch(() => {});
                  }
                } else if (
                  ledgerBefore?.agyPlanAwaitingApproval
                  && !planArtifactSeenInTurn
                  && (updKind === 'edit' || updKind === 'delete')
                  && updPath
                  && !isArtifact
                ) {
                  exitAgyPlanModeIntoExecution();
                }
              }
              if (isSteered()) return;
              if (
                attempt === 0
                && upd?.sessionUpdate === 'agent_message_chunk'
                && itemsById.size === itemsCountBeforeAttempt
                && !agyState.activeMessageId
              ) {
                const chunkText = typeof upd.content === 'string'
                  ? upd.content
                  : (typeof upd.content?.text === 'string' ? upd.content.text : '');
                if (recoverableImageErrorText || RECOVERABLE_AGY_IMAGE_ERROR_RE.test(chunkText)) {
                  recoverableImageErrorText += chunkText;
                  return;
                }
              }
              this.#handleAgyAcpSessionUpdate({
                update: upd,
                turnId: legTurnId,
                cwd,
                toolStallMs,
                itemsById,
                completedItemIds,
                upsertItem,
                emit,
                onUsage: (usage, stepKey, meta = {}) => {
                  emitLiveUsage(usage, `${legTurnId}:${stepKey || 'step'}`, meta);
                },
                agyState,
                segEmitter,
                runRecord,
              });
              if (agyTranscriptTailer) void pollAgyTranscript();
            },
            onServerRequest,
          });
        } catch (err) {
          if (attempt === 0 && RECOVERABLE_AGY_IMAGE_ERROR_RE.test(err?.message || String(err))) {
            promptRpcError = err;
          } else if (
            attempt === 0
            && isAgySessionNotFoundError(err)
            && itemsById.size === itemsCountBeforeAttempt
          ) {
            promptSessionNotFoundError = err;
          } else {
            throw err;
          }
        }

        if (transcriptPollTimer) {
          clearInterval(transcriptPollTimer);
          transcriptPollTimer = null;
        }

        if (attempt === 0 && promptSessionNotFoundError) {
          if (stallWatchdogTimer) {
            clearInterval(stallWatchdogTimer);
            stallWatchdogTimer = null;
          }
          const canRetry = !isSteered()
            && !hasPendingSteers()
            && !runRecord.interrupted
            && !this.shuttingDown
            && !runRecord.shuttingDown;
          if (canRetry) {
            // AGY CLI 1.5.23 returns JSON-RPC -32002 on session/prompt when a warm session's
            // underlying conversation was deleted/missing. Reset the session and retry once
            // with ledger-hydrated context so the user turn completes seamlessly.
            await this.agyAcpPool.resetSessionKeepWorker(poolKey).catch(() => {});
            runRecord.sessionId = '';
            if (ledgerBefore && typeof ledgerBefore === 'object') {
              ledgerBefore.agySessionId = null;
            }
            userPromptSubmitted = false;
            submittedPrompt = null;
            resetSessionForPromptRetry = true;
            continue;
          }
          throw promptSessionNotFoundError;
        }

        if (attempt === 0 && (recoverableImageErrorText || promptRpcError)) {
          if (stallWatchdogTimer) {
            clearInterval(stallWatchdogTimer);
            stallWatchdogTimer = null;
          }
          const canRetry = !isSteered()
            && !hasPendingSteers()
            && !runRecord.interrupted
            && !this.shuttingDown
            && !runRecord.shuttingDown;
          if (canRetry) {
            const targetSid = String(entry?.agySessionId || runRecord.sessionId || desiredSessionId || '').trim();
            await this.agyAcpPool.evictAndKill(poolKey, { preserveLease: true });
            entry = null;
            const healRes = targetSid
              ? await sanitizeAgyConversationMedia(targetSid, {
                  geminiHomes: [this.getGeminiHome(), collectionScope?.client?.collectionPaths?.geminiHome],
                  stripLatestUserMedia: true,
                }).catch(() => ({ modifiedSteps: 0 }))
              : { modifiedSteps: 0 };
            if ((healRes?.modifiedSteps || 0) > 0 || attemptMediaFiles.length > 0) {
              continue;
            }
          }
          if (promptRpcError) throw promptRpcError;
          if (recoverableImageErrorText) {
            segEmitter.closeActiveReasoning();
            segEmitter.appendMessageDelta(recoverableImageErrorText);
          }
        }
        break;
      }

      if (promptResult?.usage && typeof promptResult.usage === 'object') {
        emitLiveUsage(promptResult.usage, `${legTurnId}:acp-result`, { isSummary: true, numTurns: 1 });
      }

      await this.#awaitAgyReactiveWakeups({
        poolKey,
        agySessionId: entry?.agySessionId || runRecord.sessionId || '',
        extraGeminiDir: entry?.targetGemini || '',
        promptResult,
        legTurnId,
        cwd,
        toolStallMs,
        collectionScope,
        runRecord,
        itemsById,
        completedItemIds,
        upsertItem,
        emit,
        emitLiveUsage,
        agyState,
        segEmitter,
        agyTranscriptTailer,
        pollAgyTranscript,
        syncLiveAgySwarm,
        onServerRequest,
        isSteered,
        hasPendingSteers,
        isStalled: () => legStalled,
        markActivity: markAcpActivity,
      });

      if (agyTranscriptTailer) {
        await pollAgyTranscript();
        await syncLiveAgySwarm().catch(() => {});
      }

      const waitingForWork = agyState.activeAsyncWaits.size > 0 || agyState.pendingBackgroundTasks.size > 0
        || hasInProgressToolItem() || this.pendingServerRequests({ threadId }).length > 0;
      agyState.activeAsyncWaits.clear();
      if (agyState.pendingBackgroundTasks.size > 0) {
        for (const bg of [...agyState.pendingBackgroundTasks.values()]) {
          // Exiting the waiter is not evidence that its command succeeded.
          completeAgyPendingBackgroundTask(agyState, bg, { itemsById, completedItemIds, upsertItem, exitCode: legStalled ? 124 : 130 });
        }
      }

      if (submittedPrompt && promptResult?.stopReason === 'end_turn' && canSettlePrompt()) {
        const messageId = `${legTurnId}:message`;
        const hasAnswer = itemsById.get(agyState.activeMessageId)?.text?.trim() || [...itemsById.values()].some((item) =>
          item.type === 'agentMessage' && item.phase === 'final_answer' && item.text?.trim()
          && (item.id === messageId || item.id.startsWith(`${messageId}:`)));
        if (!hasAnswer) {
          const file = resolvePromptTranscript();
          let reply = file ? await readAgyFinalReply(file, {
            ...submittedPrompt,
            before: file === submittedPrompt.transcriptPath ? submittedPrompt.before : null,
          }).catch(() => '') : '';
          const expectsAnswer = !userSlashCommand && !submittedPrompt.prompt.trimStart().startsWith('/')
            && !userCancelledInteraction && !planArtifactSeenInTurn && !waitingForWork;
          if (!reply && expectsAnswer && canSettlePrompt() && entry?.agySessionId && !runRecord.answerRecoveryAttempted) {
            runRecord.answerRecoveryAttempted = true;
            answerRecovery = true;
            clearInterval(transcriptPollTimer);
            clearInterval(stallWatchdogTimer);
            const sessionId = entry.agySessionId;
            entry = null;
            runRecord.child = null;
            emit('turn/progress', { progress: { kind: 'retry', code: 'AGY_FINAL_REPLY_MISSING', retry: 1, maxRetries: 1 } });
            try {
              // The ordinary ACP worker can bypass permission callbacks. Replace
              // it with a restricted worker resuming only the same conversation.
              entry = await this.agyAcpPool.ensureTurnSession({
                poolKey, binary, cwd, stateDir, hostGemini: this.getGeminiHome(), collectionScope,
                baseEnv: this.#buildCleanOAuthEnv(), desiredSessionId: sessionId,
                rawModel: currentModel.rawModel, effort: currentEffort, textOnly: true,
              });
              runRecord.child = entry.child;
              if (entry.agySessionId === sessionId && canSettlePrompt()) {
                reply = await this.#recoverAgyFinalAnswer({
                  poolKey, resolvePromptTranscript, canSettlePrompt, emitLiveUsage, legTurnId,
                });
              }
            } catch (error) {
              if (canFinishTurn()) console.warn('[agy] final answer recovery failed', error?.code || error?.name);
            }
          }
          if (canFinishTurn()) {
            if (reply?.trim()) {
              segEmitter.closeActiveReasoning();
              segEmitter.discardBlankPrefix();
              segEmitter.appendMessageDelta(reply);
            } else if (expectsAnswer) {
              turnStatus = 'failed';
              turnError = {
                code: 'AGY_FINAL_REPLY_MISSING',
                message: 'Antigravity 未返回可显示的最终答复，已保留本轮执行记录。请先查看已完成的操作。',
              };
            }
          }
        }
      }

      segEmitter.closeActiveReasoning();
      if (agyState.activeMessageId) {
        const prevMsg = itemsById.get(agyState.activeMessageId);
        if (prevMsg && !completedItemIds?.has(prevMsg.id)) {
          if (!prevMsg.phase) {
            prevMsg.phase = (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown || isSteered())
              ? 'commentary'
              : 'final_answer';
          }
          upsertItem(prevMsg, true);
        }
        agyState.activeMessageId = null;
      }

      if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
        turnStatus = 'interrupted';
      } else if (promptResult?.stopReason === 'cancelled' && !isSteered()) {
        turnStatus = 'interrupted';
      } else if (entry?.closed && !answerRecovery && !isSteered() && !legStalled) {
        turnStatus = 'failed';
        turnError = { message: 'Antigravity ACP worker exited before background follow-up completed' };
      } else if (turnStatus === 'completed' && activeMode === 'plan' && planArtifactSeenInTurn && !isSteered()) {
        this.publishNotification?.({
          method: 'cweb/planReady',
          params: {
            threadId,
            turnId,
            path: planArtifactSeenInTurn.path,
            summary: planArtifactSeenInTurn.summary,
          },
        });
      }
    } catch (error) {
      if (entry?.exitOutcome?.signal) exitSignal = entry.exitOutcome.signal;
      if (runRecord.interrupted || this.shuttingDown || runRecord.shuttingDown) {
        turnStatus = 'interrupted';
      } else if (!isSteered() && !legStalled) {
        turnStatus = 'failed';
        turnError = {
          message: agyFailureMessage('', error?.message || String(error), entry?.stderrTail || ''),
        };
      }
    } finally {
      if (transcriptPollTimer) {
        clearInterval(transcriptPollTimer);
        transcriptPollTimer = null;
      }
      if (stallWatchdogTimer) {
        clearInterval(stallWatchdogTimer);
        stallWatchdogTimer = null;
      }
      this.#clearPendingServerRequestsForTurn(turnId);
      setCurrentCancelAcpPrompt(null);
      if (runRecord.cancelActiveAcpPrompt === cancelActiveAcpPrompt) {
        runRecord.cancelActiveAcpPrompt = null;
      }
      runRecord.child = null;
      if (answerRecovery) await this.agyAcpPool.evictAndKill(poolKey, { preserveLease: true });
    }

    return {
      initializationTimedOut,
      userPromptSubmitted,
      turnStatus,
      turnError,
      legStalled,
      exitSignal,
      completedSteps: 0,
    };
  }

  /** Read newly appended complete JSON objects from an Antigravity transcript JSONL file. */
  async #readAgyTranscriptDelta(readerState, filePath, options = {}) {
    return filePath ? readTranscriptDelta(readerState, filePath, options) : [];
  }

  /**
   * Stream autonomous reactive wakeups (`schedule`, `invoke_subagent`, backgrounded `run_command`,
   * `swarm`) from the warm `agy` worker's transcript after `session/prompt` yields `end_turn`.
   */
  async #awaitAgyReactiveWakeups({
    poolKey,
    agySessionId,
    extraGeminiDir = '',
    promptResult,
    legTurnId,
    cwd,
    toolStallMs,
    collectionScope,
    runRecord,
    itemsById,
    completedItemIds,
    upsertItem,
    emit,
    emitLiveUsage,
    agyState,
    segEmitter,
    agyTranscriptTailer,
    pollAgyTranscript,
    syncLiveAgySwarm,
    onServerRequest,
    isSteered,
    hasPendingSteers,
    isStalled,
    markActivity,
  }) {
    if (
      !agySessionId
      || runRecord.interrupted
      || this.shuttingDown
      || runRecord.shuttingDown
      || isSteered()
      || hasPendingSteers()
      || promptResult?.stopReason === 'cancelled'
    ) {
      return;
    }
    if (
      !agyState.sawAsyncWaitInTurn
      && !agyState.sawPotentialAsyncToolInTurn
      && agyState.activeAsyncWaits.size === 0
      && agyState.pendingBackgroundTasks.size === 0
    ) {
      return;
    }

    const resolvePath = () => this.resolveAgyFullTranscriptPath(agySessionId, { collectionScope, extraGeminiDir });
    const initialPath = resolvePath();
    if (!initialPath && !this.resolveAgySwarmDir(agySessionId, { collectionScope })) {
      return;
    }

    const completePendingBg = (bg, exitCode = 0) => completeAgyPendingBackgroundTask(agyState, bg, {
      itemsById,
      completedItemIds,
      upsertItem,
      exitCode,
    });

    const completeAsyncWaitEntry = (waitId, waitInfo, { failed = false, outputText = 'Triggered' } = {}) => {
      agyState.activeAsyncWaits.delete(waitId);
      const prevTool = itemsById.get(waitInfo.toolId);
      if (!prevTool || prevTool.status !== 'inProgress') return;
      upsertItem({
        ...prevTool,
        status: failed ? 'failed' : 'completed',
        ...(failed ? { error: prevTool.error || { message: outputText || `Antigravity tool ${waitInfo.toolName} failed` } } : {}),
        ...(prevTool.type === 'mcpToolCall' || prevTool.type === 'dynamicToolCall'
          ? { result: prevTool.result || { content: [{ type: 'text', text: outputText }] } }
          : {}),
      }, true);
    };

    const seenBaselineWaitIds = new Set();

    const bindTaskIdToMatchingWait = (toolName, taskId, rawArgs = null) => {
      if (!taskId) return false;
      const toolLower = String(toolName || '').toLowerCase();
      const parsedArgs = rawArgs && typeof rawArgs === 'object' ? parseToolObjectArgs(rawArgs) : null;
      const timerCond = toolLower === 'schedule' && parsedArgs
        ? normalizeAgyTimerCondition(parsedArgs.TimerCondition ?? parsedArgs.timer_condition)
        : '';
      for (const [waitId, waitInfo] of agyState.activeAsyncWaits.entries()) {
        if (waitInfo.taskId && matchesAgyTaskOrSender(waitInfo.taskId, taskId)) {
          if (timerCond && !waitInfo.timerCondition) waitInfo.timerCondition = timerCond;
          seenBaselineWaitIds.add(waitId);
          return true;
        }
      }
      if (toolLower === 'schedule' && parsedArgs) {
        const durSec = Number(parsedArgs.DurationSeconds ?? parsedArgs.duration_seconds ?? 0);
        const cronExpr = String(parsedArgs.CronExpression ?? parsedArgs.cron_expression ?? '').trim();
        const promptText = String(parsedArgs.Prompt ?? parsedArgs.prompt ?? '').replace(/^"|"$/g, '').trim();
        if ((Number.isFinite(durSec) && durSec > 0) || cronExpr || promptText) {
          const wantSig = JSON.stringify([Number.isFinite(durSec) && durSec > 0 ? durSec : 0, cronExpr, promptText]);
          for (const [waitId, waitInfo] of agyState.activeAsyncWaits.entries()) {
            if (!waitInfo.taskId && waitInfo.toolName === 'schedule' && waitInfo.argSig && waitInfo.argSig === wantSig) {
              waitInfo.taskId = taskId;
              if (timerCond && !waitInfo.timerCondition) waitInfo.timerCondition = timerCond;
              seenBaselineWaitIds.add(waitId);
              return true;
            }
          }
        }
      }
      for (const [waitId, waitInfo] of agyState.activeAsyncWaits.entries()) {
        if (!waitInfo.taskId && (!toolLower || waitInfo.toolName === toolLower)) {
          waitInfo.taskId = taskId;
          if (timerCond && !waitInfo.timerCondition) waitInfo.timerCondition = timerCond;
          seenBaselineWaitIds.add(waitId);
          return true;
        }
      }
      return false;
    };

    const reconcileSystemMessage = (obj, { inBaseline = false } = {}) => {
      const contentStr = String(obj?.content || '');
      const isServerRestartNotice = /All your subagents and background tasks have been stopped due to server restart/i.test(contentStr);
      if (isServerRestartNotice) {
        for (const bg of [...agyState.pendingBackgroundTasks.values()]) {
          completePendingBg(bg, 130);
        }
        for (const [waitId, waitInfo] of [...agyState.activeAsyncWaits.entries()]) {
          completeAsyncWaitEntry(waitId, waitInfo, { failed: true, outputText: contentStr });
        }
        return { isServerRestartNotice: true };
      }
      const senderMatch = contentStr.match(/(?:^|\s)sender=([^\s\r\n]+)/);
      const sender = senderMatch ? senderMatch[1] : '';
      const doneMatch = contentStr.match(/Task id "([^"]+)" finished with result:[\s\S]*?Command exited with code (-?\d+)/i);
      const cancelMatch = contentStr.match(/Task "([^"]+)" cancelled\./i);
      const explicitTaskId = doneMatch?.[1] || cancelMatch?.[1] || sender;

      let matchedPendingBg = false;
      if (agyState.pendingBackgroundTasks.size > 0 && explicitTaskId) {
        const exitCode = doneMatch ? (Number(doneMatch[2]) || 0) : (cancelMatch ? 130 : 0);
        for (const bg of [...agyState.pendingBackgroundTasks.values()]) {
          if (matchesAgyTaskOrSender(bg.taskId, explicitTaskId)) {
            matchedPendingBg = true;
            completePendingBg(bg, exitCode);
          }
        }
      }

      const candidates = [explicitTaskId, sender].filter(Boolean);
      let matchedAnyWait = false;
      for (const [waitId, waitInfo] of [...agyState.activeAsyncWaits.entries()]) {
        if (!waitInfo.taskId) continue;
        if (candidates.some((c) => matchesAgyTaskOrSender(waitInfo.taskId, c))) {
          matchedAnyWait = true;
          waitInfo.triggersSeen = (waitInfo.triggersSeen || 0) + 1;
          if (cancelMatch || waitInfo.triggersSeen >= (waitInfo.maxIterations || 1)) {
            completeAsyncWaitEntry(waitId, waitInfo);
          }
        }
      }
      // AGY CLI cancels one-shot schedule timers early when TimerCondition ('any' or matching sender/task ID)
      // matches an incoming SYSTEM_MESSAGE without emitting a separate "Task cancelled" entry.
      const hasMessagePayload = Boolean(sender || explicitTaskId || contentStr.trim());
      if (hasMessagePayload && agyState.activeAsyncWaits.size > 0) {
        for (const [waitId, waitInfo] of [...agyState.activeAsyncWaits.entries()]) {
          if (waitInfo.toolName !== 'schedule') continue;
          const cond = waitInfo.timerCondition;
          if (!cond || cond === 'never') continue;
          if (inBaseline && !seenBaselineWaitIds.has(waitId)) continue;
          const condMatched = cond === 'any' || candidates.some((c) => matchesAgyTaskOrSender(cond, c));
          if (condMatched) {
            matchedAnyWait = true;
            completeAsyncWaitEntry(waitId, waitInfo, { outputText: 'Cancelled early by matching message' });
          }
        }
      }
      if (!matchedAnyWait && sender) {
        const isChildConvUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sender)
          && sender !== agySessionId
          && !/\/task-/i.test(sender);
        if (isChildConvUuid) {
          const subWaits = [...agyState.activeAsyncWaits.entries()].filter(([, w]) => w.toolName === 'invoke_subagent' && !w.taskId);
          if (subWaits.length === 1) {
            const [waitId, waitInfo] = subWaits[0];
            waitInfo.triggersSeen = (waitInfo.triggersSeen || 0) + 1;
            if (waitInfo.triggersSeen >= (waitInfo.maxIterations || 1)) {
              completeAsyncWaitEntry(waitId, waitInfo);
            }
          }
        } else if (!inBaseline && /\/task-\d+$/i.test(sender) && !doneMatch && !matchedPendingBg) {
          const schedWaits = [...agyState.activeAsyncWaits.entries()].filter(([, w]) => w.toolName === 'schedule' && !w.taskId);
          if (schedWaits.length > 0) {
            const [waitId, waitInfo] = schedWaits[0];
            waitInfo.triggersSeen = (waitInfo.triggersSeen || 0) + 1;
            if (cancelMatch || waitInfo.triggersSeen >= (waitInfo.maxIterations || 1)) {
              completeAsyncWaitEntry(waitId, waitInfo);
            }
          }
        }
      }
      return { isServerRestartNotice: false };
    };

    const readerState = { filePath: '', offset: 0, partial: '', decoder: new StringDecoder('utf8') };
    const baselineObjs = initialPath ? await this.#readAgyTranscriptDelta(readerState, initialPath, { latestTurnOnly: true }) : [];
    let lastProcessedStepIdx = -1;
    let lastUserIdx = -1;
    for (let i = 0; i < baselineObjs.length; i += 1) {
      const rawIdx = baselineObjs[i].step_index ?? baselineObjs[i].stepIndex;
      const effIdx = Number.isInteger(rawIdx) ? rawIdx : i;
      if (effIdx > lastProcessedStepIdx) lastProcessedStepIdx = effIdx;
      if (String(baselineObjs[i].type || '').toUpperCase() === 'USER_INPUT') lastUserIdx = i;
    }

    const isRecoverableAgyErrorStep = (obj) => {
      const text = `${String(obj?.error || '')}\n${String(obj?.content || '')}`;
      return /Please continue the task you were working on|stream was interrupted|retrying/i.test(text);
    };

    const currentTurnBaseline = lastUserIdx >= 0 ? baselineObjs.slice(lastUserIdx) : baselineObjs;
    // Pre-scan baseline to know which background tasks were already completed or
    // explicitly cancelled before session/prompt returned, so we never resurrect
    // a finished/killed task as a dangling bg-cmd item after the final reply.
    const baselineTerminatedTasks = new Map();
    let baselineRestartAtIdx = -1;
    for (let bi = 0; bi < currentTurnBaseline.length; bi += 1) {
      const bObj = currentTurnBaseline[bi];
      const bType = String(bObj.type || '').toUpperCase();
      const bContent = String(bObj.content || '');
      if (bType === 'SYSTEM_MESSAGE') {
        if (/All your subagents and background tasks have been stopped due to server restart/i.test(bContent)) {
          baselineRestartAtIdx = bi;
        }
        const mDone = bContent.match(/Task id "([^"]+)" finished with result:/i);
        const mCancel = bContent.match(/Task "([^"]+)" cancelled\./i);
        const termId = mDone?.[1] || mCancel?.[1] || '';
        if (termId) baselineTerminatedTasks.set(termId, bi);
      } else if (bType === 'GENERIC' && String(bObj.status || 'DONE').toUpperCase() !== 'RUNNING') {
        const mKill = bContent.match(/Task\s+"([^"]+)"\s+(?:cancelled|killed)\.?/i);
        const mTerm = bContent.match(/Task:\s*(\S+)[\s\S]*?Status:\s*(?:COMPLETED|DONE|FAILED|CANCELLED|EXITED)\b/i);
        const termId = mKill?.[1] || mTerm?.[1] || '';
        if (termId) baselineTerminatedTasks.set(termId, bi);
      }
    }
    const isTaskTerminatedLaterInBaseline = (taskId, launchIdx) => {
      if (baselineRestartAtIdx > launchIdx) return true;
      for (const [termId, termIdx] of baselineTerminatedTasks.entries()) {
        if (termIdx > launchIdx && matchesAgyTaskOrSender(taskId, termId)) return true;
      }
      return false;
    };

    const baselineToolsQueue = [];
    let sawPlannerInBaseline = false;
    let sawSystemInBaseline = false;
    let wakeupTurnActive = false;
    let wakeupSettleDeadlineMs = 0;

    for (let bi = 0; bi < currentTurnBaseline.length; bi += 1) {
      const obj = currentTurnBaseline[bi];
      const entryType = String(obj.type || '').toUpperCase();
      if (entryType === 'PLANNER_RESPONSE') {
        sawPlannerInBaseline = true;
        const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
        if (sawSystemInBaseline) {
          const statusUpper = String(obj.status || 'DONE').toUpperCase();
          const hasContent = Boolean(String(obj.content || '').trim());
          if (calls.length > 0 || statusUpper !== 'DONE') {
            wakeupTurnActive = true;
            wakeupSettleDeadlineMs = 0;
          } else if (!hasContent) {
            wakeupTurnActive = false;
            wakeupSettleDeadlineMs = Date.now() + 6_000;
          } else {
            wakeupTurnActive = false;
            wakeupSettleDeadlineMs = 0;
          }
        }
        for (const tc of calls) {
          baselineToolsQueue.push({
            name: String(tc?.name || ''),
            args: parseToolObjectArgs(tc?.args ?? tc?.arguments ?? {}),
          });
        }
      } else if (entryType === 'GENERIC') {
        if (sawSystemInBaseline) {
          wakeupTurnActive = true;
          wakeupSettleDeadlineMs = 0;
        }
        const statusUpper = String(obj.status || 'DONE').toUpperCase();
        const rawOut = String(obj.content || '');
        const cleanOut = stripAgyGenericHeader(rawOut);
        const bgTaskId = statusUpper === 'RUNNING'
          ? extractAgyBackgroundTaskLaunch(rawOut)
          : null;
        const bgLogMatch = statusUpper === 'RUNNING'
          ? cleanOut.match(/Task logs are available at:\s*file:\/\/(\/[^\s\r\n"]+)/i)
          : null;
        const isScheduleBg = Boolean(bgTaskId && isAgyScheduleTaskOutput(cleanOut));
        const toolCall = takeMatchingBaselineAgyTool(baselineToolsQueue, {
          cleanOut,
          isShellBg: Boolean(bgTaskId && bgLogMatch && !isScheduleBg),
          isScheduleBg,
        });
        const toolNameLower = String(toolCall?.name || '').toLowerCase();
        if (statusUpper === 'RUNNING') {
          if (bgTaskId) {
            const isAsyncWaitTool = /^(schedule|invoke_subagent|swarm|swarm_wait)$/.test(toolNameLower) || isScheduleBg;
            const isShellBgTool = !isAsyncWaitTool
              && (/^(run_command|bash|sh|execute_command)$/.test(toolNameLower) || Boolean(bgLogMatch));
            if (isShellBgTool) {
              const isDaemon = Boolean(toolCall?.args?.IsDaemon === true || toolCall?.args?.is_daemon === true);
              const alreadyTracked = [...agyState.pendingBackgroundTasks.values()].some((b) => b.taskId === bgTaskId);
              const alreadyTerminatedInBaseline = isTaskTerminatedLaterInBaseline(bgTaskId, bi);
              if (!isDaemon && !alreadyTracked && !alreadyTerminatedInBaseline) {
                const descMatch = cleanOut.match(/Task Description:\s*([^\r\n]+)/i);
                const expectedCmd = descMatch
                  ? descMatch[1].trim()
                  : String(toolCall?.args?.CommandLine || toolCall?.args?.command_line || toolCall?.args?.command || '').trim();
                const resolvedItem = findOrReopenAgyBgCommandItem(agyState, {
                  legTurnId,
                  expectedCmd,
                  cwd: String(toolCall?.args?.Cwd || toolCall?.args?.cwd || cwd),
                  fallbackStep: Number.isInteger(obj.step_index) ? obj.step_index : 'step',
                  taskId: bgTaskId,
                  cleanOut,
                  itemsById,
                  completedItemIds,
                  upsertItem,
                });
                if (resolvedItem?.id) {
                  registerAgyBackgroundTask(agyState, {
                    cmdId: resolvedItem.id,
                    outputText: cleanOut,
                    taskId: bgTaskId,
                    logPath: bgLogMatch ? bgLogMatch[1] : '',
                    stepNum: Number.isInteger(obj.step_index) ? obj.step_index : null,
                    itemsById,
                    upsertItem,
                  });
                }
              }
            } else if (isAsyncWaitTool) {
              const asyncToolName = /^(schedule|invoke_subagent|swarm|swarm_wait)$/.test(toolNameLower)
                ? toolNameLower
                : 'schedule';
              if (!bindTaskIdToMatchingWait(asyncToolName, bgTaskId, toolCall?.args || null)) {
                const baselineWaitId = `${legTurnId}:baseline-wait:${Number.isInteger(obj.step_index) ? obj.step_index : 'step'}:${bgTaskId}`;
                recordAgyAsyncToolWait(agyState, {
                  toolId: baselineWaitId,
                  rawName: asyncToolName,
                  rawArgs: toolCall?.args || {},
                  rawOutStr: cleanOut,
                  failed: false,
                  stepNum: Number.isInteger(obj.step_index) ? obj.step_index : null,
                  defaultToolStallMs: toolStallMs,
                });
                seenBaselineWaitIds.add(baselineWaitId);
              }
            }
          }
        } else if (statusUpper === 'DONE' && toolNameLower === 'invoke_subagent') {
          const uuidMatch = cleanOut.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
          if (uuidMatch && uuidMatch[1] !== agySessionId) {
            bindTaskIdToMatchingWait('invoke_subagent', uuidMatch[1]);
          }
        } else if (statusUpper === 'ERROR' && /^(schedule|invoke_subagent|swarm|swarm_wait)$/.test(toolNameLower)) {
          for (const [waitId, waitInfo] of [...agyState.activeAsyncWaits.entries()]) {
            if (waitInfo.toolName === toolNameLower) {
              completeAsyncWaitEntry(waitId, waitInfo, { failed: true, outputText: cleanOut });
              break;
            }
          }
        }
        reconcileAgyAsyncToolManagement(agyState, {
          rawName: toolCall?.name || '',
          rawArgs: toolCall?.args || {},
          rawOutStr: cleanOut,
          isDone: statusUpper !== 'RUNNING',
          completePendingBackgroundTask: completePendingBg,
        });
      } else if (entryType === 'SYSTEM_MESSAGE') {
        const sysInfo = reconcileSystemMessage(obj, { inBaseline: true });
        if (sawPlannerInBaseline && !sysInfo?.isServerRestartNotice) {
          sawSystemInBaseline = true;
          wakeupTurnActive = true;
          wakeupSettleDeadlineMs = 0;
        }
      } else if (entryType === 'ERROR_MESSAGE') {
        if (sawPlannerInBaseline && isRecoverableAgyErrorStep(obj)) {
          sawSystemInBaseline = true;
          wakeupTurnActive = true;
          wakeupSettleDeadlineMs = 0;
        }
      }
    }

    if (
      !wakeupTurnActive
      && wakeupSettleDeadlineMs <= Date.now()
      && agyState.activeAsyncWaits.size === 0
      && agyState.pendingBackgroundTasks.size === 0
    ) {
      return;
    }

    const wakeupPendingToolsQueue = [];
    let syntheticStepIdx = Math.max(0, lastProcessedStepIdx);
    const buildStructuredToolResult = (text) => (text ? { content: [{ type: 'text', text }] } : null);
    let cancelGraceTimer = null;
    const clearCancelGraceTimer = () => {
      if (cancelGraceTimer) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = null;
      }
    };

    const wrappedOnServerRequest = async (method, params) => {
      const res = await onServerRequest?.(method, params);
      const isCancelled = (
        (method === 'session/request_permission' && res?.outcome?.outcome === 'cancelled')
        || (method === 'elicitation/create' && (res?.action === 'cancel' || res?.action === 'decline'))
      );
      if (isCancelled) {
        clearCancelGraceTimer();
        cancelGraceTimer = setTimeout(() => {
          cancelGraceTimer = null;
          while (wakeupPendingToolsQueue.length > 0) {
            const pt = wakeupPendingToolsQueue.shift();
            const prev = itemsById.get(pt.itemId);
            if (prev && prev.status === 'inProgress') {
              upsertItem({
                ...prev,
                status: 'failed',
                ...(pt.isShell
                  ? { aggregatedOutput: 'Tool execution was canceled', exitCode: 130 }
                  : { error: { message: 'Tool execution was canceled' } }),
              }, true);
            }
          }
          wakeupTurnActive = false;
          wakeupSettleDeadlineMs = 0;
        }, 3_000);
        cancelGraceTimer.unref?.();
      }
      return res;
    };

    const hold = this.agyAcpPool.holdReactiveWait(poolKey, {
      onServerRequest: wrappedOnServerRequest,
      onActivity: markActivity,
    });
    if (!hold) return;

    segEmitter.closeActiveReasoning();
    segEmitter.closeActiveMessageAsCommentary();

    let lastProgressKey = 'none';
    const syncProgressHeader = () => {
      const wakeupBusy = wakeupTurnActive || wakeupSettleDeadlineMs > Date.now();
      if (wakeupBusy || (agyState.activeAsyncWaits.size === 0 && agyState.pendingBackgroundTasks.size === 0)) {
        if (lastProgressKey !== 'none') {
          lastProgressKey = 'none';
          emit('turn/progress', { progress: null });
        }
        return;
      }
      let children = 0;
      let scheduleJobs = 0;
      for (const w of agyState.activeAsyncWaits.values()) {
        if (w.toolName === 'schedule') scheduleJobs += 1;
        else children += 1;
      }
      const jobs = agyState.pendingBackgroundTasks.size + scheduleJobs;
      const nextKey = (children > 0 || jobs > 0) ? `${children}:${jobs}` : 'none';
      if (nextKey === lastProgressKey) return;
      lastProgressKey = nextKey;
      emit('turn/progress', {
        progress: nextKey === 'none'
          ? null
          : { kind: 'background', children, jobs, goal: false, round: 0, maxRounds: 0 },
      });
    };

    const handleLiveStep = (obj) => {
      const rawIdx = obj.step_index ?? obj.stepIndex;
      const stepIdx = Number.isInteger(rawIdx) ? rawIdx : ++syntheticStepIdx;
      if (stepIdx <= lastProcessedStepIdx) return;
      lastProcessedStepIdx = stepIdx;

      markActivity();
      clearCancelGraceTimer();
      const entryType = String(obj.type || '').toUpperCase();

      if (entryType === 'SYSTEM_MESSAGE') {
        const sysInfo = reconcileSystemMessage(obj);
        wakeupTurnActive = !sysInfo?.isServerRestartNotice;
        wakeupSettleDeadlineMs = 0;
        return;
      }

      if (entryType === 'ERROR_MESSAGE') {
        if (isRecoverableAgyErrorStep(obj)) {
          wakeupTurnActive = true;
          wakeupSettleDeadlineMs = 0;
        } else {
          wakeupTurnActive = false;
          wakeupSettleDeadlineMs = 0;
        }
        return;
      }

      if (entryType === 'PLANNER_RESPONSE') {
        const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
        hold.markStreamedAutonomousSteps({
          thought: typeof obj.thinking === 'string' ? obj.thinking : '',
          message: typeof obj.content === 'string' ? obj.content : '',
          toolNames: calls.map((tc) => inferAgyAcpToolIdentity({ toolName: tc?.name, args: tc?.args ?? tc?.arguments }).rawName).filter(Boolean),
        });
        if (typeof obj.thinking === 'string' && obj.thinking) {
          segEmitter.appendReasoningDelta(obj.thinking, `wakeup:${stepIdx}`);
          segEmitter.closeActiveReasoning();
        }
        if (typeof emitLiveUsage === 'function') {
          emitLiveUsage(obj, `${legTurnId}:wakeup-step:${stepIdx}`, { isSummary: false });
        }
        if (calls.length > 0) {
          wakeupTurnActive = true;
          wakeupSettleDeadlineMs = 0;
          if (typeof obj.content === 'string' && obj.content) {
            segEmitter.appendMessageDelta(obj.content, `wakeup:${stepIdx}`);
          }
          segEmitter.closeActiveMessageAsCommentary();
          calls.forEach((tc, callIdx) => {
            const rawName = String(tc?.name || 'tool').trim() || 'tool';
            const rawArgs = parseToolObjectArgs(tc?.args ?? tc?.arguments ?? {});
            const isShell = /^(run_command|bash|sh|execute_command)$/i.test(rawName);
            const itemId = isShell ? `${legTurnId}:wakeup-cmd:${stepIdx}:${callIdx}` : `${legTurnId}:wakeup-tool:${stepIdx}:${callIdx}`;
            wakeupPendingToolsQueue.push({ stepIdx, callIdx, itemId, rawName, rawArgs, isShell });
            if (isShell) {
              upsertItem({
                type: 'commandExecution',
                id: itemId,
                pluginId: null,
                scriptPath: null,
                command: String(rawArgs.CommandLine || rawArgs.command_line || rawArgs.command || rawName),
                cwd: String(rawArgs.Cwd || rawArgs.cwd || cwd),
                processId: null,
                source: 'agent',
                status: 'inProgress',
                commandActions: [],
                aggregatedOutput: null,
                exitCode: null,
                durationMs: null,
              }, false);
            } else {
              const toolItem = classifyExternalToolItem({
                itemId,
                rawName,
                serverName: '',
                rawArgs,
                structuredResult: null,
                outputText: '',
                errorObj: null,
                failed: false,
                isDone: false,
                isMcpExplicit: false,
                defaultNamespace: 'antigravity',
                durationMs: null,
              });
              upsertItem(toolItem, false);
            }
          });
        } else {
          const contentText = typeof obj.content === 'string' ? obj.content : '';
          if (contentText) {
            segEmitter.appendMessageDelta(contentText, `wakeup:${stepIdx}`);
          }
          if (String(obj.status || 'DONE').toUpperCase() === 'DONE') {
            wakeupTurnActive = false;
            wakeupSettleDeadlineMs = contentText.trim() ? 0 : (Date.now() + 6_000);
          } else {
            wakeupTurnActive = true;
            wakeupSettleDeadlineMs = 0;
          }
        }
        return;
      }

      if (entryType === 'GENERIC') {
        wakeupTurnActive = true;
        wakeupSettleDeadlineMs = 0;
        const statusUpper = String(obj.status || 'DONE').toUpperCase();
        const failed = statusUpper === 'ERROR';
        const isRunning = statusUpper === 'RUNNING';
        const rawOut = String(obj.content || '');
        const cleanOut = stripAgyGenericHeader(rawOut);
        const isScheduleBg = isRunning && Boolean(extractAgyBackgroundTaskLaunch(rawOut)) && isAgyScheduleTaskOutput(cleanOut);
        let pendingTool = null;
        if (isScheduleBg && wakeupPendingToolsQueue.length > 1) {
          const schedIdx = wakeupPendingToolsQueue.findIndex((t) => String(t?.rawName || '').toLowerCase() === 'schedule');
          pendingTool = schedIdx >= 0 ? wakeupPendingToolsQueue.splice(schedIdx, 1)[0] : wakeupPendingToolsQueue.shift();
        } else {
          pendingTool = wakeupPendingToolsQueue.shift();
        }
        if (!pendingTool) return;
        if (pendingTool.isShell) {
          const prevCmd = itemsById.get(pendingTool.itemId);
          const bgTaskId = extractAgyBackgroundTaskLaunch(rawOut);
          const bgLogMatch = cleanOut.match(/Task logs are available at:\s*file:\/\/(\/[^\s\r\n"]+)/i);
          const isDaemon = Boolean(pendingTool.rawArgs.IsDaemon === true || pendingTool.rawArgs.is_daemon === true);
          const isBg = Boolean(bgTaskId && !isDaemon && !failed);
          upsertItem({
            ...(prevCmd || {
              type: 'commandExecution',
              id: pendingTool.itemId,
              pluginId: null,
              scriptPath: null,
              command: String(pendingTool.rawArgs.CommandLine || pendingTool.rawArgs.command_line || pendingTool.rawArgs.command || pendingTool.rawName),
              cwd: String(pendingTool.rawArgs.Cwd || pendingTool.rawArgs.cwd || cwd),
              processId: null,
              source: 'agent',
              commandActions: [],
              durationMs: null,
            }),
            status: failed ? 'failed' : (isBg || isRunning ? 'inProgress' : 'completed'),
            aggregatedOutput: cleanOut || prevCmd?.aggregatedOutput || null,
            exitCode: (isBg || isRunning) ? null : (() => {
              const m = cleanOut.match(/(?:^|\n)Command exited with code (-?\d+)\b/i);
              return m ? Number(m[1]) : (failed ? 1 : 0);
            })(),
          }, !(isBg || isRunning));
          if (isBg) {
            registerAgyBackgroundTask(agyState, {
              cmdId: pendingTool.itemId,
              outputText: cleanOut,
              taskId: bgTaskId,
              logPath: bgLogMatch ? bgLogMatch[1] : '',
              stepNum: pendingTool.stepIdx,
              itemsById,
              upsertItem,
            });
          }
          return;
        }

        recordAgyAsyncToolWait(agyState, {
          toolId: pendingTool.itemId,
          rawName: pendingTool.rawName,
          rawArgs: pendingTool.rawArgs,
          rawOutStr: cleanOut,
          failed,
          stepNum: pendingTool.stepIdx,
          defaultToolStallMs: toolStallMs,
        });
        const keepInProgress = !failed && isRunning && agyState.activeAsyncWaits.has(pendingTool.itemId);
        const toolItem = classifyExternalToolItem({
          itemId: pendingTool.itemId,
          rawName: pendingTool.rawName,
          serverName: '',
          rawArgs: pendingTool.rawArgs,
          structuredResult: buildStructuredToolResult(cleanOut),
          outputText: cleanOut,
          errorObj: failed ? { message: cleanOut || `Antigravity tool ${pendingTool.rawName} failed` } : null,
          failed,
          isDone: !keepInProgress,
          isMcpExplicit: false,
          defaultNamespace: 'antigravity',
          durationMs: null,
        });
        upsertItem(toolItem, !keepInProgress);
        reconcileAgyAsyncToolManagement(agyState, {
          rawName: pendingTool.rawName,
          rawArgs: pendingTool.rawArgs,
          rawOutStr: cleanOut,
          isDone: !isRunning,
          completePendingBackgroundTask: completePendingBg,
        });
      }
    };

    const poolEntry = this.agyAcpPool.entries.get(poolKey);
    try {
      syncProgressHeader();
      while (
        (wakeupTurnActive || wakeupSettleDeadlineMs > Date.now() || agyState.activeAsyncWaits.size > 0 || agyState.pendingBackgroundTasks.size > 0)
        && !isSteered()
        && !hasPendingSteers()
        && !isStalled()
        && !runRecord.interrupted
        && !this.shuttingDown
        && !runRecord.shuttingDown
        && poolEntry
        && !poolEntry.closed
        && poolEntry.child?.exitCode === null
        && poolEntry.child?.signalCode === null
      ) {
        await new Promise((r) => setTimeout(r, 150));
        if (
          isSteered()
          || hasPendingSteers()
          || isStalled()
          || runRecord.interrupted
          || this.shuttingDown
          || runRecord.shuttingDown
        ) {
          break;
        }
        if (agyState.pendingBackgroundTasks.size > 0) {
          for (const bg of agyState.pendingBackgroundTasks.values()) {
            if (syncAgyBackgroundTaskLogSync(bg, itemsById, upsertItem)) {
              agyState.lastBackgroundLogActivityAt = Date.now();
              markActivity();
            }
          }
        }
        await syncLiveAgySwarm().catch(() => {});

        const livePath = resolvePath();
        if (livePath) {
          const deltaObjs = await this.#readAgyTranscriptDelta(readerState, livePath);
          for (const obj of deltaObjs) handleLiveStep(obj);
        }

        expireElapsedAgyAsyncWaits(agyState, Date.now(), (waitId, waitInfo) => {
          completeAsyncWaitEntry(waitId, waitInfo, { outputText: 'Wait window elapsed' });
        });
        if (!wakeupTurnActive && wakeupSettleDeadlineMs <= Date.now() && agyState.pendingBackgroundTasks.size === 0 && agyState.activeAsyncWaits.size > 0) {
          const onlySwarmWaits = [...agyState.activeAsyncWaits.values()].every((w) => w.toolName === 'swarm' || w.toolName === 'swarm_wait');
          if (onlySwarmWaits) {
            const snap = await this.readAgySwarmSnapshot(agySessionId, { collectionScope }).catch(() => null);
            if (!snap || snap.donePosted || snap.allWorkersIdle) {
              for (const [waitId, waitInfo] of [...agyState.activeAsyncWaits.entries()]) {
                completeAsyncWaitEntry(waitId, waitInfo);
              }
            }
          }
        }
        syncProgressHeader();
      }
    } finally {
      clearCancelGraceTimer();
      if (agyTranscriptTailer) await pollAgyTranscript();
      if (lastProgressKey !== 'none') {
        lastProgressKey = 'none';
        emit('turn/progress', { progress: null });
      }
      hold.release();
      const steeredOut = (isSteered() || hasPendingSteers())
        && !runRecord.interrupted
        && !this.shuttingDown
        && !runRecord.shuttingDown;
      if (
        steeredOut
        || (runRecord.interrupted && (agyState.activeAsyncWaits.size > 0 || agyState.pendingBackgroundTasks.size > 0))
      ) {
        await this.agyAcpPool.resetSessionKeepWorker(poolKey).catch(() => {});
      }
    }
  }

  #handleAgyAcpSessionUpdate({
    update,
    turnId,
    cwd,
    toolStallMs,
    itemsById,
    completedItemIds,
    upsertItem,
    emit,
    onUsage,
    agyState,
    segEmitter,
    runRecord = null,
  }) {
    if (!update || typeof update !== 'object') return;
    const updType = String(update.sessionUpdate || '');
    if (runRecord && (updType === 'agent_message_chunk' || updType === 'agent_thought_chunk')
        && typeof update.messageId === 'string' && update.messageId.trim()) {
      runRecord.agyMessageId = update.messageId.trim();
      runRecord.agyMessageSessionId = runRecord.sessionId;
    }

    const extractChunkText = (content) => {
      if (typeof content === 'string') return content;
      if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
      return '';
    };

    if (updType === 'agent_thought_chunk') {
      const delta = extractChunkText(update.content);
      if (delta) segEmitter.appendReasoningDelta(delta);
      return;
    }

    if (updType === 'agent_message_chunk') {
      segEmitter.closeActiveReasoning();
      const delta = extractChunkText(update.content);
      if (delta) segEmitter.appendMessageDelta(delta);
      return;
    }

    if (updType === 'plan') {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const plan = normalizeAgyStepChecklist(entries);
      if (plan.length) {
        agyState.latestPlanChecklist = plan;
        if (runRecord) runRecord.planChecklist = plan;
      }
      emit('turn/plan/updated', {
        explanation: String(update.explanation || ''),
        plan,
      });
      return;
    }

    if (updType === 'usage_update') {
      agyState.acpUsageStepSeq = (agyState.acpUsageStepSeq || 0) + 1;
      const turnUsage = update._meta?.antigravity?.turnUsage;
      const usagePayload = turnUsage || (update.usage && typeof update.usage === 'object'
        ? update.usage
        : (typeof update.used === 'number' && update.used > 0
            ? { inputTokens: update.used, outputTokens: 0, totalTokens: update.used }
            : null));
      if (usagePayload) {
        onUsage(usagePayload, `acp-step:${agyState.acpUsageStepSeq}`, {
          isSummary: false, contextWindow: update.size, contextUsed: update.used,
        });
      }
      return;
    }

    if (updType === 'tool_call' || updType === 'tool_call_update') {
      const tcId = String(update.toolCallId || update.id || '').trim();
      if (!tcId) return;
      segEmitter.closeActiveReasoning();
      segEmitter.closeActiveMessageAsCommentary();

      const prev = agyState.acpToolCalls.get(tcId);
      let mergedContent = prev?.content;
      if (Array.isArray(update.content) && update.content.length > 0) {
        const prevDiffs = Array.isArray(prev?.content) ? prev.content.filter((c) => c?.type === 'diff') : [];
        const nextHasDiff = update.content.some((c) => c?.type === 'diff');
        mergedContent = (!nextHasDiff && prevDiffs.length > 0)
          ? [...prevDiffs, ...update.content]
          : update.content;
      }
      const hasNonEmptyRawInput = update.rawInput !== undefined
        && !(typeof update.rawInput === 'object' && update.rawInput !== null && !Array.isArray(update.rawInput) && Object.keys(update.rawInput).length === 0);
      const hasNonEmptyArgs = update.args !== undefined
        && !(typeof update.args === 'object' && update.args !== null && !Array.isArray(update.args) && Object.keys(update.args).length === 0);
      const mergedTc = {
        ...(prev || {}),
        ...update,
        ...(update.title ? { title: update.title } : (prev?.title ? { title: prev.title } : {})),
        ...(update.kind ? { kind: update.kind } : (prev?.kind ? { kind: prev.kind } : {})),
        ...(hasNonEmptyRawInput ? { rawInput: update.rawInput } : (prev?.rawInput !== undefined ? { rawInput: prev.rawInput } : {})),
        ...(hasNonEmptyArgs ? { args: update.args } : (prev?.args !== undefined ? { args: prev.args } : {})),
        _meta: {
          ...(prev?._meta || {}),
          ...(update._meta || {}),
          antigravity: {
            ...(prev?._meta?.antigravity || {}),
            ...(update._meta?.antigravity || {}),
          },
        },
        ...(mergedContent !== undefined ? { content: mergedContent } : {}),
      };
      agyState.acpToolCalls.set(tcId, mergedTc);

      const statusLower = String(mergedTc.status || 'in_progress').toLowerCase();
      const failed = statusLower === 'failed' || statusLower === 'error' || statusLower === 'cancelled';
      const isDone = statusLower === 'completed' || failed;
      const { rawName, serverName, args, autoReview: inferredAutoReview } = inferAgyAcpToolIdentity(mergedTc);
      const { outputText, diffs, exitCode } = extractAgyAcpToolOutput(mergedTc);

      if (String(rawName || '').trim().toLowerCase() === 'update_steps') {
        const rawSteps = Array.isArray(args?.steps)
          ? args.steps
          : (Array.isArray(mergedTc.rawInput?.steps) ? mergedTc.rawInput.steps : []);
        const plan = normalizeAgyStepChecklist(rawSteps);
        if (plan.length) {
          agyState.latestPlanChecklist = plan;
          if (runRecord) runRecord.planChecklist = plan;
          emit('turn/plan/updated', {
            explanation: '',
            plan,
            source: 'update_steps',
          });
        }
        return;
      }

      if (diffs.length === 0 && (mergedTc.kind === 'execute' || /^(run_command|bash|sh|execute_command)$/i.test(rawName))) {
        const cmdId = `${turnId}:acp-cmd:${tcId}`;
        const previous = itemsById.get(cmdId);
        const commandText = String(args.CommandLine || args.command_line || args.command || mergedTc.title || previous?.command || '');
        const outStr = outputText || previous?.aggregatedOutput || '';
        const bgTaskId = extractAgyBackgroundTaskLaunch(outputText)
          || (!outputText ? extractAgyBackgroundTaskLaunch(previous?.aggregatedOutput || '') : null);
        const bgLogMatch = outStr.match(/Task logs are available at:\s*file:\/\/(\/[^\s\r\n"]+)/i);
        const isDaemon = Boolean(args.IsDaemon === true || args.is_daemon === true);
        if (!isDaemon && !failed) agyState.sawPotentialAsyncToolInTurn = true;
        const isBackgroundedCmd = Boolean(bgTaskId && !isDaemon && !failed);
        const effectiveDone = isDone && !isBackgroundedCmd;
        upsertItem({
          type: 'commandExecution',
          id: cmdId,
          pluginId: null,
          scriptPath: null,
          command: commandText,
          cwd: String(args.Cwd || args.cwd || cwd),
          processId: null,
          source: 'agent',
          status: failed ? 'failed' : (effectiveDone ? 'completed' : 'inProgress'),
          commandActions: [],
          aggregatedOutput: outStr || null,
          exitCode: effectiveDone ? (exitCode ?? (failed ? 1 : 0)) : null,
          durationMs: null,
          ...((inferredAutoReview || previous?.autoReview) ? { autoReview: inferredAutoReview || previous.autoReview } : {}),
        }, effectiveDone);
        if (isBackgroundedCmd) {
          registerAgyBackgroundTask(agyState, {
            cmdId,
            outputText: outStr,
            taskId: bgTaskId,
            logPath: bgLogMatch ? bgLogMatch[1] : '',
            stepNum: null,
            itemsById,
            upsertItem,
          });
        }
        return;
      }

      const toolId = `${turnId}:acp-tool:${tcId}`;
      const prevToolItem = itemsById.get(toolId);
      const effectiveAutoReview = inferredAutoReview || prevToolItem?.autoReview || null;
      if (diffs.length > 0) {
        upsertItem({
          type: 'fileChange',
          id: toolId,
          status: failed ? 'failed' : (isDone ? 'completed' : 'inProgress'),
          changes: diffs.map((d) => ({
            path: d.path || rawName,
            kind: d.kind,
            diff: d.diff,
            ...(d.hunkCount > 1 ? { hunkCount: d.hunkCount } : {}),
          })),
          ...(effectiveAutoReview ? { autoReview: effectiveAutoReview } : {}),
        }, isDone);
        return;
      }

      const previous = itemsById.get(toolId);
      const effectiveArgs = Object.keys(args).length ? args : (previous?.arguments ?? {});
      const structuredResult = mergedTc.rawOutput != null
        ? (typeof mergedTc.rawOutput === 'object' && Array.isArray(mergedTc.rawOutput.content)
            ? mergedTc.rawOutput
            : { content: [{ type: 'text', text: outputText || JSON.stringify(mergedTc.rawOutput) }] })
        : (outputText ? { content: [{ type: 'text', text: outputText }] } : (previous?.result ?? null));
      const toolItem = classifyExternalToolItem({
        itemId: toolId,
        rawName,
        serverName,
        rawArgs: effectiveArgs,
        structuredResult,
        outputText,
        errorObj: failed ? { message: outputText || `Antigravity tool ${rawName} failed` } : null,
        failed,
        isDone,
        isMcpExplicit: Boolean(serverName || rawName === 'call_mcp_tool'),
        defaultNamespace: 'antigravity',
        durationMs: null,
      });
      if (effectiveAutoReview) toolItem.autoReview = effectiveAutoReview;
      upsertItem(toolItem, isDone);

      if (!failed && /^(schedule|invoke_subagent|swarm|swarm_wait)$/i.test(rawName)) {
        agyState.sawPotentialAsyncToolInTurn = true;
      }
      recordAgyAsyncToolWait(agyState, {
        toolId,
        rawName,
        rawArgs: effectiveArgs,
        rawOutStr: outputText,
        failed,
        stepNum: null,
        defaultToolStallMs: toolStallMs,
      });
      reconcileAgyAsyncToolManagement(agyState, {
        rawName,
        rawArgs: effectiveArgs,
        rawOutStr: outputText,
        isDone,
        completePendingBackgroundTask: (bg, code) => completeAgyPendingBackgroundTask(agyState, bg, {
          itemsById,
          completedItemIds,
          upsertItem,
          exitCode: code,
        }),
      });
    }
  }

  #handleAgyEvent({
    event,
    turnId,
    cwd,
    itemsById,
    completedItemIds,
    upsertItem,
    emit,
    onSession,
    onUsage,
    onFailed,
    onRecovered = null,
    agyState = null,
  }) {
    if (!event || typeof event !== 'object') return;
    const state = agyState || createAgyLegStreamState();
    const convId = event.conversation_id || event.conversationId || event.session_id || event.sessionId || event.cascade_id || event.cascadeId;
    if (typeof convId === 'string' && convId) {
      onSession(convId);
    }

    const resultObj = event.result && typeof event.result === 'object' ? event.result : null;
    const convFromResult = resultObj?.conversation_id || resultObj?.conversationId;
    if (typeof convFromResult === 'string' && convFromResult) onSession(convFromResult);
    const step = event.step_update || event.stepUpdate || event;
    const type = String(event.event || event.type || step.step_type || step.type || '');
    const explicitStepRaw = step.step_index ?? step.stepIndex ?? null;
    const explicitStepKey = explicitStepRaw !== null && explicitStepRaw !== undefined && explicitStepRaw !== ''
      ? String(explicitStepRaw)
      : null;
    const stepIdx = explicitStepRaw ?? event.sequence ?? '0';
    const curStepNum = explicitStepRaw !== null && explicitStepRaw !== undefined && explicitStepRaw !== '' && Number.isFinite(Number(explicitStepRaw))
      ? Number(explicitStepRaw)
      : null;

    const completePendingBackgroundTask = (bg, exitCode = 0) => {
      completeAgyPendingBackgroundTask(state, bg, { itemsById, completedItemIds, upsertItem, exitCode });
    };

    expireElapsedAgyAsyncWaits(state);
    if (curStepNum !== null && state.pendingBackgroundTasks.size > 0) {
      for (const bg of [...state.pendingBackgroundTasks.values()]) {
        if (syncAgyBackgroundTaskLogSync(bg, itemsById, upsertItem)) {
          state.lastBackgroundLogActivityAt = Date.now();
        }
        if (
          bg.stepNum !== null
          && curStepNum >= bg.stepNum + 2
          && !bg.managedExplicitly
          && state.activeAsyncWaits.size === 0
        ) {
          completePendingBackgroundTask(bg, 0);
        }
      }
    }

    const closeActiveReasoning = () => {
      if (!state.activeReasoningId) return;
      const prevReasoning = itemsById.get(state.activeReasoningId);
      if (prevReasoning && !completedItemIds?.has(prevReasoning.id)) {
        upsertItem(prevReasoning, true);
      }
      state.activeReasoningId = null;
      state.activeReasoningStepKey = null;
      state.needNewReasoningSeg = true;
    };

    const closeActiveMessageAsCommentary = () => {
      if (!state.activeMessageId) return;
      const prevMsg = itemsById.get(state.activeMessageId);
      if (prevMsg) {
        prevMsg.phase = 'commentary';
        upsertItem(prevMsg, !completedItemIds?.has(prevMsg.id));
      }
      state.activeMessageId = null;
      state.activeMessageStepKey = null;
      state.needNewMessageSeg = true;
    };

    const allocateReasoningId = (stepKey) => {
      const idx = state.activeReasoningId || state.needNewReasoningSeg ? (state.reasoningSegIndex + 1) : state.reasoningSegIndex;
      state.reasoningSegIndex = idx;
      state.activeReasoningId = idx === 0 ? `${turnId}:reasoning` : `${turnId}:reasoning:${idx}`;
      state.activeReasoningStepKey = stepKey;
      state.needNewReasoningSeg = false;
      return state.activeReasoningId;
    };

    const allocateMessageId = (stepKey) => {
      const idx = state.activeMessageId || state.needNewMessageSeg ? (state.messageSegIndex + 1) : state.messageSegIndex;
      state.messageSegIndex = idx;
      state.activeMessageId = idx === 0 ? `${turnId}:message` : `${turnId}:message:${idx}`;
      state.activeMessageStepKey = stepKey;
      state.needNewMessageSeg = false;
      return state.activeMessageId;
    };

    const stepUsage = step !== event ? (step.usage || step.usage_metadata || step.usageMetadata) : null;
    const topUsage = event.usage || event.usage_metadata || event.usageMetadata || resultObj?.usage || resultObj?.usageMetadata;
    if (typeof onUsage === 'function') {
      if (stepUsage) {
        onUsage(stepUsage, `agy-step:${stepIdx}`, { isSummary: false });
      } else if (topUsage) {
        const isSummary = type === 'result';
        onUsage(topUsage, isSummary ? 'agy-result' : `agy-step:${stepIdx}`, {
          isSummary,
          numTurns: event.num_turns ?? event.numTurns ?? resultObj?.num_turns ?? 1,
        });
      }
    }

    const summaryPending = Boolean(event.summary_pending || event.summaryPending || step.summary_pending || step.summaryPending);
    const compactionInfo = event.compaction_info || event.compactionInfo || step.compaction_info || step.compactionInfo;
    const stepTypeUpper = String(step.step_type || type || '').toUpperCase();
    if (summaryPending || compactionInfo || stepTypeUpper.includes('CHECKPOINT') || stepTypeUpper === 'COMPACTION') {
      closeActiveReasoning();
      closeActiveMessageAsCommentary();
      const compactId = `${turnId}:compact:${stepIdx}`;
      const stateStrCompact = String(step.state || event.status || '').toUpperCase();
      const isCompactDone = !summaryPending && (
        Boolean(compactionInfo)
        || stateStrCompact.includes('DONE')
        || stateStrCompact.includes('COMPLETED')
        || type === 'result'
      );
      const wasDone = completedItemIds?.has(compactId);
      upsertItem({ type: 'contextCompaction', id: compactId }, isCompactDone);
      if (!wasDone && isCompactDone) {
        emit('thread/compacted', {});
      }
    }

    if (Array.isArray(event.plan) || Array.isArray(step.plan)) {
      emit('turn/plan/updated', {
        explanation: event.explanation || step.explanation || '',
        plan: event.plan || step.plan,
      });
    }

    const thinkingDelta = step.thinking_delta ?? step.thinkingDelta ?? (type === 'thinking_delta' ? event.delta : '');
    const fullThinking = step.thinking ?? '';
    if (thinkingDelta || fullThinking) {
      if (state.activeReasoningId && !state.needNewReasoningSeg) {
        const prevReasoning = itemsById.get(state.activeReasoningId);
        const prevText = prevReasoning?.summary?.[0] || '';
        const stepChanged = explicitStepKey !== null
          && state.activeReasoningStepKey !== null
          && explicitStepKey !== state.activeReasoningStepKey;
        const incompatibleFull = !thinkingDelta && Boolean(fullThinking) && Boolean(prevText) && !fullThinking.startsWith(prevText);
        if (stepChanged || incompatibleFull) {
          closeActiveReasoning();
        } else if (explicitStepKey !== null && state.activeReasoningStepKey === null) {
          state.activeReasoningStepKey = explicitStepKey;
        }
      }
      const reasonId = (state.activeReasoningId && !state.needNewReasoningSeg)
        ? state.activeReasoningId
        : allocateReasoningId(explicitStepKey);
      const existing = itemsById.get(reasonId) || {
        type: 'reasoning',
        id: reasonId,
        summary: [''],
        content: [],
      };
      const current = existing.summary?.[0] || '';
      const next = thinkingDelta ? (current + thinkingDelta) : fullThinking;
      const delta = thinkingDelta || (fullThinking.startsWith(current) ? fullThinking.slice(current.length) : fullThinking);
      existing.summary = [next];
      upsertItem(existing, false);
      if (delta) {
        emit('item/reasoning/summaryTextDelta', { itemId: reasonId, delta });
      }
    }

    const textDelta = step.text_delta ?? step.textDelta ?? (type === 'text_delta' || type === 'content_block_delta' ? (event.delta?.text ?? event.delta) : '');
    let fullText = step.text ?? (type === 'result' ? (typeof event.output === 'string' ? event.output : (typeof resultObj?.response === 'string' ? resultObj.response : '')) : '');
    if (type === 'result' && !textDelta && fullText) {
      const msgPrefix = `${turnId}:message`;
      const activeId = (state.activeMessageId && !state.needNewMessageSeg) ? state.activeMessageId : null;
      const earlierLegMsgs = [];
      for (const item of itemsById.values()) {
        if (item?.type === 'agentMessage' && String(item.id || '').startsWith(msgPrefix) && item.id !== activeId) {
          earlierLegMsgs.push(item);
        }
      }
      if (earlierLegMsgs.length > 0) {
        let rem = fullText;
        for (const msg of earlierLegMsgs) {
          const seg = String(msg?.text || '');
          if (!seg) continue;
          if (rem.startsWith(seg)) {
            rem = rem.slice(seg.length);
          } else {
            const trimmedRem = rem.replace(/^[\r\n\s]+/, '');
            const trimmedSeg = seg.trim();
            if (trimmedSeg && trimmedRem.startsWith(trimmedSeg)) {
              rem = trimmedRem.slice(trimmedSeg.length).replace(/^\r?\n/, '');
            }
          }
        }
        fullText = rem;
      }
      const activeExisting = activeId ? itemsById.get(activeId) : null;
      const activeCurrent = String(activeExisting?.text || '');
      if (
        !fullText.trim()
        || (
          activeCurrent
          && (
            fullText.trim() === activeCurrent.trim()
            || activeCurrent.trimEnd().endsWith(fullText.trim())
            || fullText.trimEnd().endsWith(activeCurrent.trim())
          )
        )
      ) {
        const lastMsg = activeExisting || earlierLegMsgs.at(-1);
        if (lastMsg) {
          lastMsg.phase = 'final_answer';
          if (!completedItemIds?.has(lastMsg.id)) {
            upsertItem(lastMsg, true);
          }
        }
        state.sawTerminalResult = true;
        fullText = '';
      }
    }
    if (textDelta || fullText) {
      if (state.activeReasoningId) {
        const prevReasoning = itemsById.get(state.activeReasoningId);
        if (prevReasoning && !completedItemIds?.has(prevReasoning.id)) {
          upsertItem(prevReasoning, true);
        }
      }
      if (type === 'result' && state.activeMessageId && !state.needNewMessageSeg && !textDelta && fullText) {
        const activeExisting = itemsById.get(state.activeMessageId);
        const activeCurrent = activeExisting?.text || '';
        if (activeCurrent && !fullText.startsWith(activeCurrent)) {
          if (
            activeCurrent.trimEnd().endsWith(fullText.trim())
            || fullText.trimEnd().endsWith(activeCurrent.trim())
          ) {
            activeExisting.phase = 'final_answer';
            if (!completedItemIds?.has(activeExisting.id)) {
              upsertItem(activeExisting, true);
            }
            state.sawTerminalResult = true;
          } else {
            closeActiveMessageAsCommentary();
          }
        }
      } else if (state.activeMessageId && !state.needNewMessageSeg) {
        const prevMsg = itemsById.get(state.activeMessageId);
        const prevText = prevMsg?.text || '';
        const stepChanged = type !== 'result'
          && explicitStepKey !== null
          && state.activeMessageStepKey !== null
          && explicitStepKey !== state.activeMessageStepKey;
        const incompatibleFull = type !== 'result'
          && !textDelta
          && Boolean(fullText)
          && Boolean(prevText)
          && !fullText.startsWith(prevText);
        if (stepChanged || incompatibleFull) {
          closeActiveMessageAsCommentary();
        } else if (explicitStepKey !== null && state.activeMessageStepKey === null) {
          state.activeMessageStepKey = explicitStepKey;
        }
      }

      if (!(type === 'result' && state.sawTerminalResult)) {
        const msgId = (state.activeMessageId && !state.needNewMessageSeg)
          ? state.activeMessageId
          : allocateMessageId(explicitStepKey);
        const existing = itemsById.get(msgId) || {
          type: 'agentMessage',
          id: msgId,
          text: '',
          phase: 'final_answer',
          memoryCitation: null,
          delivery: null,
          questions: null,
        };
        const current = existing.text || '';
        const next = textDelta ? (current + textDelta) : fullText;
        const delta = textDelta || (fullText.startsWith(current) ? fullText.slice(current.length) : fullText);
        existing.text = next;
        existing.phase = 'final_answer';
        const shouldCompleteNow = type === 'result' && !completedItemIds?.has(msgId);
        if (!shouldCompleteNow) {
          upsertItem(existing, false);
        }
        if (delta) {
          emit('item/agentMessage/delta', { itemId: msgId, delta });
        }
        if (shouldCompleteNow) {
          upsertItem(existing, true);
        }
      }
    }

    const runCmd = step.run_command || step.runCommand;
    const toolInfo = step.tool_info || step.toolInfo || event.tool_info || event.toolInfo;
    const mcpTool = step.mcp_tool || step.mcpTool;
    const subagentInfo = step.subagent_info || step.subagentInfo || event.subagent_info || event.subagentInfo;
    const stateStr = String(step.state || event.status || '').toUpperCase();
    const isDone = stateStr.includes('DONE') || stateStr.includes('COMPLETED') || type === 'result';

    if (runCmd || mcpTool || toolInfo || step.tool_name || subagentInfo) {
      closeActiveReasoning();
      closeActiveMessageAsCommentary();
    }

    if (subagentInfo && Array.isArray(subagentInfo.subagents) && subagentInfo.subagents.length > 0) {
      const subItemId = `${turnId}:subagents:${stepIdx}`;
      const agentsStates = {};
      let anyRunning = false;
      subagentInfo.subagents.forEach((sub, idx) => {
        if (!sub || typeof sub !== 'object') return;
        const key = String(sub.role || sub.name || sub.type_name || sub.conversation_id || `subagent-${idx + 1}`);
        // A spawn step can finish before its child; an explicit child terminal
        // state can also arrive while the enclosing step is still running.
        const mappedSt = agySubagentStatus(sub.state || sub.status);
        if (mappedSt === 'running') anyRunning = true;
        const detail = [
          sub.type_name ? `type=${sub.type_name}` : '',
          sub.conversation_id ? `id=${sub.conversation_id}` : '',
          Array.isArray(sub.workspace_uris) && sub.workspace_uris.length ? `worktree=${sub.workspace_uris[0]}` : '',
        ].filter(Boolean);
        agentsStates[key] = { status: mappedSt, message: detail.length ? `[${detail.join(' · ')}]` : '' };
      });
      upsertItem({
        type: 'collabAgentToolCall', id: subItemId, tool: 'invoke_subagent',
        status: !anyRunning ? 'completed' : 'inProgress',
        model: '', reasoningEffort: '',
        prompt: String(subagentInfo.description || subagentInfo.prompt || 'Antigravity Subagents'),
        receiverThreadIds: [], agentsStates,
      }, !anyRunning);
      if (anyRunning) {
        state.activeAsyncWaits.set(subItemId, { toolId: subItemId, toolName: 'invoke_subagent', taskId: '', stepNum: curStepNum, extraStallMs: 1_800_000 });
      } else {
        state.activeAsyncWaits.delete(subItemId);
      }
    }

    if (runCmd || (toolInfo && /^(run_command|bash|sh|execute_command)$/i.test(String(toolInfo.name || step.tool_name || '')))) {
      const cmdId = `${turnId}:cmd:${stepIdx}`;
      const previous = itemsById.get(cmdId);
      const parsedToolParams = parseToolObjectArgs(toolInfo?.parameters ?? toolInfo?.arguments);
      const commandText = String(
        runCmd?.submitted_command_line
        || runCmd?.submittedCommandLine
        || runCmd?.proposed_command_line
        || runCmd?.proposedCommandLine
        || runCmd?.command_line
        || runCmd?.commandLine
        || runCmd?.command
        || parsedToolParams.CommandLine
        || parsedToolParams.command_line
        || parsedToolParams.command
        || previous?.command
        || '',
      );
      const rawCmdOut = runCmd?.combined_output?.full
        ?? runCmd?.combinedOutput?.full
        ?? runCmd?.output
        ?? runCmd?.stdout
        ?? toolInfo?.output
        ?? toolInfo?.result
        ?? previous?.aggregatedOutput
        ?? '';
      const outputText = typeof rawCmdOut === 'string' ? rawCmdOut : JSON.stringify(rawCmdOut);
      const bgTaskId = extractAgyBackgroundTaskLaunch(outputText);
      const bgLogMatch = outputText.match(/Task logs are available at:\s*file:\/\/(\/[^\s\r\n"]+)/i);
      const isDaemon = Boolean(
        parsedToolParams.IsDaemon === true
        || parsedToolParams.is_daemon === true
        || runCmd?.is_daemon
        || runCmd?.isDaemon
      );
      const isBackgroundedCmd = Boolean(bgTaskId && !isDaemon && type !== 'result' && stateStr !== 'STATE_ERROR');
      const effectiveDone = isDone && !isBackgroundedCmd;
      const cmdItem = {
        type: 'commandExecution',
        id: cmdId,
        pluginId: null,
        scriptPath: null,
        command: commandText,
        cwd: String(runCmd?.cwd || parsedToolParams.Cwd || parsedToolParams.cwd || cwd),
        processId: null,
        source: 'agent',
        status: effectiveDone ? 'completed' : 'inProgress',
        commandActions: [],
        aggregatedOutput: outputText || null,
        exitCode: effectiveDone ? (runCmd?.exit_code ?? runCmd?.exitCode ?? 0) : null,
        durationMs: null,
      };
      upsertItem(cmdItem, effectiveDone);
      if (isBackgroundedCmd) {
        registerAgyBackgroundTask(state, {
          cmdId,
          outputText,
          taskId: bgTaskId,
          logPath: bgLogMatch ? bgLogMatch[1] : '',
          stepNum: curStepNum,
          itemsById,
          upsertItem,
        });
      }
    } else if (mcpTool || toolInfo || step.tool_name) {
      const toolId = `${turnId}:tool:${stepIdx}`;
      const previous = itemsById.get(toolId);
      const rawName = String(mcpTool?.tool_name || mcpTool?.name || toolInfo?.name || step.tool_name || previous?.tool || 'tool');
      const serverName = String(mcpTool?.server_name || mcpTool?.server || toolInfo?.server || '');
      const rawArgs = mcpTool?.arguments ?? toolInfo?.parameters ?? toolInfo?.arguments ?? previous?.arguments ?? {};
      const rawOut = mcpTool?.output ?? mcpTool?.result ?? toolInfo?.output ?? toolInfo?.result;
      const rawOutStr = typeof rawOut === 'string' ? rawOut : '';
      const structuredResult = rawOut != null
        ? (typeof rawOut === 'object' && Array.isArray(rawOut.content) ? rawOut : { content: [{ type: 'text', text: rawOutStr || JSON.stringify(rawOut) }] })
        : (previous?.result ?? null);
      const errMsg = step.error?.error_message || step.error_message || null;
      const failed = Boolean(stateStr === 'STATE_ERROR' || errMsg);
      const toolItem = classifyExternalToolItem({
        itemId: toolId,
        rawName,
        serverName,
        rawArgs,
        structuredResult,
        outputText: rawOutStr,
        errorObj: errMsg ? { message: String(errMsg) } : null,
        failed,
        isDone,
        isMcpExplicit: Boolean(mcpTool || mcpTool?.server_name || mcpTool?.server || toolInfo?.server),
        defaultNamespace: 'antigravity',
        durationMs: null,
      });
      upsertItem(toolItem, isDone);

      recordAgyAsyncToolWait(state, { toolId, rawName, rawArgs, rawOutStr, failed, stepNum: curStepNum });
      reconcileAgyAsyncToolManagement(state, {
        rawName,
        rawArgs,
        rawOutStr,
        isDone,
        completePendingBackgroundTask,
      });
    }

    if (type === 'result') {
      state.sawTerminalResult = true;
      state.activeAsyncWaits.clear();
      if (state.pendingBackgroundTasks.size > 0) {
        for (const bg of [...state.pendingBackgroundTasks.values()]) {
          completePendingBackgroundTask(bg, 0);
        }
      }
      if (state.activeReasoningId) {
        const prevReasoning = itemsById.get(state.activeReasoningId);
        if (prevReasoning && !completedItemIds?.has(prevReasoning.id)) {
          upsertItem(prevReasoning, true);
        }
      }
      if (state.activeMessageId) {
        const prevMsg = itemsById.get(state.activeMessageId);
        if (prevMsg && !completedItemIds?.has(prevMsg.id)) {
          upsertItem(prevMsg, true);
        }
      }
      const hasAssistantAnswer = Boolean(
        (typeof event.output === 'string' && event.output.trim())
        || (typeof resultObj?.response === 'string' && resultObj.response.trim())
        || [...itemsById.values()].some((item) => item?.type === 'agentMessage' && String(item.text || '').trim()),
      );
      const resultFailed = Boolean(
        (event.finished_reason && ['error', 'print_timeout'].includes(String(event.finished_reason)))
        || stateStr === 'STATE_ERROR'
        || (
          !hasAssistantAnswer
          && (
            event.error
            || event.error_message
            || resultObj?.error
            || event.is_error === true
          )
        ),
      );
      if (resultFailed) {
        onFailed({
          message: event.error?.message
            || event.error_message
            || resultObj?.error?.message
            || (typeof event.error === 'string' ? event.error : '')
            || `Antigravity finished with ${event.finished_reason || 'error'}`,
        });
      } else {
        onRecovered?.();
      }
    } else if (
      !mcpTool && !toolInfo && !step.tool_name && !subagentInfo
      && (stateStr === 'STATE_ERROR' || step.error?.error_message || step.error_message)
    ) {
      onFailed({ message: step.error?.error_message || step.error_message || 'Antigravity step error' });
    }
  }

  #handleCompanionEvent(companion, event) {
    if (!event || typeof event !== 'object') return;
    const type = String(event.type || '');
    const eventThreadId = String(event.threadId || event.message?.thread_id || event.interaction?.thread_id || event.run?.thread_id || '').trim();
    if (!eventThreadId) return;
    const eventTurnId = String(
      event.message?.turn_id || event.interaction?.turn_id || event.run?.turn_id
      || event.turnId || event.turn_id || ''
    ).trim();
    for (const waiter of this.companionTurnWaiters.values()) {
      if (waiter.settled) continue;
      if (waiter.companion !== companion || waiter.remoteThreadId !== eventThreadId) continue;
      if (!waiter.remoteTurnId && type === 'user_message' && event.message?.task_id === waiter.cwebTurnId && eventTurnId) {
        waiter.remoteTurnId = eventTurnId;
        waiter.onTurnBound?.(eventTurnId, event.message || null, event.run || null);
        for (const early of waiter.early.splice(0)) {
          if (early.eventTurnId === waiter.remoteTurnId) waiter.onEvent(early.type, early.event);
        }
        continue;
      }
      if (!waiter.remoteTurnId) {
        if (eventTurnId && waiter.early.length < 64) waiter.early.push({ type, event, eventTurnId });
        continue;
      }
      if (eventTurnId && eventTurnId !== waiter.remoteTurnId) continue;
      if (!eventTurnId && !['review_status', 'delivery_updated'].includes(type)) continue;
      waiter.onEvent(type, event);
    }
  }

  async #runCompanionLeg({
    cwd,
    currentAttachedFiles,
    threadId,
    turnId,
    legTurnId,
    currentModel,
    currentPrompt,
    ledgerBefore,
    runRecord,
    upsertItem,
    emit,
    setNewSessionId,
    setCurrentCancelAcpPrompt,
  }) {
    const companion = currentModel.engine;
    const adapter = this.companionsHub?.[companion];
    if (!adapter?.enabled || typeof adapter.sendScheduled !== 'function') {
      return {
        turnStatus: 'failed',
        turnError: { message: `伴侣通道 ${companion} 当前未启用或不可用。` },
        userPromptSubmitted: false,
        completedSteps: 0,
      };
    }
    const sKey = this.#sessionKeyForEngine(companion);
    const existingRemoteTid = String(ledgerBefore?.[sKey] || '').trim();
    const remoteThreadId = existingRemoteTid || companionTaskThread(threadId);
    const statusItemId = `${legTurnId}-companion-status`;
    const msgItemId = `${legTurnId}-companion-msg`;
    const compDisplayName = companions[companion]?.name || companion;
    let emittedMsgText = '';
    const timeoutMs = Math.max(
      1000,
      Number(this.env.CWEB_COMPANION_TURN_TIMEOUT_MS) || (companion === 'gemini' ? 20 * 60 * 1000 : 10 * 60 * 1000),
    );

    const liveRun = {
      thread_id: remoteThreadId,
      turn_id: '',
      state: 'dispatched',
      status: 'running',
      status_text: `正在派发至 ${compDisplayName} 伴侣通道…`,
      step_detail: '',
      phase: 'dispatching',
      steps: [],
      progress: { started_at: new Date().toISOString(), phase: 'dispatching' },
      updated_at: new Date().toISOString(),
      cooldown_wake_at: null,
      web_ended: false,
      approval_hint: false,
      approval_confirmed: false,
      approval_card: false,
      approval_target: '',
      approval_manual: '',
      approval_quiet_since: null,
      review_observed: false,
      native_approval: null,
      delivery: null,
    };

    const normalizeSteps = (rawSteps) => {
      if (!Array.isArray(rawSteps)) return [];
      const out = [];
      for (const s of rawSteps) {
        const text = typeof s === 'string' ? s.trim() : String(s?.text || '').trim();
        if (!text) continue;
        const at = typeof s === 'object' && s?.at ? String(s.at) : '';
        if (out.length && out[out.length - 1].text === text) {
          if (at) out[out.length - 1].at = at;
          continue;
        }
        out.push(at ? { text, at } : { text });
      }
      return out.slice(-8);
    };

    const mergeLiveRunPatch = (rawRun = {}) => {
      if (!rawRun || typeof rawRun !== 'object') return;
      if (rawRun.thread_id && rawRun.thread_id !== remoteThreadId) return;
      if (liveRun.turn_id && rawRun.turn_id && rawRun.turn_id !== liveRun.turn_id) return;
      if (rawRun.turn_id) liveRun.turn_id = String(rawRun.turn_id).trim();
      if (rawRun.state !== undefined) liveRun.state = rawRun.state;
      if (rawRun.status !== undefined) liveRun.status = rawRun.status;
      if (typeof rawRun.status_text === 'string' && rawRun.status_text.trim()) liveRun.status_text = rawRun.status_text.trim();
      if (rawRun.step_detail !== undefined) liveRun.step_detail = String(rawRun.step_detail || '').trim();
      if (rawRun.phase !== undefined) liveRun.phase = String(rawRun.phase || '').trim();
      if (Array.isArray(rawRun.steps)) liveRun.steps = normalizeSteps(rawRun.steps);
      if (rawRun.progress && typeof rawRun.progress === 'object') liveRun.progress = { ...liveRun.progress, ...rawRun.progress };
      if (rawRun.updated_at) liveRun.updated_at = String(rawRun.updated_at);
      else liveRun.updated_at = new Date().toISOString();
      if (Object.hasOwn(rawRun, 'cooldown_wake_at')) liveRun.cooldown_wake_at = rawRun.cooldown_wake_at || null;
      if (Object.hasOwn(rawRun, 'web_ended')) liveRun.web_ended = Boolean(rawRun.web_ended);
      if (Object.hasOwn(rawRun, 'approval_hint')) liveRun.approval_hint = Boolean(rawRun.approval_hint);
      if (Object.hasOwn(rawRun, 'approval_confirmed')) liveRun.approval_confirmed = Boolean(rawRun.approval_confirmed);
      if (Object.hasOwn(rawRun, 'approval_card')) liveRun.approval_card = Boolean(rawRun.approval_card);
      if (Object.hasOwn(rawRun, 'approval_target')) liveRun.approval_target = String(rawRun.approval_target || '').trim();
      if (Object.hasOwn(rawRun, 'approval_manual')) liveRun.approval_manual = String(rawRun.approval_manual || '').trim();
      if (Object.hasOwn(rawRun, 'approval_quiet_since')) liveRun.approval_quiet_since = rawRun.approval_quiet_since || null;
      if (Object.hasOwn(rawRun, 'review_observed')) liveRun.review_observed = Boolean(rawRun.review_observed);
      if (Object.hasOwn(rawRun, 'native_approval')) liveRun.native_approval = rawRun.native_approval || null;
    };

    let previousStatus = '';
    const pushStatus = (lines, { done = false, finalStatus = '', force = false } = {}) => {
      const summary = [...new Set((Array.isArray(lines) ? lines : []).map((l) => String(l || '').trim()).filter(Boolean))].slice(-8);
      if (summary.length && !liveRun.status_text) liveRun.status_text = summary[summary.length - 1];
      const runSnapshot = {
        ...liveRun,
        steps: liveRun.steps.slice(-8),
        ...(liveRun.progress ? { progress: { ...liveRun.progress } } : {}),
        ...(liveRun.native_approval ? { native_approval: { ...liveRun.native_approval } } : {}),
        ...(liveRun.delivery ? { delivery: { ...liveRun.delivery } } : {}),
      };
      const key = JSON.stringify([
        done,
        finalStatus,
        summary,
        runSnapshot.turn_id,
        runSnapshot.state,
        runSnapshot.status,
        runSnapshot.status_text,
        runSnapshot.step_detail,
        runSnapshot.steps,
        runSnapshot.cooldown_wake_at,
        runSnapshot.web_ended,
        runSnapshot.approval_hint,
        runSnapshot.approval_confirmed,
        runSnapshot.approval_card,
        runSnapshot.approval_target,
        runSnapshot.approval_manual,
        runSnapshot.native_approval?.state || '',
        runSnapshot.native_approval?.auto_submitted || 0,
        runSnapshot.progress?.phase || '',
        runSnapshot.progress?.picked_up_at || '',
        runSnapshot.progress?.finished_at || '',
      ]);
      if (!force && !done && previousStatus === key) return;
      previousStatus = key;
      const item = {
        type: 'companionRun',
        id: statusItemId,
        companion,
        remoteThreadId,
        remoteTurnId: runSnapshot.turn_id || '',
        done: Boolean(done),
        ...(finalStatus ? { finalStatus } : {}),
        summary: summary.length ? summary : [runSnapshot.status_text || `${compDisplayName} 正在处理…`],
        run: runSnapshot,
      };
      upsertItem(item, done);
      if (!done) {
        emit('cweb/companionStream', { kind: 'run', item });
        emit('turn/progress', {
          progress: {
            kind: 'companion',
            companion,
            statusText: summary[summary.length - 1] || runSnapshot.status_text || `${compDisplayName} 正在处理…`,
            approvalHint: Boolean(runSnapshot.approval_hint),
            approvalCard: Boolean(runSnapshot.approval_card),
            awaitingFinal: isAwaitingCompanionReply(companion, runSnapshot),
          },
        });
      }
    };

    let lastDraftItem = null;
    let lastExtras = '';
    let finalReplyEmitted = false;
    const pushReply = (message, isFinal) => {
      const result = taskReply(message);
      const nextText = result.text;
      if (!nextText && !isFinal) return;
      if (message?.progress && typeof message.progress === 'object') {
        liveRun.progress = { ...liveRun.progress, ...message.progress };
      }
      const followups = Array.isArray(message?.followups)
        ? message.followups.filter((f) => f && typeof f === 'object' && typeof f.label === 'string' && f.label.trim())
        : [];
      const item = {
        type: 'agentMessage',
        id: msgItemId,
        ...result,
        companion,
        remoteThreadId,
        remoteTurnId: liveRun.turn_id,
        streaming: !isFinal,
        followups,
        ...(liveRun.progress ? { progress: { ...liveRun.progress } } : {}),
        updatedAt: String(message?.updated_at || message?.created_at || new Date().toISOString()),
        ...(message?.turn_status ? { turnStatus: String(message.turn_status) } : {}),
        phase: isFinal ? 'final_answer' : 'commentary',
        memoryCitation: null,
        delivery: null,
        questions: null,
      };
      // Delta frames can only append plain text. Media and suggestions may
      // change independently, even while the draft body stays the same.
      const extras = item.media.length || item.links.length || followups.length
        ? JSON.stringify([item.media, item.links, followups]) : '';
      if (isFinal) {
        finalReplyEmitted = true;
        lastDraftItem = null;
        liveRun.state = 'done';
        liveRun.status = 'completed';
        liveRun.approval_hint = false;
        liveRun.approval_card = false;
        liveRun.approval_confirmed = false;
        pushStatus([`${compDisplayName} 已完成回复`], { done: true, finalStatus: 'completed', force: true });
        upsertItem({ ...item, streaming: false, companionEvent: 'final' }, true);
      } else if (nextText !== emittedMsgText || extras !== lastExtras) {
        lastDraftItem = item;
        upsertItem(item);
        if (!extras && !lastExtras && nextText.startsWith(emittedMsgText)) {
          emit('item/agentMessage/delta', { itemId: msgItemId, kind: 'append', delta: nextText.slice(emittedMsgText.length) });
        } else {
          emit('cweb/companionStream', { kind: 'replace', item });
        }
      }
      lastExtras = extras;
      emittedMsgText = nextText;
    };

    return await new Promise((resolve) => {
      let settled = false;
      let deadline;
      const approvalHintDelayMs = Math.max(50, Number(this.env.CWEB_COMPANION_APPROVAL_HINT_MS) || 10_000);
      const bridgedReqIds = new Set();
      let approvalHintTimer = null;
      let approvalHintReqId = '';
      let approvalRun = null;
      let approvalShown = false;

      const clearBridgedReq = (reqKey) => {
        if (!reqKey) return;
        const existed = this.pendingServerRequestsMap.delete(reqKey);
        bridgedReqIds.delete(reqKey);
        if (existed) this.publishServerRequestsCleared?.([reqKey]);
      };

      const clearApprovalHint = () => {
        if (approvalHintTimer) {
          clearTimeout(approvalHintTimer);
          approvalHintTimer = null;
        }
        clearBridgedReq(approvalHintReqId);
        approvalRun = null;
        approvalShown = false;
      };

      const clearAllBridgedReqs = () => {
        clearApprovalHint();
        const ids = [...bridgedReqIds];
        for (const reqKey of ids) this.pendingServerRequestsMap.delete(reqKey);
        bridgedReqIds.clear();
        if (ids.length) this.publishServerRequestsCleared?.(ids);
      };

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        waiter.settled = true;
        deadline?.close();
        clearAllBridgedReqs();
        this.companionTurnWaiters.delete(legTurnId);
        runRecord.steerCompanion = null;
        setCurrentCancelAcpPrompt(null);
        if (runRecord.cancelActiveAcpPrompt === cancelWaiter) runRecord.cancelActiveAcpPrompt = null;
        resolve(outcome);
      };

      const waiter = {
        early: [],
        cwebTurnId: legTurnId,
        threadId,
        companion,
        remoteThreadId,
        remoteTurnId: '',
        settled: false,
        onTurnBound: (boundTurnId, msg, run) => {
          if (settled || !boundTurnId) return;
          liveRun.turn_id = boundTurnId;
          if (run?.approval_target) liveRun.approval_target = String(run.approval_target).trim();
          if (msg?.progress && typeof msg.progress === 'object') liveRun.progress = { ...liveRun.progress, ...msg.progress };
          if (msg?.delivery && typeof msg.delivery === 'object') liveRun.delivery = { ...msg.delivery };
          pushStatus([`已派发至 ${compDisplayName} 伴侣通道，等待接单…`], { force: true });
        },
        onEvent: (type, event) => {
          if (settled) return;
          if (type === 'turn_expired') {
            stop('timed_out', 'expired', timeoutMs, false);
            return;
          }
          if (type === 'turn_stopped') {
            stop('interrupted', '', timeoutMs, false);
            return;
          }
          if (type === 'message_updated' || type === 'delivery_updated') {
            const msg = event.message || {};
            if (msg.progress && typeof msg.progress === 'object') liveRun.progress = { ...liveRun.progress, ...msg.progress };
            const delivery = event.delivery || msg.delivery;
            if (delivery && typeof delivery === 'object') liveRun.delivery = { ...delivery };
            if (msg.picked_up_at) {
              liveRun.cooldown_wake_at = null;
              deadline.observe('pickup', msg.picked_up_at);
              if (liveRun.state === 'dispatched') liveRun.state = 'working';
              if (!liveRun.steps.length && (!liveRun.status_text || /派发/.test(liveRun.status_text))) {
                liveRun.status_text = `${compDisplayName} 已接单，正在处理…`;
              }
              pushStatus([liveRun.status_text]);
            } else if (delivery?.providerLabel || delivery?.status) {
              const deliveryLabel = String(delivery.providerLabel || delivery.status || '').trim();
              if (liveRun.state === 'dispatched') {
                liveRun.status_text = `已派发至 ${compDisplayName}（${deliveryLabel}），等待接单…`;
                pushStatus([liveRun.status_text]);
              }
            }
            return;
          }
          if (type === 'review_status') {
            liveRun.native_approval = event.native_approval || null;
            if (event.native_approval?.state === 'closed' || event.native_approval?.state === 'cleared') {
              clearApprovalHint();
              deadline.hold('card', false);
              liveRun.approval_hint = false;
              liveRun.approval_confirmed = false;
              liveRun.approval_card = false;
              liveRun.approval_manual = '';
              if (event.native_approval.state === 'closed') {
                deadline.observe('status', 'auto-allow:' + (event.native_approval.updated_at || event.native_approval.auto_submitted || ''));
                liveRun.status_text = `${compDisplayName} · 已自动允许本次调用，等待后续进度`;
                pushStatus([liveRun.status_text]);
              } else {
                pushStatus([liveRun.status_text || `${compDisplayName} 正在处理…`]);
              }
            } else {
              pushStatus([liveRun.status_text || `${compDisplayName} 正在核对网页请求…`]);
            }
            return;
          }
          if (type === 'web_ended') {
            // Advisory only. Keep waiting for MCP without resetting deadlines or releasing queued work.
            if (liveRun.approval_hint || liveRun.approval_card || finalReplyEmitted) return;
            liveRun.web_ended = true;
            if (event.target) liveRun.approval_target = event.target;
            pushStatus([liveRun.status_text]);
            return;
          }
          if (type === 'status' || type === 'run_updated' || type === 'native_approval') {
            const run = event.run || {};
            const native = type === 'native_approval';
            // Full status snapshots delete expired markers. An approval-only
            // patch is not proof that the companion has resumed.
            if (!native && run.turn_id === waiter.remoteTurnId) {
              if (run.state && !Object.hasOwn(run, 'cooldown_wake_at')) liveRun.cooldown_wake_at = null;
              if (!Object.hasOwn(run, 'web_ended')) liveRun.web_ended = false;
            }
            mergeLiveRunPatch(run);
            const verified = Boolean(native && run.approval_card && run.approval_hint);
            const headline = native
              ? (verified
                ? (run.approval_manual === 'blocked' ? '平台未执行原请求，无需重复确认'
                  : run.approval_manual === 'owner' ? '原网页请本人确认消息来源'
                  : run.approval_manual === 'unknown' ? '自动允许的提交结果不明，请核对原网页'
                  : run.approval_manual === 'still_open' ? '已提交允许，原网页仍在等待，请核对'
                  : run.approval_manual === 'changed' ? '请求已变化，未能自动允许'
                  : run.approval_manual === 'multiple' ? '检测到多个网页提示，请核对原网页'
                  : run.approval_manual === 'background' ? '后台任务需要查看'
                  : run.approval_manual === 'group' ? '检测到多项审批请求，请核对范围'
                  : run.approval_manual === 'recovery' ? '网页正在恢复审批卡，尚未确认可操作'
                  : run.approval_manual === 'popup' ? '检测到独立弹窗，尚未确认用途'
                  : run.approval_manual === 'native' ? '检测到浏览器弹框，尚未确认用途'
                  : run.approval_manual === 'review' ? '已检测到网页确认请求，请核对原网页'
                  : run.approval_manual ? '已检测到弹框，尚未确认用途' : '已检测到原网页授权卡，等待你处理')
                : (run.review_observed ? '原网页提示已不可见，等待后续进度' : '原网页授权卡已处理，等待后续进度'))
              : companionFrame(event)?.text.trim() || '';
            if (headline) liveRun.status_text = headline;
            const wait = ['waiting_human', 'waiting_input'].includes(run.state || run.status);
            if (!native) deadline.observe('status', statusSignal(run));
            deadline.hold(native ? 'card' : 'platform', native ? verified : wait);
            if (native && !verified) {
              clearApprovalHint();
              liveRun.approval_hint = false;
              liveRun.approval_confirmed = false;
              liveRun.approval_card = false;
              pushStatus([headline]);
              return;
            }
            const steps = liveRun.steps.map((s) => s.text).filter(Boolean);
            pushStatus([...steps.slice(-7), headline]);
            // A heartbeat is not evidence the owner dealt with the browser card.
            if (!native && approvalRun?.approval_card && (run.state || run.status) !== 'error') return;
            if (run.approval_hint) {
              const upgrade = verified && approvalRun?.approval_hint && !approvalRun.approval_card
                && (!approvalRun.approval_target || approvalRun.approval_target === run.approval_target);
              const hint = markApproval({ ...run, ...(upgrade ? { approval_episode: approvalRun.approval_episode } : {}) },
                approvalRun, companion);
              if (approvalRun && approvalRun.approval_episode !== hint.approval_episode) clearApprovalHint();
              approvalRun = hint;
              approvalHintReqId = 'ext-comp-hint-' + legTurnId + '-' + hint.approval_episode;
              if (!approvalShown || (upgrade && this.pendingServerRequestsMap.has(approvalHintReqId))) {
                if (approvalHintTimer) clearTimeout(approvalHintTimer);
                const showReminder = () => {
                  approvalHintTimer = null;
                  if (settled || approvalRun !== hint) return;
                  if (!verified && this.companionsHub?.unattendedReview?.()
                      && this.companionsHub.reviewHistory?.handledHint(companion, hint)) return;
                  approvalShown = true;
                  liveRun.approval_hint = true;
                  liveRun.approval_confirmed = true;
                  if (verified) liveRun.approval_card = true;
                  if (hint.approval_target) liveRun.approval_target = String(hint.approval_target);
                  pushStatus([...liveRun.steps.map((s) => s.text).slice(-7), headline || `${compDisplayName} 等待你核对网页请求`], { force: true });
                  const wireRequest = {
                    id: approvalHintReqId,
                    method: 'item/tool/requestUserInput',
                    params: {
                      threadId,
                      turnId,
                      itemId: `${legTurnId}:companion-hint`,
                      companionApproval: { provider: companion, target: hint.approval_target, ref: approvalTurn(companion, hint), verified,
                        threadId: remoteThreadId, turnId: hint.turn_id },
                      questions: [{
                        id: 'approval_hint',
                        header: compDisplayName + (hint.approval_manual === 'blocked' ? ' · 原请求未执行'
                          : hint.approval_manual ? ' · 等待本人处理' : verified ? ' · 已检测到网页授权卡' : ' · 可能需要网页确认'),
                        question: headline || `${compDisplayName} 可能需要你核对网页请求。`,
                        detail: '请在此会话核对请求。关闭提醒不会授权。',
                        multiSelect: false,
                        isOther: false,
                        options: [{ label: '关闭提醒', description: '继续等待伴侣回复，不授予权限' }],
                      }],
                    },
                  };
                  bridgedReqIds.add(approvalHintReqId);
                  this.pendingServerRequestsMap.set(approvalHintReqId, {
                    id: approvalHintReqId,
                    stateDir: runRecord?.stateDir || this.getStateDir(),
                    threadId,
                    turnId,
                    message: wireRequest,
                    wireRequest,
                    resolve: () => {
                      bridgedReqIds.delete(wireRequest.id);
                      this.publishServerRequestsCleared?.([wireRequest.id]);
                    },
                    reject: () => { bridgedReqIds.delete(wireRequest.id); },
                  });
                  this.publishServerRequest?.(wireRequest);
                };
                if (verified) showReminder();
                else {
                  approvalHintTimer = setTimeout(showReminder, approvalDelay(hint, approvalHintDelayMs));
                  approvalHintTimer.unref?.();
                }
              }
            } else {
              clearApprovalHint();
            }
            if (run.state === 'error' || run.status === 'error') {
              liveRun.state = 'error';
              liveRun.status = 'error';
              pushStatus([headline || `${compDisplayName} 伴侣通道执行失败`], { done: true, finalStatus: 'failed', force: true });
              finish({
                turnStatus: 'failed',
                turnError: { message: headline || `${companion} 伴侣通道执行失败` },
                userPromptSubmitted: true,
                completedSteps: 0,
              });
            }
            return;
          }
          if (type === 'interaction' || type === 'interaction_created') {
            const inter = event.interaction || {};
            const interId = String(inter.id || '').trim();
            const title = String(inter.title || inter.prompt || '需要确认').trim();
            liveRun.status_text = `${compDisplayName} 等待确认：${title}`;
            pushStatus([liveRun.status_text]);
            if (interId) {
              if (inter.blocking !== false) deadline.hold('interaction:' + interId, true);
              const reqKey = `ext-comp-int-${interId}`;
              if (!this.pendingServerRequestsMap.has(reqKey)) {
                const rawActions = Array.isArray(inter.actions || inter.buttons) && (inter.actions || inter.buttons).length
                  ? (inter.actions || inter.buttons)
                  : [{ id: 'approve', label: '同意' }, { id: 'reject', label: '拒绝' }];
                const options = rawActions.map((act) => ({
                  label: String(act?.label || act?.id || '确认'),
                  description: String(act?.description || ''),
                }));
                const bodyText = String(inter.body || inter.detail || inter.description || inter.prompt || '').trim();
                const detailParts = [
                  bodyText,
                  inter.url ? `操作链接：${inter.url}` : '',
                ].filter(Boolean);
                const wireRequest = {
                  id: reqKey,
                  method: 'item/tool/requestUserInput',
                  params: {
                    threadId,
                    turnId,
                    itemId: `${legTurnId}:companion-int:${interId}`,
                    companionInteraction: {
                      provider: companion,
                      interactionId: interId,
                      title,
                      body: bodyText,
                      url: String(inter.url || '').trim(),
                      kind: String(inter.kind || 'approval'),
                      actions: rawActions.map((act) => ({
                        id: String(act?.id || ''),
                        label: String(act?.label || act?.id || '确认'),
                        description: String(act?.description || ''),
                        style: String(act?.style || act?.tone || ''),
                      })),
                    },
                    questions: [{
                      id: interId,
                      header: `${compDisplayName} 审批确认`,
                      question: title,
                      detail: detailParts.join('\n'),
                      multiSelect: false,
                      isOther: true,
                      options,
                    }],
                  },
                };
                const readChoice = payload => {
                  const answer = payload?.answers?.[interId];
                  const picked = Array.isArray(answer?.answers) ? answer.answers : [];
                  if (picked.length > 1) return null;
                  const value = picked[0] || answer?.custom;
                  const label = typeof value === 'string' ? value.trim() : '';
                  if (!label) return null;
                  const actionId = String(answer?.actionId || '').trim();
                  const matches = rawActions.filter(a => (!actionId || String(a?.id || '').trim() === actionId)
                    && String(a?.label || a?.id || '').trim() === label);
                  if (matches.length > 1 || (!matches.length && (actionId || ['approval', 'confirm'].includes(inter.kind)))) return null;
                  return { thread_id: remoteThreadId, turn_id: waiter.remoteTurnId, interaction_id: interId, action_id: String(matches[0]?.id || 'custom'), label,
                    note: String(answer?.custom || (matches.length ? '' : label)).trim() };
                };
                bridgedReqIds.add(reqKey);
                this.pendingServerRequestsMap.set(reqKey, {
                  id: reqKey,
                  stateDir: runRecord?.stateDir || this.getStateDir(),
                  threadId,
                  turnId,
                  message: wireRequest,
                  wireRequest,
                  accepts: response => Boolean(readChoice(response)) && !response.cancelled,
                  resolve: (userResp) => {
                    bridgedReqIds.delete(reqKey);
                    this.publishServerRequestsCleared?.([reqKey]);
                    if (!userResp || userResp.cancelled) return;
                    const body = readChoice(userResp);
                    if (!body) return;
                    const reportFailure = () => {
                      if (!settled) pushStatus(['选择送达未确认，请到伴侣原会话核实，未自动重发']);
                    };
                    void adapter.request(`/v1/${companion}/interact`, { method: 'POST', body })
                      .then(result => { if (result?.ok === false) reportFailure(); }, reportFailure);
                  },
                  reject: () => {
                    bridgedReqIds.delete(reqKey);
                  },
                });
                this.publishServerRequest?.(wireRequest);
              }
            }
            return;
          }
          if (type === 'interaction_resolved') {
            const interId = String(event.interaction?.id || '').trim();
            if (interId) deadline.hold('interaction:' + interId, false);
            deadline.hold('platform', false);
            if (interId) clearBridgedReq(`ext-comp-int-${interId}`);
            return;
          }
          if (type === 'reply_chunk' || type === 'reply' || type === 'assistant_message') {
            const msg = event.message || {};
            if (msg.proactive) return;
            if (!approvalRun?.approval_card) clearApprovalHint();
            deadline.hold('platform', false);
            deadline.observe('body', String(msg.content || ''));
            const isFinal = companionFrame(event)?.kind === 'final';
            if (liveRun.cooldown_wake_at || liveRun.web_ended) {
              liveRun.cooldown_wake_at = null;
              liveRun.web_ended = false;
              if (!isFinal) pushStatus([liveRun.status_text]);
            }
            pushReply(msg, isFinal);
            if (isFinal) {
              finish({
                turnStatus: 'completed',
                turnError: null,
                userPromptSubmitted: true,
                completedSteps: 1,
              });
            }
          }
        },
      };

      const prepareMessage = async (prompt, files, stopped) => {
        const attachments = await stageTaskAttachments({
          adapter, companion, files, cwd, trustedFiles: runRecord.trustedMediaFiles, stopped,
        });
        let text = prompt;
        for (const filename of files) text = text.replaceAll('- ' + filename, '- ' + path.basename(filename));
        if (attachments.length) text += '\n\n参考附件已随本轮发送，请按本轮附件读取。生成结果请随最终回复返回 media 或 links。';
        return { text, attachments };
      };

      runRecord.steerCompanion = async (userItem, entry) => {
        const remoteTurnId = waiter.remoteTurnId;
        const unavailable = () => settled || runRecord.interrupted || runRecord.shuttingDown || this.shuttingDown
          || this.activeTurn(threadId, runRecord.stateDir) !== runRecord || waiter.remoteTurnId !== remoteTurnId
          || this.companionsHub?.[companion] !== adapter || liveRun.approval_card || liveRun.approval_hint
          || liveRun.web_ended || bridgedReqIds.size > 0;
        if (!remoteTurnId || unavailable()) return false;
        const directionId = 'steer_' + createHash('sha256').update(JSON.stringify([
          companion, remoteThreadId, legTurnId, entry.id,
        ])).digest('hex');
        const rawText = extractUserItemText(userItem);
        let message;
        try {
          const { files } = await materializeInputAttachments(userItem.content, rawText, runRecord.stateDir,
            directionId, { cwd, trustedFiles: runRecord.trustedMediaFiles, mounts: loadForbiddenMounts() });
          if (unavailable()) return false;
          message = await prepareMessage(rawText, files, unavailable);
          if (!unavailable() && message.attachments.length < Number(entry.attachmentsCount || 0)) {
            throw new Error('未收到完整附件，请重新上传后再发送。');
          }
        } catch (cause) {
          // No companion action has taken place. Leave this direction editable.
          if (unavailable()) return false;
          throw Object.assign(new Error(cause.message, { cause }), { code: 'STEER_ATTACHMENT_REJECTED', status: 400 });
        }
        if (unavailable()) return false;
        const accepted = this.companionsHub.steerCompanionTurn?.(companion, {
          threadId: remoteThreadId, turnId: remoteTurnId, taskId: legTurnId, directionId, ...message,
        });
        if (!accepted) return false;
        upsertItem({ ...userItem, companion, companionEvent: 'steer', remoteThreadId, remoteTurnId }, true);
        mergeLiveRunPatch(accepted.run);
        pushStatus([liveRun.status_text], { force: true });
        return true;
      };

      const stopRemote = (reason) => {
        try {
          const result = adapter.cancelTurn?.({ threadId: remoteThreadId, turnId: waiter.remoteTurnId, taskId: legTurnId, reason });
          Promise.resolve(result).catch(err => console.error('[companions] stop failed', err.message));
        } catch (err) { console.error('[companions] stop failed', err.message); }
      };
      let stopReason = '';
      const stop = (reason, cause = '', duration = timeoutMs, cancelRemote = true) => {
        // cancelTurn can synchronously echo turn_stopped. Keep the original
        // timeout/interruption and publish exactly one terminal outcome.
        if (settled || stopReason) return;
        stopReason = reason;
        const timedOut = reason === 'timed_out';
        if (cancelRemote) stopRemote(reason);
        const kind = { manual: '等待人工处理', idle: '未收到新进展', limit: '达到最长等待时间', expired: '远端回合过期' }[cause];
        const detail = timedOut ? compDisplayName + ' 等待超时 · ' + kind
          + (cause === 'expired' ? '' : '（' + Math.round(duration / 1000) + ' 秒）') : '伴侣任务已中断';
        const summary = [detail, emittedMsgText ? '已保留最后一版草稿，未自动重试' : '停止接收回传，未自动重试'];
        if (emittedMsgText && !finalReplyEmitted) {
          finalReplyEmitted = true;
          const terminalDraft = lastDraftItem || {
            type: 'agentMessage',
            id: msgItemId,
            text: emittedMsgText,
            companion,
            memoryCitation: null,
            delivery: null,
            questions: null,
          };
          upsertItem({
            ...terminalDraft,
            streaming: false,
            turnStatus: timedOut ? 'failed' : 'interrupted',
            stopReason: reason,
            phase: 'final_answer',
            updatedAt: new Date().toISOString(),
            companionEvent: 'stopped',
          }, true);
        }
        liveRun.state = timedOut ? 'error' : 'done';
        liveRun.status = timedOut ? 'error' : 'interrupted';
        liveRun.status_text = detail;
        pushStatus(summary, { done: true, finalStatus: timedOut ? 'failed' : 'interrupted', force: true });
        finish({
          turnStatus: timedOut ? 'failed' : 'interrupted',
          turnError: timedOut ? { message: summary.join('。') } : null,
          userPromptSubmitted: true,
          completedSteps: 0,
          // A stalled retry would dispatch the very job the owner just stopped.
          legStalled: false,
        });
      };
      const cancelWaiter = () => stop('interrupted');
      this.companionTurnWaiters.set(legTurnId, waiter);
      setCurrentCancelAcpPrompt(cancelWaiter);
      runRecord.cancelActiveAcpPrompt = cancelWaiter;
      pushStatus([liveRun.status_text], { force: true });

      deadline = companionDeadline({
        idleMs: timeoutMs,
        manualMs: Math.max(1000, Number(this.env.CWEB_COMPANION_MANUAL_TIMEOUT_MS) || 30 * 60_000),
        totalMs: Math.max(1000, Number(this.env.CWEB_COMPANION_TOTAL_TIMEOUT_MS) || 2 * 60 * 60_000),
        onTimeout: (cause, ms) => stop('timed_out', cause, ms),
      });

      Promise.resolve()
        .then(async () => {
          const { text, attachments } = await prepareMessage(currentPrompt, currentAttachedFiles, () => settled);
          if (settled) return null;
          return adapter.sendScheduled({
            threadId: remoteThreadId,
            title: runRecord.threadTitle || `伴侣任务 ${String(threadId || '').slice(0, 8)}`,
            text, attachments,
            taskId: legTurnId,
          });
        })
        .then((dispatched) => {
          if (!dispatched) return;
          const wasBound = Boolean(waiter.remoteTurnId);
          waiter.remoteTurnId = String(dispatched?.message?.turn_id || waiter.remoteTurnId || dispatched?.run?.turn_id || '').trim();
          if (settled) {
            if (stopReason && !wasBound) stopRemote(stopReason);
            return;
          }
          setNewSessionId(remoteThreadId);
          if (waiter.remoteTurnId) liveRun.turn_id = waiter.remoteTurnId;
          if (dispatched.run && typeof dispatched.run === 'object') mergeLiveRunPatch(dispatched.run);
          if (dispatched.delivery && typeof dispatched.delivery === 'object') liveRun.delivery = { ...dispatched.delivery };
          if (dispatched.message?.progress && typeof dispatched.message.progress === 'object') {
            liveRun.progress = { ...liveRun.progress, ...dispatched.message.progress };
          }
          for (const early of waiter.early.splice(0)) {
            if (early.eventTurnId === waiter.remoteTurnId) waiter.onEvent(early.type, early.event);
          }
          if (settled) return;
          const deliveryLabel = String(dispatched?.delivery?.providerLabel || dispatched?.delivery?.status || '').trim();
          if (!liveRun.steps.length && (!liveRun.status_text || /正在派发/.test(liveRun.status_text))) {
            liveRun.status_text = `已派发至 ${compDisplayName} 伴侣通道${deliveryLabel ? ` · ${deliveryLabel}` : ''}，等待回复…`;
          }
          pushStatus([liveRun.status_text], { force: true });
          if (typeof adapter.getTurnStatus === 'function') {
            const snap = adapter.getTurnStatus({ threadId: remoteThreadId, turnId: waiter.remoteTurnId, taskId: legTurnId });
            if (['failed', 'blocked', 'no_subscription', 'unconfirmed'].includes(snap?.status)) {
              const problem = snap.failure_reason || snap.delivery?.lastError || ({
                blocked: '投递受阻', no_subscription: '尚未订阅', unconfirmed: '结果未确认', failed: '执行失败',
              })[snap.status];
              liveRun.state = 'error';
              liveRun.status = 'error';
              liveRun.status_text = `${compDisplayName} · ${problem}`;
              pushStatus([liveRun.status_text], { done: true, finalStatus: 'failed', force: true });
              finish({ turnStatus: 'failed', turnError: { message: compDisplayName + ' · ' + problem },
                userPromptSubmitted: true, completedSteps: 0, legStalled: false });
              return;
            }
            const replyMsg = typeof snap?.reply === 'string'
              ? { ...snap, content: snap.reply } : snap?.reply || snap?.finalReply;
            if (replyMsg && replyMsg.final !== false && taskReply(replyMsg).text) {
              pushReply(replyMsg, true);
              finish({
                turnStatus: 'completed',
                turnError: null,
                userPromptSubmitted: true,
                completedSteps: 1,
              });
            }
          }
        })
        .catch((err) => {
          liveRun.state = 'error';
          liveRun.status = 'error';
          liveRun.status_text = err?.message || `派发至 ${compDisplayName} 伴侣通道失败`;
          pushStatus([liveRun.status_text], { done: true, finalStatus: 'failed', force: true });
          finish({
            turnStatus: 'failed',
            turnError: { message: err?.message || `派发至 ${companion} 伴侣通道失败` },
            userPromptSubmitted: false,
            completedSteps: 0,
          });
        });
    });
  }

  interruptTurn(threadId, turnId, stateDir = this.getStateDir()) {
    const active = this.activeTurn(threadId, stateDir);
    if (!active || (turnId && active.turnId !== String(turnId))) return null;
    active.interrupted = true;
    active.userInterrupted = true;
    active.acceptSteer = null;
    this.#clearPendingServerRequestsForTurn(active.turnId);
    if (typeof active.cancelActiveAcpPrompt === 'function') {
      active.cancelActiveAcpPrompt();
      return { interrupted: true, turnId: active.turnId };
    }
    if (!active.sharedMcpLeaseOwnedByAgyPool) active.sharedMcpLease?.close();
    terminateChildProcessTree(active.child);
    return { interrupted: true, turnId: active.turnId };
  }

  async preemptActiveTurnForQueue(threadId, stateDir = this.getStateDir()) {
    const active = this.activeTurn(threadId, stateDir);
    if (!active) return false;
    active.preemptingForQueue = true;
    this.interruptTurn(threadId, active.turnId, stateDir);
    if (active.settlementPromise) {
      await Promise.race([
        active.settlementPromise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    }
    return true;
  }

  queueEngineForModel(model) {
    return parseExternalModel(model)?.engine || '';
  }

  async steerActiveTurnFromQueue(
    threadId,
    itemId = '',
    stateDir = this.getStateDir(),
    { effectiveModel = '', effectiveEffort = '', collectionScope = null, expectedTurn = null } = {},
  ) {
    const id = String(threadId || '').trim();
    if (!id || this.shuttingDown) return { steered: false, queue: [] };
    const prior = await this.getQueueDelivery(id, itemId, stateDir);
    if (prior) return { steered: prior.steered, turnId: prior.turnId, duplicate: true, queue: await this.getQueuedPrompts(id, stateDir) };
    const active = this.activeTurn(id, stateDir);
    if (active && !active.acceptSteer && active.steerReady && !active.isAuthFlowTurn) {
      let timer;
      try { await Promise.race([active.steerReady, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]); }
      finally { clearTimeout(timer); }
    }
    if (!active || active.interrupted || active.shuttingDown || active.isAuthFlowTurn || typeof active.acceptSteer !== 'function') {
      const queue = await this.getQueuedPrompts(id, stateDir);
      return { steered: false, pending: Boolean(active && !active.interrupted && !active.shuttingDown), queue };
    }
    const key = this.runKey(id, stateDir);
    return this.withQueueLock(id, stateDir, async () => {
      const ledger = await this.readLedger(id, stateDir);
      const receipt = (ledger.queueDeliveries || []).find(item => item.id === itemId || item.clientUserMessageId === itemId);
      if (receipt) return { steered: receipt.steered, turnId: receipt.turnId, duplicate: true, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
      const currentActive = this.activeTurn(id, stateDir);
      if (
        this.shuttingDown
        || !currentActive
        || currentActive !== active
        || (expectedTurn && currentActive !== expectedTurn)
        || currentActive.interrupted
        || currentActive.shuttingDown
        || currentActive.isAuthFlowTurn
        || typeof currentActive.acceptSteer !== 'function'
      ) {
        return { steered: false, pending: true, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
      }
      if (!Array.isArray(ledger.queuedPrompts) || !ledger.queuedPrompts.length) {
        return { steered: false, queue: [] };
      }
      const targetId = String(itemId || '').trim();
      const idx = targetId
        ? ledger.queuedPrompts.findIndex((q) => q.id === targetId || q.clientUserMessageId === targetId)
        : 0;
      if (idx < 0) {
        return { steered: false, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
      }
      const candidate = ledger.queuedPrompts[idx];
      // Account commands must reach the local dispatcher after the active turn.
      // Steering would turn them into ordinary follow-up model input.
      if (currentActive.engine === 'agy' && (/^\/(?:usage|logout|login)$/i.test(String(candidate.text || '').trim())
          || looksLikeAgyOAuthCodeOrCallback(candidate.text, Boolean(this.pendingAgyLogin)))) {
        return { steered: false, pending: true, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
      }
      if (candidate.deliveryAttempt) throw Object.assign(new Error('上次投递结果待确认；请核对历史后再处理该排队消息。'), { status: 503, code: 'QUEUE_DELIVERY_UNCONFIRMED' });
      const clean = { ...candidate };
      delete clean.dispatchingAt;
      delete clean.deliveryAttempt;
      // Persist the ambiguity boundary before any child-visible side effect.
      // A crash after acceptance but before the receipt write leaves this marker
      // paused on recovery, rather than blindly delivering the direction twice.
      candidate.dispatchingAt = Date.now();
      candidate.deliveryAttempt = { method: 'turn/steer', turnId: currentActive.turnId, startedAt: candidate.dispatchingAt };
      await this.writeLedger(id, ledger, stateDir);
      const candEffort = this.resolveCustomReasoningEffort(effectiveModel || clean.model || ledger.lastModel, effectiveEffort || clean.effort || '');
      let accepted = false;
      try {
        if (this.activeTurn(id, stateDir) === currentActive && !currentActive.interrupted && !currentActive.shuttingDown && typeof currentActive.acceptSteer === 'function') {
          accepted = Boolean(await currentActive.acceptSteer({ entry: clean, effectiveModel: effectiveModel || clean.model, effectiveEffort: candEffort }));
        }
      } catch (cause) {
        if (cause?.code === 'STEER_ATTACHMENT_REJECTED') {
          delete candidate.dispatchingAt;
          delete candidate.deliveryAttempt;
          await this.writeLedger(id, ledger, stateDir);
          throw cause;
        }
        throw Object.assign(new Error('调整方向的接收结果待确认，原消息已保留。'), { status: 503, code: 'QUEUE_DELIVERY_UNCONFIRMED', cause });
      }
      if (!accepted) {
        delete candidate.dispatchingAt;
        delete candidate.deliveryAttempt;
        await this.writeLedger(id, ledger, stateDir);
        return { steered: false, pending: true, queue: this.publicQueueSnapshot(ledger.queuedPrompts) };
      }
      this.noteQueueDelivery(id, clean, stateDir, { steered: true, turnId: currentActive.turnId }, ledger);
      ledger.queuedPrompts.splice(idx, 1);
      if (this.activeQueueClaims.get(key)?.itemId === clean.id) {
        this.activeQueueClaims.delete(key);
      }
      const candModel = parseExternalModel(effectiveModel || clean.model);
      if (candModel && candModel.engine === currentActive.engine) {
        ledger.lastModel = candModel.fullModel;
      }
      if (candEffort) {
        ledger.lastEffort = candEffort;
      }
      const queueSnapshot = this.publicQueueSnapshot(ledger.queuedPrompts);
      let persistencePending = false;
      try { await this.writeLedger(id, ledger, stateDir); }
      catch (error) {
        persistencePending = true;
        console.error(`[external-queue] accepted steer receipt pending thread=${id} code=${error.code || 'WRITE_FAILED'}`);
      }
      try { this.onQueueCommitted?.({ threadId: id, stateDir, collectionScope,
        dispatchedId: clean.id, clientUserMessageId: clean.clientUserMessageId,
        queue: queueSnapshot, steered: true, turnId: currentActive.turnId }); }
      catch (error) { console.error(`[external-queue] accepted steer event failed code=${error.code || 'EVENT_FAILED'}`); }
      return { steered: true, turnId: currentActive.turnId, entry: clean, queue: queueSnapshot, ...(persistencePending ? { persistencePending: true } : {}) };
    });
  }

  async augmentThreadReadResult(threadId, result, includeTurns = true, stateDir = this.getStateDir(), collectionScope = null) {
    if (!result || typeof result !== 'object') return result;
    const thread = result.thread && typeof result.thread === 'object' ? { ...result.thread } : { ...result };
    // The gateway pages legacy native histories via the official read fallback.
    // Keep the native format visible; do not label it an upstream paginated log.
    if (thread.historyMode === 'legacy') thread.cwebHistoryPaging = true;
    const officialUpdated = timestampMs(thread.updatedAt) / 1000;
    if (typeof thread.preview === 'string' && thread.preview.includes(CWEB_HANDOFF_START)) {
      thread.preview = stripHandoffBlocks(thread.preview);
    }
    const settingsLedger = await this.readLedger(threadId, stateDir, { readonly: true });
    if (settingsLedger.externalCollaborationMode?.mode === 'plan') thread.collaborationMode = settingsLedger.externalCollaborationMode;
    else if (isExternalModel(settingsLedger.lastModel)) thread.collaborationMode = null;
    const active = this.activeTurn(threadId, stateDir);
    if (active?.snapshot?.status === 'inProgress') thread.status = { type: 'active' };
    if (settingsLedger.lastModel && isExternalModel(settingsLedger.lastModel)) {
      thread.model = settingsLedger.lastModel;
      if (settingsLedger.lastEffort) thread.reasoningEffort = settingsLedger.lastEffort;
    } else if (settingsLedger.externalTurns.length) {
      const lastExt = settingsLedger.externalTurns.at(-1);
      const extUpdated = externalTurnUpdatedAt(lastExt);
      if (lastExt?.model && extUpdated >= officialUpdated) {
        thread.model = lastExt.model;
        if (lastExt.effort) thread.reasoningEffort = lastExt.effort;
      }
    }
    if (settingsLedger.agySessionId || settingsLedger.lastTokenUsage) {
      const lastAgyTurn = [...settingsLedger.externalTurns].reverse().find((t) => (t.engine || (String(t.model || '').startsWith('agy/') ? 'agy' : '')) === 'agy');
      const agyModel = (typeof thread.model === 'string' && thread.model.startsWith('agy/'))
        ? thread.model
        : (settingsLedger.lastModel?.startsWith('agy/') ? settingsLedger.lastModel : (lastAgyTurn?.model || ''));
      const agyEffort = ((typeof thread.model === 'string' && thread.model.startsWith('agy/')) ? thread.reasoningEffort : '')
        || settingsLedger.lastEffort
        || lastAgyTurn?.effort
        || 'high';
      if (agyModel) {
        // Opening a conversation must not wait for a remote model-catalog call.
        // Use the last official measurement until background discovery finishes.
        void this.ensureOfficialAgyModelCatalog().catch(() => {});
        const warm = this.agyAcpPool.entries.get(this.runKey(threadId, stateDir))?.lastUsage;
        if (warm && warm.sessionId === settingsLedger.agySessionId && !this.activeTurn(threadId, stateDir)) {
          settingsLedger.lastTokenUsage = agyUsageSnapshot(warm, lastAgyTurn?.model || agyModel, warm.sessionId);
        }
        const recordedAgyModel = String(settingsLedger.lastTokenUsage?.model || '').startsWith('agy/')
          ? settingsLedger.lastTokenUsage.reportedModel || settingsLedger.lastTokenUsage.model : '';
        const measuredAgyModel = recordedAgyModel || lastAgyTurn?.model || agyModel;
        const recordedWindow = (settingsLedger.lastTokenUsage?.reportedModel || settingsLedger.lastTokenUsage?.model) === measuredAgyModel
          ? finiteNonNegInt(settingsLedger.lastTokenUsage.modelContextWindow) : null;
        const officialWin = recordedWindow || this.resolveOfficialAgyContextWindow(measuredAgyModel, agyEffort);
        if (officialWin && officialWin > 0) {
          const recordedAgyUsage = String(settingsLedger.lastTokenUsage?.model || '').startsWith('agy/');
          const native = settingsLedger.lastTokenUsage?.source === 'agy-acp-usage'
            && settingsLedger.lastTokenUsage.sessionId === settingsLedger.agySessionId;
          const transcriptSnap = !native && settingsLedger.agySessionId
            ? await this.readAgyTranscriptUsage(settingsLedger.agySessionId, { collectionScope })
            : null;
          let agyUsage = null;
          if (transcriptSnap?.activeWindowStep) {
            const stepUsage = transcriptSnap.activeWindowStep.usage;
            const isPureAgy = !settingsLedger.dshSessionId && !this.#hasAnyCompanionSession(settingsLedger) && !settingsLedger.compactedSummary;
            agyUsage = {
              last: {
                ...stepUsage,
                inputTokens: stepUsage.inputTokens,
                outputTokens: stepUsage.outputTokens,
                totalTokens: stepUsage.totalTokens,
              },
              total: {
                inputTokens: stepUsage.inputTokens,
                outputTokens: stepUsage.outputTokens,
                totalTokens: isPureAgy
                  ? transcriptSnap.cumulativeTokens
                  : Math.max(transcriptSnap.cumulativeTokens, Number(settingsLedger.cumulativeTotalTokens || 0)),
              },
              modelContextWindow: officialWin,
              estimated: false,
              engine: 'agy',
              reportedModel: measuredAgyModel,
              model: measuredAgyModel,
            };
          } else if (!transcriptSnap?.hasSteps && recordedAgyUsage && !settingsLedger.lastTokenUsage.estimated) {
            agyUsage = {
              ...settingsLedger.lastTokenUsage,
              reportedModel: settingsLedger.lastTokenUsage.reportedModel || settingsLedger.lastTokenUsage.model,
              modelContextWindow: officialWin,
              estimated: false,
              engine: 'agy',
              model: measuredAgyModel,
            };
          }
          if (agyUsage) {
            thread.agyTokenUsage = agyUsage;
            if (typeof thread.model === 'string' && thread.model.startsWith('agy/')) {
              thread.tokenUsage = agyUsage;
            }
          }
        }
      }
      const lastDshTurn = [...settingsLedger.externalTurns].reverse().find((t) => String(t?.model || '').startsWith('dsh/'));
      const dshModel = (typeof thread.model === 'string' && thread.model.startsWith('dsh/'))
        ? thread.model
        : (String(settingsLedger.lastModel || '').startsWith('dsh/') ? settingsLedger.lastModel : (lastDshTurn?.model || ''));
      if (dshModel && settingsLedger.lastTokenUsage && !settingsLedger.lastTokenUsage.estimated && String(settingsLedger.lastTokenUsage.model || '').startsWith('dsh/')) {
        const measuredDshModel = settingsLedger.lastTokenUsage.reportedModel || settingsLedger.lastTokenUsage.model;
        const dshWin = finiteNonNegInt(settingsLedger.lastTokenUsage.modelContextWindow) || this.resolveDshContextWindow(measuredDshModel);
        if (dshWin > 0 || settingsLedger.lastTokenUsage.nativeUsage) {
          const dshUsage = {
            ...settingsLedger.lastTokenUsage,
            reportedModel: settingsLedger.lastTokenUsage.reportedModel || settingsLedger.lastTokenUsage.model,
            modelContextWindow: dshWin,
            estimated: false,
            engine: 'dsh',
            model: measuredDshModel,
          };
          thread.dshTokenUsage = dshUsage;
          if (typeof thread.model === 'string' && thread.model.startsWith('dsh/')) {
            thread.tokenUsage = dshUsage;
          }
        }
      }
      const lastCustomTurn = [...settingsLedger.externalTurns].reverse().find((t) => isCustomModel(t?.model));
      const customModel = (typeof thread.model === 'string' && isCustomModel(thread.model))
        ? thread.model
        : (isCustomModel(settingsLedger.lastModel) ? settingsLedger.lastModel : (lastCustomTurn?.model || ''));
      if (customModel && settingsLedger.lastTokenUsage && !settingsLedger.lastTokenUsage.estimated && isCustomModel(settingsLedger.lastTokenUsage.model)) {
        const measuredCustomModel = settingsLedger.lastTokenUsage.reportedModel || settingsLedger.lastTokenUsage.model;
        const customWin = this.customProviders.liveColabWindow(settingsLedger.lastTokenUsage.model) || finiteNonNegInt(settingsLedger.lastTokenUsage.modelContextWindow) || this.resolveCustomContextWindow(measuredCustomModel);
        if (customWin > 0 || settingsLedger.lastTokenUsage.nativeUsage) {
          const customUsage = {
            ...settingsLedger.lastTokenUsage,
            reportedModel: settingsLedger.lastTokenUsage.reportedModel || settingsLedger.lastTokenUsage.model,
            modelContextWindow: customWin,
            estimated: false,
            engine: 'custom',
            model: measuredCustomModel,
          };
          thread.customTokenUsage = customUsage;
          if (typeof thread.model === 'string' && isCustomModel(thread.model)) {
            thread.tokenUsage = customUsage;
          }
        }
      }
    }
    thread.externalQueue = this.publicQueueSnapshot(settingsLedger.queuedPrompts);
    if (settingsLedger.externalTurns.length || settingsLedger.queuedPrompts.length || settingsLedger.lastModel) {
      if (!thread.name && settingsLedger.threadName) thread.name = settingsLedger.threadName;
      if (!thread.cwd && settingsLedger.cwd) thread.cwd = settingsLedger.cwd;
      if (!thread.createdAt && settingsLedger.createdAt) thread.createdAt = settingsLedger.createdAt;
      if (String(thread.historyMode || '').toLowerCase() === 'legacy' && (settingsLedger.externalTurns.length > 0 || isExternalModel(thread.model) || isExternalModel(settingsLedger.lastModel))) {
        thread.historyMode = 'paginated';
      }
      if (
        (thread.name && thread.name !== settingsLedger.threadName)
        || (thread.cwd && thread.cwd !== settingsLedger.cwd)
        || (thread.createdAt && !settingsLedger.createdAt)
      ) {
        void this.recordThreadMetadata(threadId, {
          threadName: thread.name || null,
          cwd: thread.cwd || null,
          createdAt: Number(thread.createdAt || 0) || null,
          ...(thread.archived !== undefined ? { archived: Boolean(thread.archived) } : {}),
        }, stateDir).catch(() => {});
      }
    }
    if (settingsLedger.externalTurns.length) {
      if (!String(thread.preview || '').trim()) {
        for (const extTurn of settingsLedger.externalTurns) {
          const summary = extractTurnConversationSummary(extTurn);
          if (summary.userText.trim()) {
            thread.preview = summary.userText.trim().slice(0, 200);
            break;
          }
        }
      }
      const lastExt = settingsLedger.externalTurns.at(-1);
      const extUpdated = externalTurnUpdatedAt(lastExt);
      if (extUpdated > officialUpdated) {
        thread.updatedAt = extUpdated;
      }
    }
    if (!includeTurns) {
      return result.thread ? { ...result, thread } : thread;
    }
    const coldTurns = this.getColdArchive(stateDir).getAllTurns(threadId);
    const hotTurns = settingsLedger.externalTurns || [];
    const hotTurnIds = new Set(hotTurns.map((t) => String(t?.turnId || t?.id || '')));
    const combinedExternal = coldTurns.length
      ? [...coldTurns.filter((t) => !hotTurnIds.has(String(t?.turnId || t?.id || ''))), ...hotTurns]
      : hotTurns;
    const mergedTurns = mergeChronologicalTurns(thread.turns || [], combinedExternal, 'full');
    thread.turns = mergedTurns;
    return result.thread ? { ...result, thread } : thread;
  }

  async enrichThreadListResult(result, params = {}, stateDir = this.getStateDir(), { codex = null, discoverMissing = true } = {}) {
    const key = ['data', 'threads', 'items'].find((k) => Array.isArray(result?.[k]));
    if (!key) return result;
    let updatedAnyTimestamp = false;
    const seenIds = new Set();
    const enriched = await Promise.all(result[key].map(async (item) => {
      if (!item || typeof item !== 'object') return item;
      let row = typeof item.preview === 'string' && item.preview.includes(CWEB_HANDOFF_START)
        ? { ...item, preview: stripHandoffBlocks(item.preview) }
        : { ...item };
      const id = String(row.id || '');
      if (!id) return row;
      seenIds.add(id);
      if (this.activeTurn(id, stateDir)) {
        row.status = { type: 'active' };
        row.activeTurnId = this.activeTurn(id, stateDir).turnId;
        row.activeTurnStartedAt = this.activeTurn(id, stateDir).snapshot?.startedAt ?? null;
      }
      let ledgerFile = '';
      try { ledgerFile = this.ledgerPath(id, stateDir); } catch { ledgerFile = ''; }
      if (ledgerFile && fs.existsSync(ledgerFile)) {
        const officialRowUpdated = timestampMs(row.updatedAt) / 1000;
        const ledger = await this.readLedger(id, stateDir, { readonly: true });
        if (
          (row.name && row.name !== ledger.threadName)
          || (row.cwd && row.cwd !== ledger.cwd)
          || (row.createdAt && !ledger.createdAt)
        ) {
          void this.recordThreadMetadata(id, {
            threadName: row.name || null,
            cwd: row.cwd || null,
            createdAt: Number(row.createdAt || 0) || null,
            ...(row.archived !== undefined ? { archived: Boolean(row.archived) } : {}),
          }, stateDir).catch(() => {});
        }
        const queuedCount = Array.isArray(ledger.queuedPrompts) ? ledger.queuedPrompts.length : 0;
        if (queuedCount > 0) row.queuedCount = queuedCount;
        if (ledger.lastModel && isExternalModel(ledger.lastModel)) {
          row.model = ledger.lastModel;
          if (ledger.lastEffort) row.reasoningEffort = ledger.lastEffort;
        }
        if (ledger.externalTurns.length) {
          if (!String(row.preview || '').trim()) {
            for (const extTurn of ledger.externalTurns) {
              const summary = extractTurnConversationSummary(extTurn);
              if (summary.userText.trim()) {
                row.preview = summary.userText.trim().slice(0, 200);
                break;
              }
            }
          }
          const lastExt = ledger.externalTurns.at(-1);
          const extUpdated = externalTurnUpdatedAt(lastExt);
          if (!ledger.lastModel && lastExt?.model && extUpdated >= officialRowUpdated) {
            row.model = lastExt.model;
            if (lastExt.effort) row.reasoningEffort = lastExt.effort;
          }
          if (extUpdated > officialRowUpdated) {
            row.updatedAt = extUpdated;
            updatedAnyTimestamp = true;
          }
        }
      }
      return row;
    }));

    // Discover external-only threads (0 native OpenAI turns, so omitted by official thread/list)
    const ledgerEntries = discoverMissing
      ? await readdir(this.ledgerDir(stateDir), { withFileTypes: true }).catch(() => [])
      : [];
    const wantArchived = Boolean(params?.archived);
    const filterCwd = params?.cwd ? path.resolve(String(params.cwd)) : '';
    const searchTerm = typeof params?.searchTerm === 'string' ? params.searchTerm.trim().toLowerCase() : '';
    for (const entry of ledgerEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.tmp')) continue;
      const id = entry.name.slice(0, -5);
      if (!id || seenIds.has(id) || !SAFE_THREAD_ID_RE.test(id)) continue;
      let ledger = null;
      try {
        ledger = await this.readLedger(id, stateDir, { readonly: true });
      } catch {
        continue;
      }
      if (!ledger || ledger.deleted) continue;
      const active = this.activeTurn(id, stateDir);
      const queuedCount = Array.isArray(ledger.queuedPrompts) ? ledger.queuedPrompts.length : 0;
      if (!ledger.externalTurns.length && !queuedCount && !active) continue;

      if (codex && typeof codex.request === 'function' && (!ledger.cwd || !ledger.createdAt)) {
        try {
          const readRes = await codex.request('thread/read', { threadId: id, includeTurns: false });
          const official = readRes?.thread && typeof readRes.thread === 'object' ? readRes.thread : readRes;
          if (official && typeof official === 'object') {
            if (official.name && !ledger.threadName) ledger.threadName = String(official.name).trim();
            if (official.cwd && !ledger.cwd) ledger.cwd = String(official.cwd).trim();
            if (Number(official.createdAt) > 0 && !ledger.createdAt) ledger.createdAt = Math.round(Number(official.createdAt));
            if (official.archived !== undefined) ledger.archived = Boolean(official.archived);
            await this.recordThreadMetadata(id, {
              threadName: ledger.threadName,
              cwd: ledger.cwd,
              createdAt: ledger.createdAt,
              archived: ledger.archived,
            }, stateDir).catch(() => {});
          }
        } catch (readErr) {
          if (/no rollout found|not found|does not exist/i.test(readErr?.message || '')) {
            if (!ledger.externalTurns.length && !queuedCount) {
              void this.recordThreadMetadata(id, { deleted: true }, stateDir).catch(() => {});
              continue;
            }
          }
        }
      }

      if (Boolean(ledger.archived) !== wantArchived) continue;
      if (filterCwd && ledger.cwd && path.resolve(String(ledger.cwd)) !== filterCwd) continue;

      let preview = '';
      for (const extTurn of ledger.externalTurns) {
        const summary = extractTurnConversationSummary(extTurn);
        if (summary.userText.trim()) {
          preview = summary.userText.trim().slice(0, 200);
          break;
        }
      }
      if (!preview && queuedCount > 0) {
        preview = String(ledger.queuedPrompts[0]?.text || '').trim().slice(0, 200);
      }
      const firstExt = ledger.externalTurns[0] || null;
      const lastExt = ledger.externalTurns.at(-1) || null;
      const createdAt = Number(ledger.createdAt || firstExt?.startedAt || firstExt?.completedAt || Math.floor(Date.now() / 1000));
      const updatedAt = externalTurnUpdatedAt(lastExt) || createdAt;
      const name = ledger.threadName || null;
      if (searchTerm) {
        const hay = `${name || ''}\n${preview}\n${id}`.toLowerCase();
        if (!hay.includes(searchTerm)) continue;
      }
      const model = (ledger.lastModel && isExternalModel(ledger.lastModel))
        ? ledger.lastModel
        : (lastExt?.model || null);
      const reasoningEffort = (ledger.lastModel && isExternalModel(ledger.lastModel))
        ? (ledger.lastEffort || lastExt?.effort || null)
        : (lastExt?.effort || null);
      enriched.push({
        id,
        name,
        preview,
        modelProvider: 'openai',
        createdAt,
        updatedAt,
        status: active ? { type: 'active' } : { type: 'idle' },
        ...(active ? { activeTurnId: active.turnId, activeTurnStartedAt: active.snapshot?.startedAt ?? null } : {}),
        path: null,
        cwd: ledger.cwd || process.cwd(),
        cliVersion: 'external',
        source: 'appServer',
        agentNickname: null,
        agentRole: null,
        gitInfo: null,
        turns: [],
        ...(queuedCount > 0 ? { queuedCount } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
      seenIds.add(id);
      updatedAnyTimestamp = true;
    }

    if (updatedAnyTimestamp && (!params?.sortKey || ['updated_at', 'created_at'].includes(params.sortKey))) {
      enriched.sort((a, b) => compareThreadRecency(a, b, params));
    }
    return { ...result, [key]: enriched };
  }

  async listMergedTurns({ threadId, params = {}, codex, stateDir = this.getStateDir(), archived = [] }) {
    const ledger = await this.readLedger(threadId, stateDir, { readonly: true });
    const coldMeta = this.getColdArchive(stateDir).listMetadata(threadId);
    const itemsView = params.itemsView || 'summary';
    const sortDirection = String(params.sortDirection || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const limit = Math.max(1, Number(params.limit) || 10);
    const cursor = params.cursor ? String(params.cursor) : null;

    if (!ledger.externalTurns.length && !coldMeta.length && !archived.length && (!cursor || !cursor.startsWith('cweb-turn:'))) {
      const officialPage = await nativeHistoryPage(codex, 'thread/turns/list', params);
      const rows = Array.isArray(officialPage?.data) ? officialPage.data : [];
      return {
        ...officialPage,
        data: rows.map((turn) => summarizeTurnView(turn, itemsView)),
      };
    }

    const hotEntries = ledger.externalTurns.map(turn => ({ source: turn, id: String(turn.turnId || turn.id || ''), startedAt: turn.startedAt, completedAt: turn.completedAt }));
    const hotIds = new Set(hotEntries.map((entry) => entry.id).filter(Boolean));
    const external = [...archived, ...coldMeta.filter((entry) => !hotIds.has(entry.id)), ...hotEntries]
      .sort((a, b) => {
        const left = turnSortTimestampSec(a, 0), right = turnSortTimestampSec(b, 0);
        return left > 0 && right > 0 ? left - right : 0;
      });
    return mergeTurnPage({ threadId, params: { ...params, itemsView }, external,
      mapExternal: turn => mergeChronologicalTurns([], [turn.source], itemsView)[0],
      readPage: async pageParams => {
        const page = await nativeHistoryPage(codex, 'thread/turns/list', pageParams, { allowMissingRollout: true });
        return { ...page, data: page.data.map(turn => summarizeTurnView(turn, itemsView)) };
      },
    });
  }

  async listMergedItems({ threadId, params = {}, codex, stateDir = this.getStateDir(), archivedTurn = null,
    readLegacyItems = null, deferLegacy = false }) {
    const turnId = params.turnId ? String(params.turnId) : '';
    const ledger = await this.readLedger(threadId, stateDir, { readonly: true });
    let targetTurn = archivedTurn || (turnId
      ? (ledger.externalTurns.find((entry) => String(entry.turnId || entry.id) === turnId)
        || this.getColdArchive(stateDir).getTurn(threadId, turnId))
      : null);
    const isExternalTurn = Boolean(targetTurn);

    if (!targetTurn) {
      if (!codex || typeof codex.request !== 'function') {
        return { data: [], nextCursor: null, backwardsCursor: null };
      }
      try {
        const page = await codex.request('thread/items/list', params);
        const rows = Array.isArray(page?.data) ? page.data : [];
        return {
          ...page,
          data: rows.map((entry) => {
            if (entry && typeof entry === 'object' && entry.item) {
              return { ...entry, item: stripHandoffFromItem(entry.item) };
            }
            return stripHandoffFromItem(entry);
          }),
        };
      } catch (error) {
        if (!turnId || !isLegacyOrUnsupportedHistoryError(error)) throw error;
        // Automatic refreshes already have the conversation summary. Never
        // escalate a background read into a full native history request.
        if (deferLegacy) return { data: [], nextCursor: null, cwebHistoryDeferred: true };
        if (readLegacyItems) {
          const page = await readLegacyItems();
          return { ...page, data: page.data.map(row => ({ ...row, item: stripHandoffFromItem(row.item) })) };
        }
        const readRes = await codex.request('thread/read', { threadId, includeTurns: true });
        const thread = readRes?.thread || readRes;
        const rawTurns = Array.isArray(thread?.turns) ? thread.turns : [];
        targetTurn = rawTurns.find((entry) => String(entry?.turnId || entry?.id) === turnId) || null;
        if (!targetTurn) return { data: [], nextCursor: null, backwardsCursor: null };
      }
    }

    const sortDirection = String(params.sortDirection || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
    const limit = Math.max(1, Number(params.limit) || 32);
    const dedupedItems = dedupeExternalTurnItems(Array.isArray(targetTurn.items) ? targetTurn.items : []);
    const rawItems = dedupedItems.map((item) => ({
      turnId: String(targetTurn.turnId || targetTurn.id),
      item: stripHandoffFromItem(isExternalTurn ? terminalExternalCollabItem(item, targetTurn.status || 'completed') : item),
      startedAtMs: targetTurn.startedAt ? targetTurn.startedAt * 1000 : null,
      completedAtMs: targetTurn.completedAt ? targetTurn.completedAt * 1000 : null,
    }));

    const ordered = sortDirection === 'desc' ? [...rawItems].reverse() : rawItems;
    let startIndex = 0;
    const cursor = params.cursor;
    if (cursor) {
      const cursorStr = typeof cursor === 'string' ? cursor : (cursor?.value || cursor?.itemId || '');
      if (String(cursorStr).startsWith('cweb-item:')) {
        const afterId = String(cursorStr).slice('cweb-item:'.length);
        const idx = ordered.findIndex((entry) => String(entry.item?.id) === afterId);
        startIndex = idx >= 0 ? idx + 1 : ordered.length;
      } else if (cursorStr) {
        const idx = ordered.findIndex((entry) => String(entry.item?.id) === String(cursorStr));
        startIndex = idx >= 0 ? idx + 1 : 0;
      }
    }

    const slice = ordered.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + slice.length < ordered.length;
    const nextCursor = hasMore && slice.length ? `cweb-item:${slice.at(-1).item.id}` : null;
    const backwardsCursor = slice.length ? `cweb-item:${slice[0].item.id}` : null;

    return {
      data: slice,
      nextCursor,
      backwardsCursor,
    };
  }

  async searchMergedOccurrences({ threadId, params = {}, codex, stateDir = this.getStateDir(), archivedTurns = [] }) {
    const query = String(params.searchTerm || '').trim();
    const lowerQuery = query.toLowerCase();
    const limit = Math.max(1, Number(params.limit) || 25);
    const cursor = params.cursor ? String(params.cursor) : null;

    const scope = `${threadId}:${query}`;
    const position = decodeCursor('occ', cursor, scope) || { scope, native: null, done: false, offset: 0 };
    if (!Number.isInteger(position.offset) || position.offset < 0) throw Object.assign(new Error('Invalid search cursor'), { status: 400 });
    let officialOccurrences = [];
    if (!position.done) {
      const officialRes = await nativeHistoryPage(codex, 'thread/searchOccurrences', { ...params, cursor: position.native || undefined }, { allowMissingRollout: true });
      officialOccurrences = (officialRes.data || []).map(occ => ({ ...occ, snippet: stripHandoffSnippet(occ.snippet) })).filter(occ => String(occ.snippet || '').toLowerCase().includes(lowerQuery));
      if (officialRes.nextCursor) {
        if (JSON.stringify(position.native) === JSON.stringify(officialRes.nextCursor)) throw Object.assign(new Error('Search cursor did not advance'), { code: 'CWEB_HISTORY_CURSOR', status: 400 });
        position.native = officialRes.nextCursor;
        return { ...officialRes, data: officialOccurrences, nextCursor: encodeCursor('occ', position) };
      }
      position.done = true;
    }

    const ledger = await this.readLedger(threadId, stateDir, { readonly: true });
    const hotTurns = ledger.externalTurns || [];
    const hotIds = new Set(hotTurns.map((t) => String(t?.turnId || t?.id || '')));
    const coldMatches = this.getColdArchive(stateDir).searchTurns(threadId, query).filter((t) => !hotIds.has(String(t?.turnId || t?.id || '')));
    const externalOccurrences = collectTurnsSearchOccurrences([...archivedTurns, ...coldMatches, ...hotTurns], query, { turnCursorPrefix: 'cweb-turn:' });

    const slice = externalOccurrences.slice(position.offset, position.offset + Math.max(0, limit - officialOccurrences.length));
    position.offset += slice.length;
    return { data: [...officialOccurrences, ...slice], nextCursor: position.offset < externalOccurrences.length ? encodeCursor('occ', position) : null };
  }
}
