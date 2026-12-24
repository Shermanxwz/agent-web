import { agyCompactionEnv, parseAgyAcpUsage, supportsAgyTurnFork } from './agy-native.mjs';
import { AGY_TEXT_ONLY_SETTINGS } from './agy-text-only.mjs';
import fs from 'node:fs';
import { mkdir, readFile, stat as statFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SHARED_MCP_NAME } from './shared-mcp.mjs';
import { sharedMcpScript } from './shared-mcp-config.mjs';

const DEFAULT_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_SESSIONS = 6;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 60_000;
const MIN_CRON_STALL_MS = 120_000;
const MAX_CRON_STALL_MS = 3_660_000;
const DEFAULT_ASYNC_WAIT_MS = 1_800_000;
const DEFAULT_MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024;

export const ownedProcessGroups = new WeakSet();

export function signalOwnedProcessGroup(child, signal) {
  if (!ownedProcessGroups.has(child) || !Number.isInteger(child.pid)) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function readProcStartTime(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 1) return null;
  try {
    const stat = fs.readFileSync(`/proc/${num}/stat`, 'utf8');
    const rparen = stat.lastIndexOf(')');
    if (rparen < 0) return null;
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    return fields[19] || null;
  } catch {
    return null;
  }
}

export function collectDescendantProcs(rootPid) {
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 1) return [];
  const visited = new Set([pid]);
  const queue = [pid];
  const descendants = [];
  while (queue.length > 0) {
    const current = queue.shift();
    let tids = [String(current)];
    try {
      tids = fs.readdirSync(`/proc/${current}/task`);
    } catch {}
    for (const tid of tids) {
      let raw = '';
      try {
        raw = fs.readFileSync(`/proc/${current}/task/${tid}/children`, 'utf8');
      } catch {
        continue;
      }
      for (const token of raw.trim().split(/\s+/)) {
        const childPid = Number(token);
        if (Number.isInteger(childPid) && childPid > 1 && !visited.has(childPid)) {
          visited.add(childPid);
          descendants.push({
            pid: childPid,
            startTime: readProcStartTime(childPid),
          });
          queue.push(childPid);
        }
      }
    }
  }
  return descendants;
}

export function terminateChildProcessTree(child, { graceMs = 1200 } = {}) {
  if (!child) return null;
  const initialDescendants = collectDescendantProcs(child.pid);
  signalOwnedProcessGroup(child, 'SIGTERM');
  try {
    child.kill('SIGTERM');
  } catch {}
  for (const desc of [...initialDescendants].reverse()) {
    if (desc.startTime && readProcStartTime(desc.pid) === desc.startTime) {
      try {
        process.kill(desc.pid, 'SIGTERM');
      } catch {}
    }
  }
  const timer = setTimeout(() => {
    signalOwnedProcessGroup(child, 'SIGKILL');
    const latestDescendants = collectDescendantProcs(child.pid);
    const byPid = new Map();
    for (const d of initialDescendants) byPid.set(d.pid, d);
    for (const d of latestDescendants) {
      if (!byPid.has(d.pid)) byPid.set(d.pid, d);
    }
    if (child.exitCode === null && child.signalCode !== 'SIGKILL') {
      try { child.kill('SIGKILL'); } catch {}
    }
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
    for (const desc of [...byPid.values()].reverse()) {
      if (desc.startTime && readProcStartTime(desc.pid) === desc.startTime) {
        try {
          process.kill(desc.pid, 'SIGKILL');
        } catch {}
      }
    }
  }, graceMs);
  timer.unref?.();
  return timer;
}

function readProcCpuTicks(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 1) return 0;
  try {
    const stat = fs.readFileSync(`/proc/${num}/stat`, 'utf8');
    const rparen = stat.lastIndexOf(')');
    if (rparen < 0) return 0;
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    const utime = Number(fields[11] || 0);
    const stime = Number(fields[12] || 0);
    return (Number.isFinite(utime) ? utime : 0) + (Number.isFinite(stime) ? stime : 0);
  } catch {
    return 0;
  }
}

function readProcCmdline(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 1) return '';
  try {
    return fs.readFileSync(`/proc/${num}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
  } catch {
    return '';
  }
}

export function inspectChildTreeActivity(rootPid) {
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 1 || process.platform !== 'linux') {
    return { totalCpuTicks: 0, toolCpuTicks: 0, hasToolSubprocess: false };
  }
  const descendants = collectDescendantProcs(pid);
  let totalCpuTicks = readProcCpuTicks(pid);
  let toolCpuTicks = 0;
  let hasToolSubprocess = false;
  for (const desc of descendants) {
    const ticks = readProcCpuTicks(desc.pid);
    totalCpuTicks += ticks;
    const cmd = readProcCmdline(desc.pid);
    if (cmd && !/(?:^|\s|\/)(?:bwrap|agy|dsh|cweb-mcp-stdio\.mjs|shared-mcp(?:-stdio)?\.mjs)(?:\s|$)/.test(cmd)) {
      hasToolSubprocess = true;
      toolCpuTicks += ticks;
    }
  }
  return { totalCpuTicks, toolCpuTicks, hasToolSubprocess };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function parseIntList(field, min, max) {
  const nums = [];
  for (const part of field.split(',')) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < min || n > max) return null;
    nums.push(n);
  }
  if (!nums.length) return null;
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  return sorted;
}

function maxCyclicGap(sorted, period) {
  if (sorted.length <= 1) return period;
  let maxGap = period - sorted.at(-1) + sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    maxGap = Math.max(maxGap, sorted[i] - sorted[i - 1]);
  }
  return maxGap;
}

/** Estimate an upper-bound sleep window for a non-daemon 5-field cron schedule. */
export function estimateCronExtraStallMs(cronExpr) {
  const raw = String(cronExpr || '').trim();
  if (!raw) return 0;
  const parts = raw.split(/\s+/);
  if (parts.length < 5) return MAX_CRON_STALL_MS;
  const [minField, hourField] = parts;

  let intervalMs = 3_600_000;
  const minStepMatch = /^\*\/(\d+)$/.exec(minField);
  const hourStepMatch = /^\*\/(\d+)$/.exec(hourField);

  if (minStepMatch) {
    const step = Math.max(1, Number(minStepMatch[1]));
    intervalMs = step * 60_000;
  } else if (minField === '*') {
    if (hourField === '*') intervalMs = 60_000;
    else if (hourStepMatch) intervalMs = Math.max(1, Number(hourStepMatch[1])) * 3_600_000;
    else intervalMs = 3_600_000;
  } else {
    const mins = parseIntList(minField, 0, 59);
    if (mins && hourField === '*') {
      intervalMs = maxCyclicGap(mins, 60) * 60_000;
    } else if (hourStepMatch) {
      intervalMs = Math.max(1, Number(hourStepMatch[1])) * 3_600_000;
    } else {
      const hours = parseIntList(hourField, 0, 23);
      if (hours && hours.length > 1) {
        intervalMs = maxCyclicGap(hours, 24) * 3_600_000;
      } else {
        intervalMs = 3_600_000;
      }
    }
  }
  return clamp(intervalMs + 60_000, MIN_CRON_STALL_MS, MAX_CRON_STALL_MS);
}

/** Resolve desired model or thought_level against ACP configOptions (prefix & downward clamp). */
export function resolveAgyConfigValue(configOptions, configId, desiredValue) {
  const list = Array.isArray(configOptions) ? configOptions : [];
  const entry = list.find((opt) => opt && (opt.id === configId || opt.category === configId));
  if (!entry || !Array.isArray(entry.options) || entry.options.length === 0) return null;

  const desired = String(desiredValue || '').trim();
  if (!desired) return null;
  const values = entry.options.map((o) => String(o?.value ?? '')).filter(Boolean);
  if (!values.length) return null;

  const lowerDesired = desired.toLowerCase();
  const exact = values.find((v) => v === desired || v.toLowerCase() === lowerDesired);
  if (exact) return exact;

  if (configId === 'model') {
    const prefixed = values.find((v) => v.toLowerCase().startsWith(`${lowerDesired}-`));
    if (prefixed) return prefixed;
    const stripped = lowerDesired.replace(/-(?:low|medium|high|xhigh|max)$/i, '');
    if (stripped !== lowerDesired) {
      return values.find((v) => v.toLowerCase() === stripped || v.toLowerCase().startsWith(`${stripped}-`)) || null;
    }
    return null;
  }

  if (configId === 'thought_level') {
    const rankOrder = ['low', 'medium', 'high', 'xhigh', 'max'];
    const targetRank = rankOrder.indexOf(lowerDesired);
    if (targetRank >= 0) {
      for (let i = targetRank; i >= 0; i -= 1) {
        const offered = values.find((v) => v.toLowerCase() === rankOrder[i]);
        if (offered) return offered;
      }
    }
    return values[0] || null;
  }

  return null;
}

/** Choose the best offered ACP modeId matching Codex Web's turn mode & sandbox flags. */
export function resolveAgyModeId(modesState, configOptions, { mode = null, autonomous = false, sandboxReadOnly = false } = {}) {
  const offered = new Set();
  for (const m of Array.isArray(modesState?.availableModes) ? modesState.availableModes : []) {
    if (m?.id) offered.add(String(m.id));
  }
  const modeConfig = (Array.isArray(configOptions) ? configOptions : []).find((opt) => opt && (opt.id === 'mode' || opt.category === 'mode'));
  for (const o of Array.isArray(modeConfig?.options) ? modeConfig.options : []) {
    if (o?.value) offered.add(String(o.value));
  }
  if (!offered.size) {
    offered.add('default');
    offered.add('accept-edits');
    offered.add('plan');
  }

  let priority;
  if (mode === 'plan') {
    priority = ['plan', 'default'];
  } else if (sandboxReadOnly) {
    priority = ['default'];
  } else if (autonomous) {
    priority = ['auto', 'accept-edits', 'default'];
  } else {
    priority = ['default'];
  }

  for (const candidate of priority) {
    if (offered.has(candidate)) return candidate;
  }
  return 'default';
}

/** Map ACP permission options to Codex decision/autonomous/sandbox policy outcome. */
export function pickAgyPermissionOutcome(options, decision, { autonomous = false, sandboxReadOnly = false, mode = null } = {}) {
  const opts = Array.isArray(options) ? options : [];
  const findKind = (...kinds) => {
    for (const kind of kinds) {
      const match = opts.find((o) => o && String(o.kind || '').toLowerCase() === kind);
      if (match?.optionId) return String(match.optionId);
    }
    return '';
  };
  const selected = (optionId) => (optionId
    ? { outcome: { outcome: 'selected', optionId } }
    : { outcome: { outcome: 'cancelled' } });

  if (sandboxReadOnly) {
    const rejectId = findKind('reject_once', 'reject_always')
      || String(opts.find((o) => /reject|deny/i.test(String(o?.kind || o?.optionId || '')))?.optionId || '');
    return selected(rejectId);
  }

  if (!decision && autonomous) {
    const allowId = findKind('allow_always', 'allow_once')
      || String(opts.find((o) => /allow|approve/i.test(String(o?.kind || o?.optionId || '')))?.optionId || '');
    return selected(allowId);
  }

  const norm = String(decision || '').trim();
  if (norm === 'acceptForSession' || norm === 'approved_for_session') {
    return selected(findKind('allow_always', 'allow_once') || String(opts[0]?.optionId || ''));
  }
  if (norm === 'accept' || norm === 'approved') {
    return selected(findKind('allow_once', 'allow_always') || String(opts[0]?.optionId || ''));
  }
  if (norm === 'decline' || norm === 'reject') {
    return selected(findKind('reject_once', 'reject_always'));
  }
  if (norm && typeof decision === 'object') {
    if (decision.acceptWithExecpolicyAmendment || decision.applyNetworkPolicyAmendment) {
      return selected(findKind('allow_always', 'allow_once'));
    }
    if (decision.denied) {
      return selected(findKind('reject_once', 'reject_always'));
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}

function isOtherSentinel(value) {
  return /^(?:other|__other__)$/i.test(String(value || '').trim());
}

function extractSchemaChoices(prop) {
  if (!prop || typeof prop !== 'object') return [];
  const target = prop.type === 'array' && prop.items && typeof prop.items === 'object' ? prop.items : prop;
  const choices = [];
  const pushChoice = (value, description = '') => {
    const label = String(value ?? '').trim();
    if (!label) return;
    choices.push({ label, description: String(description || '') });
  };
  const variantList = Array.isArray(target.oneOf) ? target.oneOf : (Array.isArray(target.anyOf) ? target.anyOf : null);
  if (variantList) {
    for (const v of variantList) {
      if (!v || typeof v !== 'object') continue;
      if (v.const !== undefined) pushChoice(v.const, v.description || v.title || '');
      else if (Array.isArray(v.enum)) {
        for (const item of v.enum) pushChoice(item, v.description || v.title || '');
      }
    }
  } else if (Array.isArray(target.enum)) {
    const names = Array.isArray(target.enumNames) ? target.enumNames : [];
    target.enum.forEach((val, idx) => pushChoice(val, names[idx] && names[idx] !== val ? String(names[idx]) : ''));
  }
  return choices;
}

/** Convert ACP elicitation/create requestedSchema to Codex item/tool/requestUserInput questions[]. */
export function normalizeAgyElicitationQuestions(params = {}) {
  const schema = params?.requestedSchema && typeof params.requestedSchema === 'object' ? params.requestedSchema : {};
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const propKeys = Object.keys(properties);
  const questions = [];

  for (const key of propKeys) {
    if (key.endsWith('_other') && Object.hasOwn(properties, key.slice(0, -6))) continue;
    const prop = properties[key];
    if (!prop || typeof prop !== 'object') continue;
    const multiSelect = prop.type === 'array';
    const rawChoices = extractSchemaChoices(prop);
    const hasOtherSibling = Object.hasOwn(properties, `${key}_other`);
    const hasOtherOption = rawChoices.some((c) => isOtherSentinel(c.label));
    const options = hasOtherSibling
      ? rawChoices.filter((c) => !isOtherSentinel(c.label))
      : rawChoices;

    questions.push({
      id: key,
      header: String(prop.title || key),
      question: String(prop.description || params?.message || key),
      detail: '',
      multiSelect,
      isOther: Boolean(hasOtherSibling || hasOtherOption || options.length === 0),
      options,
    });
  }

  if (questions.length === 0) {
    questions.push({
      id: 'response',
      header: '问题确认',
      question: String(params?.message || '请提供补充说明'),
      detail: '',
      multiSelect: false,
      isOther: true,
      options: [],
    });
  }
  return questions;
}

/** Map Codex item/tool/requestUserInput answers back to ACP elicitation/create response. */
export function buildAgyElicitationContent(params = {}, userResp = {}) {
  if (!userResp || userResp.cancelled) return { action: 'cancel' };
  if (userResp.declined || userResp.action === 'decline') return { action: 'decline' };

  const schema = params?.requestedSchema && typeof params.requestedSchema === 'object' ? params.requestedSchema : {};
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const answersMap = userResp.answers && typeof userResp.answers === 'object' ? userResp.answers : {};
  const propKeys = Object.keys(properties);

  if (propKeys.length === 0) {
    const raw = answersMap.response?.answers?.[0] ?? answersMap.response ?? '';
    return { action: 'accept', content: raw ? { response: String(raw) } : {} };
  }

  const content = {};
  for (const key of propKeys) {
    if (key.endsWith('_other') && Object.hasOwn(properties, key.slice(0, -6))) continue;
    const prop = properties[key];
    if (!prop || typeof prop !== 'object') continue;

    const multiSelect = prop.type === 'array';
    const rawChoices = extractSchemaChoices(prop);
    const knownLabels = new Set(rawChoices.map((c) => c.label));
    const otherSentinel = rawChoices.find((c) => isOtherSentinel(c.label))?.label || '';
    const otherKey = Object.hasOwn(properties, `${key}_other`) ? `${key}_other` : '';

    const entry = answersMap[key];
    const rawList = Array.isArray(entry?.answers)
      ? entry.answers.map((v) => String(v ?? '').trim()).filter(Boolean)
      : (typeof entry === 'string' && entry.trim() ? [entry.trim()] : []);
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

    if (multiSelect) {
      const finalList = [...selected];
      if (customText) {
        if (otherKey) {
          content[otherKey] = customText;
          if (otherSentinel && !finalList.includes(otherSentinel)) finalList.push(otherSentinel);
        } else if (knownLabels.size === 0 || (otherSentinel && finalList.length === 0)) {
          finalList.push(knownLabels.size === 0 ? customText : otherSentinel);
        }
      }
      content[key] = finalList;
    } else if (customText) {
      if (otherKey) {
        content[otherKey] = customText;
        if (selected.length > 0) content[key] = selected[0];
        else if (otherSentinel) content[key] = otherSentinel;
      } else if (knownLabels.size === 0) {
        content[key] = customText;
      } else {
        content[key] = selected[0] || otherSentinel || customText;
      }
    } else if (selected.length > 0) {
      content[key] = selected[0];
    }
  }

  return { action: 'accept', content };
}

/** Detect supported raster vision image MIME type purely from magic bytes; never guess from file extensions. */
export function detectSupportedImageMimeType(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length <= 0) return null;
  if (
    buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
    && buf[4] === 0x0d
    && buf[5] === 0x0a
    && buf[6] === 0x1a
    && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12
    && buf[0] === 0x52
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x46
    && buf[8] === 0x57
    && buf[9] === 0x45
    && buf[10] === 0x42
    && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    buf.length >= 6
    && buf[0] === 0x47
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39)
    && buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

/** Check whether a path is a readable file whose leading bytes match a supported raster vision image format. */
export function isSupportedRasterImageFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const resolved = path.resolve(filePath.trim());
  let fd;
  try {
    fd = fs.openSync(resolved, 'r');
    if (!fs.fstatSync(fd).isFile()) return false;
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    return Boolean(detectSupportedImageMimeType(header.subarray(0, bytesRead)));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

const AUDIO_FTYP = new Set(['M4A ', 'M4B ', 'F4A ', 'F4B ']);
const VIDEO_FTYP = new Set(['isom', 'iso2', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'F4V ', 'dash', 'MSNV', 'ndas', 'mmp4']);

export function detectSupportedAudioMimeType(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length <= 0) return null;
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45) return 'audio/wav';
  if (buf.length >= 12 && buf[0] === 0x46 && buf[1] === 0x4f && buf[2] === 0x52 && buf[3] === 0x4d
    && buf[8] === 0x41 && buf[9] === 0x49 && buf[10] === 0x46 && (buf[11] === 0x46 || buf[11] === 0x43)) return 'audio/aiff';
  if (buf.length >= 4 && buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return 'audio/flac';
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'audio/mpeg';
  if (buf.length >= 4 && buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return 'audio/aac';
  if (buf.length >= 4 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0
    && (buf[2] & 0xf0) !== 0xf0 && (buf[2] & 0x0c) !== 0x0c) return 'audio/mpeg';
  if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = Buffer.from(buf.subarray(8, 12)).toString('ascii');
    if (AUDIO_FTYP.has(brand)) return 'audio/mp4';
  }
  if (buf.length >= 36 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) {
    const probe = Buffer.from(buf.subarray(28, Math.min(buf.length, 72)));
    if (!probe.includes(Buffer.from([0x80, 0x74, 0x68, 0x65, 0x6f, 0x72, 0x61]))) return 'audio/ogg';
  }
  return null;
}

export function detectSupportedResourceMediaMimeType(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length <= 0) return null;
  if (buf.length >= 5 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d) {
    return 'application/pdf';
  }
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x41 && buf[9] === 0x56 && buf[10] === 0x49 && buf[11] === 0x20) return 'video/x-msvideo';
  if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = Buffer.from(buf.subarray(8, 12)).toString('ascii');
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return 'video/3gpp';
    if (VIDEO_FTYP.has(brand)) return 'video/mp4';
  }
  if (buf.length >= 36 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) {
    const probe = Buffer.from(buf.subarray(28, Math.min(buf.length, 72)));
    if (probe.includes(Buffer.from([0x80, 0x74, 0x68, 0x65, 0x6f, 0x72, 0x61]))) return 'video/ogg';
  }
  if (buf.length >= 8 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const ebmlHead = Buffer.from(buf.subarray(0, Math.min(buf.length, 96))).toString('latin1').toLowerCase();
    if (ebmlHead.includes('webm')) return 'video/webm';
    if (ebmlHead.includes('matroska')) return 'video/x-matroska';
  }
  return null;
}

export function detectSupportedAgyMediaMimeType(buf) {
  return detectSupportedImageMimeType(buf)
    || detectSupportedAudioMimeType(buf)
    || detectSupportedResourceMediaMimeType(buf)
    || null;
}

function readFileHeaderBytesSync(filePath, maxBytes = 96) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const resolved = path.resolve(filePath.trim());
  let fd;
  try {
    fd = fs.openSync(resolved, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    const header = Buffer.alloc(Math.min(maxBytes, st.size));
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    return { buffer: header.subarray(0, bytesRead), size: st.size, resolved };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function isSupportedAgyMediaFile(filePath) {
  const hdr = readFileHeaderBytesSync(filePath, 96);
  return Boolean(hdr && detectSupportedAgyMediaMimeType(hdr.buffer));
}

function resolveMediaUriToLocalPath(rawUri) {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) {
    try { return fileURLToPath(trimmed); } catch { return ''; }
  }
  return trimmed;
}

function isDeclaredMediaMimeCompatible(declaredMime, detectedMime) {
  if (!detectedMime) return false;
  const norm = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  if (!norm) return true;
  if (norm.startsWith('image/')) return detectedMime.startsWith('image/');
  if (norm.startsWith('audio/')) return detectedMime.startsWith('audio/') || detectedMime === 'video/webm' || detectedMime === 'video/mp4';
  if (norm.startsWith('video/')) return detectedMime.startsWith('video/');
  if (norm === 'application/pdf') return detectedMime === 'application/pdf';
  return norm === detectedMime;
}

const SAFE_AGY_SID_RE = /^[A-Za-z0-9._-]+$/;

function readProtobufVarint(buf, offset) {
  let value = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i += 1) {
    const pos = offset + i;
    if (pos >= buf.length) return null;
    const byte = buf[pos];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos + 1 };
    }
    shift += 7n;
  }
  return null;
}

function encodeProtobufVarint(num) {
  let v = typeof num === 'bigint' ? num : BigInt(num);
  if (v < 0n) throw new RangeError('Protobuf varint cannot be negative');
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function readProtobufFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const fieldStart = pos;
    const keyRes = readProtobufVarint(buf, pos);
    if (!keyRes) return null;
    const wireType = Number(keyRes.value & 7n);
    const fieldNumber = Number(keyRes.value >> 3n);
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber <= 0) return null;
    const tagEnd = keyRes.nextOffset;
    let valueStart = tagEnd;
    let next = tagEnd;
    if (wireType === 0) {
      const valRes = readProtobufVarint(buf, tagEnd);
      if (!valRes) return null;
      next = valRes.nextOffset;
    } else if (wireType === 1) {
      if (tagEnd + 8 > buf.length) return null;
      next = tagEnd + 8;
    } else if (wireType === 2) {
      const lenRes = readProtobufVarint(buf, tagEnd);
      if (!lenRes) return null;
      const len = Number(lenRes.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenRes.nextOffset + len > buf.length) return null;
      valueStart = lenRes.nextOffset;
      next = valueStart + len;
    } else if (wireType === 5) {
      if (tagEnd + 4 > buf.length) return null;
      next = tagEnd + 4;
    } else {
      // Unsupported wire types (3/4 groups or 6/7) abort mutation safely.
      return null;
    }
    fields.push({
      fieldNumber,
      wireType,
      rawStart: fieldStart,
      rawEnd: next,
      tagStart: fieldStart,
      tagEnd,
      valueStart,
      valueEnd: next,
    });
    pos = next;
  }
  return fields;
}

/**
 * Surgically strip invalid or disallowed `Media` (`field 9`) attachments inside
 * `CortexTrajectoryStep.UserInput` (`field 19`) while preserving all other fields verbatim.
 */
export function stripInvalidMediaFromStepPayload(payloadBuf, { stripAllMedia = false } = {}) {
  const buf = Buffer.isBuffer(payloadBuf)
    ? payloadBuf
    : (payloadBuf instanceof Uint8Array ? Buffer.from(payloadBuf) : null);
  const noop = { changed: false, buffer: buf ?? payloadBuf, removedUris: [], totalMediaCount: 0, remainingMediaCount: 0 };
  if (!buf || buf.length === 0) return noop;

  const topFields = readProtobufFields(buf);
  if (!topFields) return noop;

  let changed = false;
  let totalMediaCount = 0;
  let remainingMediaCount = 0;
  const removedUris = [];
  const outTopSlices = [];

  for (const field of topFields) {
    if (field.fieldNumber !== 19 || field.wireType !== 2) {
      outTopSlices.push(buf.subarray(field.rawStart, field.rawEnd));
      continue;
    }
    const subBuf = buf.subarray(field.valueStart, field.valueEnd);
    const subFields = readProtobufFields(subBuf);
    if (!subFields) return noop;

    let fieldChanged = false;
    const keptSubSlices = [];
    for (const sub of subFields) {
      if (sub.fieldNumber !== 9 || sub.wireType !== 2) {
        keptSubSlices.push(subBuf.subarray(sub.rawStart, sub.rawEnd));
        continue;
      }
      totalMediaCount += 1;
      const mediaBuf = subBuf.subarray(sub.valueStart, sub.valueEnd);
      const mediaFields = readProtobufFields(mediaBuf);
      if (!mediaFields && !stripAllMedia) return noop;

      let declaredMime = '';
      let dataBuf = null;
      let uri = '';
      if (mediaFields) {
        for (const mf of mediaFields) {
          if (mf.wireType === 2 && mf.fieldNumber === 1) {
            declaredMime = mediaBuf.subarray(mf.valueStart, mf.valueEnd).toString('utf8').trim();
          } else if (mf.wireType === 2 && mf.fieldNumber === 2) {
            dataBuf = mediaBuf.subarray(mf.valueStart, mf.valueEnd);
          } else if (mf.wireType === 2 && mf.fieldNumber === 5) {
            uri = mediaBuf.subarray(mf.valueStart, mf.valueEnd).toString('utf8').trim();
          }
        }
      }

      let isDataInvalid = false;
      if (dataBuf && dataBuf.length > 0) {
        const detectedMime = detectSupportedAgyMediaMimeType(dataBuf);
        isDataInvalid = !isDeclaredMediaMimeCompatible(declaredMime, detectedMime);
      }
      let isUriInvalid = false;
      if ((!dataBuf || dataBuf.length === 0) && uri) {
        const localPath = resolveMediaUriToLocalPath(uri);
        if (localPath && fs.existsSync(localPath)) {
          const hdr = readFileHeaderBytesSync(localPath, 96);
          const detectedMime = hdr ? detectSupportedAgyMediaMimeType(hdr.buffer) : null;
          isUriInvalid = !isDeclaredMediaMimeCompatible(declaredMime, detectedMime);
        }
      }

      const isInvalid = Boolean(stripAllMedia || isDataInvalid || isUriInvalid);
      if (isInvalid) {
        fieldChanged = true;
        changed = true;
        if (uri) removedUris.push(uri);
      } else {
        remainingMediaCount += 1;
        keptSubSlices.push(subBuf.subarray(sub.rawStart, sub.rawEnd));
      }
    }

    if (!fieldChanged) {
      outTopSlices.push(buf.subarray(field.rawStart, field.rawEnd));
    } else {
      const newBody = Buffer.concat(keptSubSlices);
      if (newBody.length > 0) {
        outTopSlices.push(buf.subarray(field.tagStart, field.tagEnd), encodeProtobufVarint(newBody.length), newBody);
      }
    }
  }

  if (!changed) {
    return { changed: false, buffer: buf, removedUris: [], totalMediaCount, remainingMediaCount };
  }
  return {
    changed: true,
    buffer: Buffer.concat(outTopSlices),
    removedUris,
    totalMediaCount,
    remainingMediaCount,
  };
}

/**
 * Inspect an Antigravity SQLite session DB (`<sessionId>.db`) and remove any non-raster
 * or corrupt media attachments embedded inside historical `USER_INPUT` (`step_type = 14`) rows.
 */
export async function sanitizeAgyConversationMedia(sessionId, { geminiHomes = [], stripLatestUserMedia = false } = {}) {
  const sid = String(sessionId || '').trim();
  const emptyResult = { inspectedDbs: 0, modifiedSteps: 0, bytesRemoved: 0, removedUris: [] };
  if (!sid || !SAFE_AGY_SID_RE.test(sid)) return emptyResult;

  const dbPaths = [];
  const seenDb = new Set();
  for (const home of Array.isArray(geminiHomes) ? geminiHomes : [geminiHomes]) {
    if (typeof home !== 'string' || !home.trim()) continue;
    const resolvedHome = path.resolve(home.trim());
    for (const candidate of [
      path.join(resolvedHome, 'antigravity-cli', 'conversations', `${sid}.db`),
      path.join(resolvedHome, 'conversations', `${sid}.db`),
    ]) {
      if (seenDb.has(candidate)) continue;
      seenDb.add(candidate);
      try {
        if (fs.statSync(candidate).isFile()) dbPaths.push(candidate);
      } catch {}
    }
  }
  if (dbPaths.length === 0) return emptyResult;

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return emptyResult;
  }
  if (typeof DatabaseSync !== 'function') return emptyResult;

  let inspectedDbs = 0;
  let modifiedSteps = 0;
  let bytesRemoved = 0;
  const removedUris = [];

  for (const dbPath of dbPaths) {
    inspectedDbs += 1;
    let dbBytesRemoved = 0;
    const dbRemovedUris = [];
    const updates = new Map();
    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      const rows = db.prepare(
        'SELECT idx, step_payload FROM steps WHERE step_type = 14 AND length(step_payload) > 64 ORDER BY idx ASC',
      ).all();

      const passOneRows = [];
      for (const row of rows) {
        const idx = Number(row.idx);
        const origBuf = Buffer.isBuffer(row.step_payload)
          ? row.step_payload
          : Buffer.from(row.step_payload);
        const res = stripInvalidMediaFromStepPayload(origBuf, { stripAllMedia: false });
        if (res.changed) {
          updates.set(idx, { buffer: res.buffer, origLen: origBuf.length });
          dbBytesRemoved += Math.max(0, origBuf.length - res.buffer.length);
          dbRemovedUris.push(...res.removedUris);
        }
        passOneRows.push({
          idx,
          origLen: origBuf.length,
          currentBuf: res.changed ? res.buffer : origBuf,
          remainingMediaCount: res.remainingMediaCount,
        });
      }

      if (stripLatestUserMedia) {
        for (let i = passOneRows.length - 1; i >= 0; i -= 1) {
          const entryRow = passOneRows[i];
          if (entryRow.remainingMediaCount <= 0) continue;
          const res2 = stripInvalidMediaFromStepPayload(entryRow.currentBuf, { stripAllMedia: true });
          if (res2.changed) {
            const prevUpdate = updates.get(entryRow.idx);
            const baselineLen = prevUpdate ? prevUpdate.origLen : entryRow.origLen;
            dbBytesRemoved = dbBytesRemoved - (prevUpdate ? Math.max(0, baselineLen - prevUpdate.buffer.length) : 0)
              + Math.max(0, baselineLen - res2.buffer.length);
            updates.set(entryRow.idx, { buffer: res2.buffer, origLen: baselineLen });
            dbRemovedUris.push(...res2.removedUris);
          }
          break;
        }
      }

      if (updates.size > 0) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const updateStmt = db.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?');
          for (const [idx, info] of updates.entries()) {
            updateStmt.run(info.buffer, idx);
          }
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
        modifiedSteps += updates.size;
        bytesRemoved += dbBytesRemoved;
        if (dbBytesRemoved >= 1024 * 1024) {
          try { db.exec('VACUUM;'); } catch {}
        }
        try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
      }
    } finally {
      try { db.close(); } catch {}
    }

    const brainUploadDir = path.join(path.dirname(path.dirname(dbPath)), 'brain', sid, '.user_uploaded');
    const brainUploadPrefix = `${brainUploadDir}${path.sep}`;
    for (const uri of dbRemovedUris) {
      removedUris.push(uri);
      const localUriPath = resolveMediaUriToLocalPath(uri);
      if (!localUriPath) continue;
      const resolvedUri = path.resolve(localUriPath);
      if (resolvedUri.startsWith(brainUploadPrefix)) {
        try { fs.rmSync(resolvedUri, { force: true }); } catch {}
      }
    }
  }

  return { inspectedDbs, modifiedSteps, bytesRemoved, removedUris };
}

/** Build ACP session/prompt content blocks (raster images, plus audio & PDF/video resources on AGY 1.5.25+). */
export async function buildAgyPromptBlocks(promptText, attachmentFiles = [], {
  agentCapabilities = null,
  maxInlineMediaBytes = DEFAULT_MAX_INLINE_MEDIA_BYTES,
} = {}) {
  const blocks = [];
  const seen = new Set();
  const allowMultimodal = agyCapabilitiesSupportMultimodalPrompt(agentCapabilities);
  const allowEmbeddedResource = allowMultimodal && agyCapabilitiesSupportEmbeddedContext(agentCapabilities);
  const byteBudget = Number.isFinite(maxInlineMediaBytes) && maxInlineMediaBytes > 0
    ? Number(maxInlineMediaBytes)
    : DEFAULT_MAX_INLINE_MEDIA_BYTES;
  let usedInlineBytes = 0;

  for (const filePath of Array.isArray(attachmentFiles) ? attachmentFiles : []) {
    if (typeof filePath !== 'string' || !filePath.trim()) continue;
    const hdr = readFileHeaderBytesSync(filePath, 96);
    if (!hdr) continue;
    const { resolved, size, buffer: headerBuf } = hdr;
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    const imageMimeHead = detectSupportedImageMimeType(headerBuf);
    const audioMimeHead = allowMultimodal && !imageMimeHead ? detectSupportedAudioMimeType(headerBuf) : null;
    const resourceMimeHead = allowEmbeddedResource && !imageMimeHead && !audioMimeHead
      ? detectSupportedResourceMediaMimeType(headerBuf)
      : null;
    if (!imageMimeHead && !audioMimeHead && !resourceMimeHead) continue;
    if (usedInlineBytes + size > byteBudget) continue;

    try {
      const buf = await readFile(resolved);
      if (buf.length === 0 || usedInlineBytes + buf.length > byteBudget) continue;
      if (imageMimeHead) {
        const mimeType = detectSupportedImageMimeType(buf);
        if (!mimeType) continue;
        usedInlineBytes += buf.length;
        blocks.push({ type: 'image', data: buf.toString('base64'), mimeType });
      } else if (audioMimeHead) {
        const mimeType = detectSupportedAudioMimeType(buf);
        if (!mimeType) continue;
        usedInlineBytes += buf.length;
        blocks.push({ type: 'audio', data: buf.toString('base64'), mimeType });
      } else if (resourceMimeHead) {
        const mimeType = detectSupportedResourceMediaMimeType(buf);
        if (!mimeType) continue;
        usedInlineBytes += buf.length;
        blocks.push({
          type: 'resource',
          resource: { uri: pathToFileURL(resolved).href, mimeType, blob: buf.toString('base64') },
        });
      }
    } catch {}
  }

  blocks.push({ type: 'text', text: String(promptText || '') || 'Continue' });
  return blocks;
}

function parseRawObject(val) {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val;
  if (typeof val === 'string' && val.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

/** Infer canonical Antigravity tool identity and server from merged ACP tool_call state. */
export function inferAgyAcpToolIdentity(tc = {}) {
  const meta = tc._meta && typeof tc._meta === 'object' ? tc._meta : {};
  const agyMeta = meta.antigravity && typeof meta.antigravity === 'object' ? meta.antigravity : {};
  const rawInputObj = parseRawObject(tc.rawInput);
  const directArgsObj = parseRawObject(tc.args ?? tc.arguments);
  const args = { ...directArgsObj, ...rawInputObj };

  const explicitName = String(
    tc.toolName
    || agyMeta.toolName
    || meta.toolName
    || tc.name
    || '',
  ).trim();
  const explicitServer = String(
    agyMeta.serverName
    || agyMeta.server
    || meta.serverName
    || meta.server
    || '',
  ).trim();
  const kind = String(tc.kind || '').toLowerCase();
  const title = String(tc.title || '').trim();
  const titleNorm = title.toLowerCase().replace(/[\s-]+/g, '_');

  let rawName = explicitName;
  if (!rawName) {
    if (args.ServerName || args.serverName || (args.name && args.arguments)) {
      rawName = 'call_mcp_tool';
    } else if (kind === 'execute' || typeof args.CommandLine === 'string' || typeof args.command_line === 'string' || typeof args.command === 'string') {
      rawName = 'run_command';
    } else if (typeof args.Prompt === 'string' && (args.DurationSeconds !== undefined || args.CronExpression !== undefined || /^schedule\b/i.test(title))) {
      rawName = 'schedule';
    } else if (typeof args.TaskId === 'string' && typeof args.Action === 'string') {
      rawName = 'manage_task';
    } else if (/^manage[_ ]task/i.test(title)) {
      rawName = 'manage_task';
    } else if (typeof args.TypeName === 'string' && typeof args.Role === 'string' && typeof args.Prompt === 'string') {
      rawName = 'invoke_subagent';
    } else if (/^invoke[_ ]subagent/i.test(title)) {
      rawName = 'invoke_subagent';
    } else if (Array.isArray(args.ConversationIds) || /^manage[_ ]subagents/i.test(title)) {
      rawName = 'manage_subagents';
    } else if (/^swarm[_ ]wait\b/i.test(title)) {
      rawName = 'swarm_wait';
    } else if (/^swarm\b/i.test(title) || (typeof args.action === 'string' && (args.brief || args.title || args.tasks))) {
      rawName = 'swarm';
    } else if (kind === 'edit') {
      rawName = typeof args.Overwrite === 'boolean' || typeof args.Content === 'string' ? 'write_file' : 'edit_file';
    } else if (kind === 'delete') {
      rawName = 'delete_file';
    } else if (kind === 'fetch') {
      rawName = 'search_web';
    } else if (kind === 'read') {
      rawName = 'read_file';
    } else if (kind === 'search') {
      rawName = 'grep_search';
    } else {
      rawName = titleNorm || 'tool';
    }
  }

  let serverName = explicitServer;
  if (!serverName) {
    const cwebMatch = /^mcp_cweb_chatgpt_(.+)$/.exec(rawName);
    if (cwebMatch) {
      serverName = 'cweb_chatgpt';
      rawName = cwebMatch[1];
    }
  }

  const autoReview = extractAgyAutoReview(tc);
  return autoReview ? { rawName, serverName, args, autoReview } : { rawName, serverName, args };
}

export function extractAgyAutoReview(source = {}) {
  if (!source || typeof source !== 'object') return null;
  const raw = source?._meta?.antigravity?.autoReview
    ?? source?.toolCall?._meta?.antigravity?.autoReview
    ?? source?.autoReview;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const decisionRaw = typeof raw.decision === 'string' ? raw.decision.trim().toLowerCase() : '';
  const approved = typeof raw.approved === 'boolean'
    ? raw.approved
    : (decisionRaw === 'approved' || decisionRaw === 'allow' || decisionRaw === 'auto_approved');
  const decision = decisionRaw || (approved ? 'approved' : 'escalated');
  const mode = typeof raw.mode === 'string' ? raw.mode.trim() : '';
  let trigger = null;
  if (raw.trigger && typeof raw.trigger === 'object' && !Array.isArray(raw.trigger)) {
    trigger = { ...raw.trigger };
  } else if (typeof raw.trigger === 'string' && raw.trigger.trim()) {
    trigger = { type: raw.trigger.trim() };
  }
  return {
    decision,
    approved,
    ...(mode ? { mode } : {}),
    ...(trigger ? { trigger } : {}),
  };
}

const MAX_COMPACT_DIFF_CHARS = 65_536;

/**
 * Build a compact unified diff from AGY ACP's full-file `{ oldText, newText }` payload.
 * Strips identical leading/trailing lines in O(N) time so single edits on large files
 * emit a few hundred bytes instead of duplicating the entire file twice (which previously
 * caused 1MB+ per-edit ledger bloat and V8 OOM crashes on long threads).
 */
export function buildCompactUnifiedDiff(targetPath, oldText, newText, { contextLines = 3, maxChars = MAX_COMPACT_DIFF_CHARS } = {}) {
  const header = `--- ${targetPath || 'before'}\n+++ ${targetPath || 'after'}`;
  const oldStr = typeof oldText === 'string' ? oldText : '';
  const newStr = typeof newText === 'string' ? newText : '';
  if (oldStr === newStr) return `${header}\n(no changes)`;

  const oldLines = oldStr ? oldStr.split(/\r?\n/) : [];
  const newLines = newStr ? newStr.split(/\r?\n/) : [];

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ctxStart = Math.max(0, prefix - contextLines);
  const oldChangeEnd = oldLines.length - suffix;
  const newChangeEnd = newLines.length - suffix;
  const ctxEndOld = Math.min(oldLines.length, oldChangeEnd + contextLines);
  const ctxEndNew = Math.min(newLines.length, newChangeEnd + contextLines);

  const out = [
    header,
    `@@ -${ctxStart + 1},${ctxEndOld - ctxStart} +${ctxStart + 1},${ctxEndNew - ctxStart} @@`,
  ];
  for (let i = ctxStart; i < prefix; i += 1) out.push(` ${oldLines[i]}`);
  for (let i = prefix; i < oldChangeEnd; i += 1) out.push(`-${oldLines[i]}`);
  for (let i = prefix; i < newChangeEnd; i += 1) out.push(`+${newLines[i]}`);
  for (let i = oldChangeEnd; i < ctxEndOld; i += 1) out.push(` ${oldLines[i]}`);

  const full = out.join('\n');
  if (full.length <= maxChars) return full;

  const headBudget = Math.max(256, Math.floor(maxChars * 0.72));
  const tailBudget = Math.max(128, Math.floor(maxChars * 0.2));
  const omitted = full.length - headBudget - tailBudget;
  const removedCount = Math.max(0, oldChangeEnd - prefix);
  const addedCount = Math.max(0, newChangeEnd - prefix);
  return `${full.slice(0, headBudget)}\n... [diff truncated: ${omitted} chars omitted; -${removedCount}/+${addedCount} lines] ...\n${full.slice(full.length - tailBudget)}`;
}

/**
 * Repair legacy bloated AGY whole-file diff strings (`---\n+++\n@@\n-<wholeOld>\n+<wholeNew>`)
 * into compact unified diffs without touching normal unified diffs.
 */
export function compactLegacyAgyWholeFileDiff(diffText, { maxChars = MAX_COMPACT_DIFF_CHARS } = {}) {
  if (typeof diffText !== 'string' || diffText.length <= maxChars) return diffText;
  const match = /^--- ([^\n]*)\n\+\+\+ ([^\n]*)\n@@\n-([\s\S]*)$/.exec(diffText);
  if (!match) return diffText;
  const targetPath = match[1] || match[2] || '';
  const body = match[3] || '';
  const firstNl = body.indexOf('\n');
  const firstOldLine = firstNl >= 0 ? body.slice(0, firstNl) : body;
  const approxMid = Math.floor(body.length / 2);

  // Legacy format concatenated `-${oldText}\n+${newText}` verbatim; for large file edits
  // line 1 is almost always identical, so find `\n+${firstOldLine}` closest to midpoint.
  let splitIdx = -1;
  if (firstOldLine) {
    const marker = `\n+${firstOldLine}`;
    let searchFrom = 0;
    let bestDist = Infinity;
    while (searchFrom < body.length) {
      const idx = body.indexOf(marker, searchFrom);
      if (idx < 0) break;
      const dist = Math.abs(idx - approxMid);
      if (dist < bestDist) {
        bestDist = dist;
        splitIdx = idx;
      }
      searchFrom = idx + 1;
    }
  }
  if (splitIdx < 0) {
    // Fallback: look for `\n+` closest to midpoint when line 1 itself changed.
    let searchFrom = Math.max(0, Math.floor(body.length * 0.25));
    const upper = Math.min(body.length, Math.floor(body.length * 0.75));
    let bestDist = Infinity;
    while (searchFrom < upper) {
      const idx = body.indexOf('\n+', searchFrom);
      if (idx < 0 || idx >= upper) break;
      const dist = Math.abs(idx - approxMid);
      if (dist < bestDist) {
        bestDist = dist;
        splitIdx = idx;
      }
      searchFrom = idx + 2;
    }
  }
  if (splitIdx >= 0) {
    const oldText = body.slice(0, splitIdx);
    const newText = body.slice(splitIdx + 2);
    return buildCompactUnifiedDiff(targetPath, oldText, newText, { maxChars });
  }
  const headBudget = Math.max(256, Math.floor(maxChars * 0.72));
  const tailBudget = Math.max(128, Math.floor(maxChars * 0.2));
  return `${diffText.slice(0, headBudget)}\n... [legacy whole-file diff compacted: ${diffText.length - headBudget - tailBudget} chars omitted] ...\n${diffText.slice(diffText.length - tailBudget)}`;
}

/**
 * Combine multiple edit hunks for a single file into one bounded unified diff.
 * Used for AGY 1.5.22+ atomic multi-hunk `edit_file` ACP diff previews and tool results.
 */
export function buildMultiHunkUnifiedDiff(targetPath, hunks = [], { contextLines = 3, maxChars = MAX_COMPACT_DIFF_CHARS } = {}) {
  const list = Array.isArray(hunks) ? hunks.filter((h) => h && typeof h === 'object') : [];
  if (!list.length) return '';
  if (list.length === 1) {
    return buildCompactUnifiedDiff(targetPath, list[0].oldText ?? '', list[0].newText ?? '', { contextLines, maxChars });
  }
  const header = `--- ${targetPath || 'before'}\n+++ ${targetPath || 'after'}`;
  const perHunkBudget = Math.max(1024, Math.floor(maxChars / Math.min(list.length, 16)));
  const bodies = [];
  for (const h of list) {
    const raw = buildCompactUnifiedDiff(targetPath, h.oldText ?? '', h.newText ?? '', {
      contextLines,
      maxChars: perHunkBudget,
    });
    const stripped = raw.replace(/^--- [^\n]*\n\+\+\+ [^\n]*\n/, '');
    if (stripped) bodies.push(stripped);
  }
  const full = `${header}\n${bodies.join('\n')}`;
  if (full.length <= maxChars) return full;
  const headBudget = Math.max(256, Math.floor(maxChars * 0.72));
  const tailBudget = Math.max(128, Math.floor(maxChars * 0.2));
  const omitted = full.length - headBudget - tailBudget;
  return `${full.slice(0, headBudget)}\n... [diff truncated: ${omitted} chars omitted across ${list.length} hunks] ...\n${full.slice(full.length - tailBudget)}`;
}

/**
 * Extract normalized file change diffs from `edit_file`/`write_file` tool arguments,
 * including AGY 1.5.22+ multi-hunk `Edits: [{ Target, Replacement }]` payloads.
 */
export function buildEditArgsPreviewDiffs(args = {}, { toolName = '', kind = '' } = {}) {
  if (!args || typeof args !== 'object') return [];
  const targetPath = String(args.Path || args.TargetFile || args.path || args.file_path || args.filePath || '').trim();
  const kindLower = String(kind || '').toLowerCase();
  const toolLower = String(toolName || '').toLowerCase();
  const changeKind = kindLower === 'delete' || /delete/.test(toolLower)
    ? { type: 'delete' }
    : (/write|create/.test(toolLower) ? { type: 'add' } : { type: 'update' });

  const editsArr = Array.isArray(args.Edits)
    ? args.Edits
    : (Array.isArray(args.edits) ? args.edits : (Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : null));
  if (editsArr && editsArr.length > 0) {
    const hunks = [];
    for (const item of editsArr) {
      if (!item || typeof item !== 'object') continue;
      const oldText = item.Target ?? item.TargetContent ?? item.old_string ?? item.oldString ?? item.oldText;
      const newText = item.Replacement ?? item.ReplacementContent ?? item.new_string ?? item.newString ?? item.newText;
      if (typeof oldText === 'string' || typeof newText === 'string') {
        hunks.push({
          oldText: typeof oldText === 'string' ? oldText : '',
          newText: typeof newText === 'string' ? newText : '',
        });
      }
    }
    if (hunks.length > 0) {
      return [{
        path: targetPath || toolName,
        kind: changeKind,
        diff: buildMultiHunkUnifiedDiff(targetPath, hunks),
        ...(hunks.length > 1 ? { hunkCount: hunks.length } : {}),
      }];
    }
  }

  const oldStr = args.Target ?? args.TargetContent ?? args.old_string ?? args.oldString;
  const newStr = args.Replacement ?? args.ReplacementContent ?? args.new_string ?? args.newString;
  if (typeof oldStr === 'string' && typeof newStr === 'string') {
    return [{
      path: targetPath || toolName,
      kind: changeKind,
      diff: buildCompactUnifiedDiff(targetPath, oldStr, newStr),
    }];
  }

  const writeContent = args.Content ?? args.content ?? args.CodeContent;
  if (typeof writeContent === 'string' && /write|create/.test(toolLower)) {
    return [{
      path: targetPath || toolName,
      kind: { type: 'add' },
      diff: buildCompactUnifiedDiff(targetPath, '', writeContent),
    }];
  }

  return [];
}

/** Extract text output, exit code, and unified file diffs from merged ACP tool_call content & rawOutput. */
export function extractAgyAcpToolOutput(tc = {}) {
  const texts = [];
  const diffGroups = new Map();
  let exitCode = null;
  let anonIdx = 0;

  for (const entry of Array.isArray(tc.content) ? tc.content : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'diff') {
      const targetPath = String(entry.path || '');
      const oldText = typeof entry.oldText === 'string' ? entry.oldText : '';
      const newText = typeof entry.newText === 'string' ? entry.newText : '';
      const groupKey = targetPath || `__anon_${anonIdx++}`;
      let group = diffGroups.get(groupKey);
      if (!group) {
        group = { path: targetPath, hunks: [] };
        diffGroups.set(groupKey, group);
      }
      group.hunks.push({ oldText, newText });
    } else if (entry.type === 'content' && entry.content && typeof entry.content === 'object') {
      if (typeof entry.content.text === 'string' && entry.content.text) texts.push(entry.content.text);
    } else if (entry.type === 'text' && typeof entry.text === 'string' && entry.text) {
      texts.push(entry.text);
    }
  }

  const diffs = [];
  for (const group of diffGroups.values()) {
    const allAdds = group.hunks.every((h) => !h.oldText && h.newText);
    const kind = tc.kind === 'delete'
      ? { type: 'delete' }
      : (allAdds ? { type: 'add' } : { type: 'update' });
    const diffText = buildMultiHunkUnifiedDiff(group.path, group.hunks);
    diffs.push({
      path: group.path,
      kind,
      diff: diffText,
      ...(group.hunks.length > 1 ? { hunkCount: group.hunks.length } : {}),
    });
  }

  const rawOut = tc.rawOutput;
  if (typeof rawOut === 'string' && rawOut) {
    if (!texts.length) texts.push(rawOut);
  } else if (rawOut && typeof rawOut === 'object') {
    if (typeof rawOut.exitCode === 'number') exitCode = rawOut.exitCode;
    else if (typeof rawOut.exit_code === 'number') exitCode = rawOut.exit_code;
    const rawStr = rawOut.output ?? rawOut.stdout ?? rawOut.text ?? rawOut.result;
    if (!texts.length && typeof rawStr === 'string' && rawStr) texts.push(rawStr);
    else if (!texts.length && Array.isArray(rawOut.content)) {
      for (const block of rawOut.content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text) texts.push(block.text);
      }
    }
  }

  const metaExit = tc._meta?.exitCode ?? tc._meta?.antigravity?.exitCode;
  if (exitCode === null && typeof metaExit === 'number') exitCode = metaExit;

  return {
    outputText: texts.join('\n'),
    diffs,
    exitCode,
  };
}

function buildAdditionalDirectories({ cwd, stateDir, imageFiles = [], attachedFiles = null, isSandboxed = false }) {
  if (isSandboxed) return [];
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const candidates = new Set();
  const isOutsideCwd = (dirPath) => {
    const resolved = path.resolve(dirPath);
    return resolved !== resolvedCwd && !resolved.startsWith(`${resolvedCwd}${path.sep}`);
  };
  if (stateDir) {
    const imgRoot = path.join(path.resolve(String(stateDir)), 'external-images');
    if (isOutsideCwd(imgRoot) && fs.existsSync(imgRoot)) candidates.add(imgRoot);
  }
  const allAttachedFiles = Array.isArray(attachedFiles) ? attachedFiles : imageFiles;
  for (const filePath of Array.isArray(allAttachedFiles) ? allAttachedFiles : []) {
    if (typeof filePath !== 'string' || !filePath.trim()) continue;
    const parentDir = path.dirname(path.resolve(filePath.trim()));
    if (isOutsideCwd(parentDir) && fs.existsSync(parentDir)) candidates.add(parentDir);
  }
  return [...candidates].sort();
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isAgySessionNotFoundError(err) {
  if (!err) return false;
  const code = Number(err.rpcCode ?? err.code);
  if (code === -32002) return true;
  const msg = String(err.message || err || '');
  return /\b-32002\b/.test(msg)
    || /(?:session|conversation|trajectory)\s+(?:not\s+found|does\s+not\s+exist|missing|invalid)/i.test(msg)
    || /non-cli\s+(?:session|conversation)/i.test(msg);
}

export function agyCapabilitiesSupportFork(agentCapabilities) {
  if (!agentCapabilities || typeof agentCapabilities !== 'object') return false;
  return Boolean(
    agentCapabilities.sessionCapabilities?.fork
    || agentCapabilities.session_capabilities?.fork,
  );
}

export function agyCapabilitiesSupportLogout(agentCapabilities) {
  if (!agentCapabilities || typeof agentCapabilities !== 'object') return false;
  return Boolean(agentCapabilities.auth?.logout);
}

export function agyCapabilitiesSupportHttpMcp(agentCapabilities) {
  if (!agentCapabilities || typeof agentCapabilities !== 'object') return false;
  return Boolean(
    agentCapabilities.mcpCapabilities?.http
    || agentCapabilities.mcp_capabilities?.http,
  );
}

export function agyCapabilitiesSupportMultimodalPrompt(agentCapabilities) {
  if (!agentCapabilities || typeof agentCapabilities !== 'object') return false;
  return Boolean(
    agentCapabilities.promptCapabilities?.audio
    || agentCapabilities.prompt_capabilities?.audio,
  );
}

export function agyCapabilitiesSupportEmbeddedContext(agentCapabilities) {
  if (!agentCapabilities || typeof agentCapabilities !== 'object') return false;
  if (agentCapabilities.promptCapabilities?.embeddedContext === false) return false;
  return Boolean(
    agentCapabilities.promptCapabilities?.embeddedContext
    || agentCapabilities.prompt_capabilities?.embedded_context
    || agyCapabilitiesSupportMultimodalPrompt(agentCapabilities),
  );
}

export function agyCapabilitiesSupportAutoReview(agentCapabilities) {
  if (!agentCapabilities || typeof agentCapabilities !== 'object') return false;
  return Boolean(agentCapabilities._meta?.antigravity?.autoReview);
}

export function buildAgySharedMcpAcpServers(sharedMcpEnv = null, agentCapabilities = null) {
  if (!sharedMcpEnv?.CWEB_SHARED_MCP_URL || !sharedMcpEnv?.CWEB_SHARED_MCP_LEASE) {
    return [];
  }
  if (agyCapabilitiesSupportHttpMcp(agentCapabilities)) {
    return [{
      type: 'http',
      name: SHARED_MCP_NAME,
      url: String(sharedMcpEnv.CWEB_SHARED_MCP_URL),
      headers: [
        { name: 'Authorization', value: `Bearer ${String(sharedMcpEnv.CWEB_SHARED_MCP_LEASE)}` },
      ],
    }];
  }
  return [{
    name: SHARED_MCP_NAME,
    command: process.execPath,
    args: [sharedMcpScript],
    env: Object.entries(sharedMcpEnv)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([name, value]) => ({ name, value: String(value) })),
  }];
}

/**
 * Bounded pool of persistent `agy acp --stdio` child processes keyed by `${stateDir}:${threadId}`.
 * Preserves live subagents, scheduled waits, and background tasks across turns of a thread.
 */
export function normalizeAgyAvailableCommands(rawCommands = []) {
  if (!Array.isArray(rawCommands)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawCommands) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim().replace(/^\/+/, '');
    if (!name || /\s/.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = String(item.description || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const inputHint = String(item.input?.hint || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    out.push({
      name,
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    });
    if (out.length >= 64) break;
  }
  return out;
}

export class AgyAcpSessionPool {
  constructor({
    env = process.env,
    maxSessions = DEFAULT_MAX_SESSIONS,
    idleTtlMs = DEFAULT_IDLE_TTL_MS,
    onAvailableCommands = null,
    getContextPolicy = () => null,
  } = {}) {
    this.env = env;
    this.maxSessions = Math.max(1, Number(maxSessions) || DEFAULT_MAX_SESSIONS);
    this.idleTtlMs = Math.max(1_000, Number(idleTtlMs) || DEFAULT_IDLE_TTL_MS);
    this.getContextPolicy = getContextPolicy;
    this.onAvailableCommands = typeof onAvailableCommands === 'function' ? onAvailableCommands : null;
    this.entries = new Map();
    this.sharedMcpLeases = new Map();
    this.sanitizedSessionIds = new Set();
    this.latestAvailableCommands = [];
    this.latestAvailableCommandsSig = '';
    this.closing = false;
  }

  getAvailableCommands() {
    return this.latestAvailableCommands.map((c) => ({ ...c }));
  }

  clearAvailableCommands() {
    this.latestAvailableCommands = [];
    this.latestAvailableCommandsSig = '';
  }

  getSharedMcpLease(poolKey) {
    return this.sharedMcpLeases.get(poolKey) || null;
  }

  setSharedMcpLease(poolKey, lease) {
    const prev = this.sharedMcpLeases.get(poolKey);
    if (prev && prev !== lease) {
      try { prev.close?.(); } catch {}
    }
    if (lease) this.sharedMcpLeases.set(poolKey, lease);
    else this.sharedMcpLeases.delete(poolKey);
  }

  #closeLease(poolKey) {
    const lease = this.sharedMcpLeases.get(poolKey);
    if (lease) {
      this.sharedMcpLeases.delete(poolKey);
      try { lease.close?.(); } catch {}
    }
  }

  #clearIdleTimer(entry) {
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  #armIdleTimer(poolKey, entry) {
    this.#clearIdleTimer(entry);
    if (this.closing || entry.closed) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.usagePromise) {
        this.#armIdleTimer(poolKey, entry);
      } else if (!entry.activeTurnHandlers) {
        void this.closeThreadSession(poolKey);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  #touchEntry(poolKey, entry) {
    this.entries.delete(poolKey);
    this.entries.set(poolKey, entry);
  }

  async #evictOldestIdleIfNeeded() {
    while (this.entries.size >= this.maxSessions) {
      let victimKey = null;
      for (const [key, candidate] of this.entries.entries()) {
        if (!candidate.activeTurnHandlers && !candidate.usagePromise) {
          victimKey = key;
          break;
        }
      }
      if (!victimKey) break;
      await this.closeThreadSession(victimKey);
    }
  }

  async #buildSpawnSpec({
    binary,
    cwd,
    targetGemini,
    hostGemini,
    collectionScope,
    baseEnv,
    sandboxReadOnly,
    bypassPermissions,
    textOnly = false,
  }) {
    const cliArgs = ['acp', '--stdio', '--gemini-dir', targetGemini];
    if (textOnly) {
      cliArgs.unshift('--settings', JSON.stringify(AGY_TEXT_ONLY_SETTINGS));
      cliArgs.push('--include-default-customizations=false');
    }
    if (process.platform !== 'win32') cliArgs.push('--log-file', '/dev/stderr');
    if (sandboxReadOnly) cliArgs.push('--sandbox');
    // ACP permission callbacks are not delivered by AGY during autonomous
    // wakeups outside session/prompt. Match the already-authorized Full access
    // policy at the CLI boundary too; accept-edits alone still prompts for shell.
    if (bypassPermissions) cliArgs.push('--dangerously-skip-permissions');

    const env = { ...baseEnv };
    const runtimeLaunch = collectionScope?.client?.collectionRuntime?.launch;
    const collectionPaths = collectionScope?.client?.collectionPaths;
    if (runtimeLaunch?.command && Array.isArray(runtimeLaunch.args) && collectionPaths) {
      env.HOME = collectionPaths.home;
      const sepIndex = runtimeLaunch.args.indexOf('--');
      if (sepIndex >= 0) {
        const prefix = runtimeLaunch.args.slice(0, sepIndex);
        let hasGeminiBind = false;
        for (let i = 0; i < prefix.length - 2; i += 1) {
          if ((prefix[i] === '--ro-bind' || prefix[i] === '--bind') && prefix[i + 2] === targetGemini) {
            prefix[i] = '--bind';
            hasGeminiBind = true;
          }
        }
        const extraBinds = [];
        if (!hasGeminiBind && hostGemini && fs.existsSync(hostGemini)) {
          await mkdir(targetGemini, { recursive: true, mode: 0o700 }).catch(() => {});
          extraBinds.push('--bind', hostGemini, targetGemini);
        }
        const chdirIdx = prefix.indexOf('--chdir');
        if (chdirIdx >= 0 && chdirIdx + 1 < prefix.length) {
          prefix[chdirIdx + 1] = cwd;
          if (extraBinds.length) prefix.splice(chdirIdx, 0, ...extraBinds);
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

  #shouldSuppressWakeupReplayUpdate(entry, upd) {
    const guard = entry?.wakeupReplayGuard;
    if (!guard || !upd || typeof upd !== 'object') return false;
    const type = String(upd.sessionUpdate || '');
    if (['current_mode_update', 'config_option_update', 'session_info_update', 'available_commands_update'].includes(type)) {
      return false;
    }
    if (type === 'user_message_chunk') {
      entry.wakeupReplayGuard = null;
      return true;
    }
    const text = typeof upd.content === 'string'
      ? upd.content
      : (typeof upd.content?.text === 'string' ? upd.content.text : '');
    const clearIfDrained = () => {
      if (!guard.remainingThought && !guard.remainingMessage && guard.remainingToolNames.length === 0 && guard.seenReplayToolIds.size === 0) {
        entry.wakeupReplayGuard = null;
      }
    };
    if (type === 'agent_thought_chunk') {
      if (!text) return true;
      if (guard.remainingThought && guard.remainingThought.startsWith(text)) {
        guard.remainingThought = guard.remainingThought.slice(text.length);
        clearIfDrained();
        return true;
      }
      entry.wakeupReplayGuard = null;
      return false;
    }
    if (type === 'agent_message_chunk') {
      if (!text) return true;
      if (guard.remainingMessage && guard.remainingMessage.startsWith(text)) {
        guard.remainingMessage = guard.remainingMessage.slice(text.length);
        clearIfDrained();
        return true;
      }
      entry.wakeupReplayGuard = null;
      return false;
    }
    if (type === 'tool_call' || type === 'tool_call_update') {
      const tcId = String(upd.toolCallId || upd.id || '').trim();
      if (tcId && guard.seenReplayToolIds.has(tcId)) {
        const stLower = String(upd.status || '').toLowerCase();
        if (['completed', 'failed', 'error', 'cancelled'].includes(stLower)) {
          guard.seenReplayToolIds.delete(tcId);
          clearIfDrained();
        }
        return true;
      }
      const { rawName } = inferAgyAcpToolIdentity(upd);
      if (guard.remainingToolNames.length > 0 && rawName && guard.remainingToolNames[0] === rawName) {
        guard.remainingToolNames.shift();
        const stLower = String(upd.status || '').toLowerCase();
        if (tcId && !['completed', 'failed', 'error', 'cancelled'].includes(stLower)) {
          guard.seenReplayToolIds.add(tcId);
        } else {
          clearIfDrained();
        }
        return true;
      }
      entry.wakeupReplayGuard = null;
      return false;
    }
    if (type === 'usage_update') {
      if (guard.remainingThought || guard.remainingMessage || guard.remainingToolNames.length > 0) return true;
      entry.wakeupReplayGuard = null;
      return false;
    }
    entry.wakeupReplayGuard = null;
    return false;
  }

  async #spawnEntry(poolKey, {
    binary,
    cwd,
    targetGemini,
    hostGemini,
    collectionScope,
    baseEnv,
    sandboxReadOnly,
    bypassPermissions,
    textOnly = false,
    fingerprint,
  }) {
    await this.#evictOldestIdleIfNeeded();
    const { command, args, spawnEnv } = await this.#buildSpawnSpec({
      binary,
      cwd,
      targetGemini,
      hostGemini,
      collectionScope,
      baseEnv,
      sandboxReadOnly,
      bypassPermissions,
      textOnly,
    });

    const child = spawn(command, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv,
      detached: process.platform !== 'win32',
    });
    if (process.platform !== 'win32') ownedProcessGroups.add(child);

    let rpcSeq = 0;
    const pendingRpc = new Map();
    const entry = {
      poolKey,
      fingerprint,
      targetGemini,
      child,
      closed: false,
      agentCapabilities: null,
      agentInfo: null,
      agySessionId: '',
      modes: null,
      currentModeId: 'default',
      configOptions: [],
      mcpSpecFingerprint: '',
      systemPromptAppend: '',
      additionalDirectories: [],
      inPromptRpc: false,
      inReactiveHold: false,
      promptEpoch: 0,
      wakeupReplayGuard: null,
      activeTurnHandlers: null,
      cancelFallbackTimer: null,
      idleTimer: null,
      stderrTail: '',
      exitOutcome: null,
      sendRpc: null,
      sendNotification: null,
      resetTurnStderr: () => { entry.stderrTail = ''; },
      closePromise: null,
    };

    const rejectPending = (err) => {
      for (const pending of pendingRpc.values()) pending.reject(err);
      pendingRpc.clear();
    };
    const writeLine = (payload) => {
      if (entry.closed || !child.stdin || child.stdin.destroyed || child.exitCode !== null || child.signalCode !== null) {
        return false;
      }
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
        return true;
      } catch {
        return false;
      }
    };

    child.stdin.on('error', rejectPending);

    entry.sendNotification = (method, params = {}) => writeLine({ jsonrpc: '2.0', method, params });

    entry.sendRpc = (method, params = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, onWrite = null } = {}) => new Promise((resolve, reject) => {
      if (entry.closed || child.exitCode !== null || child.signalCode !== null) {
        reject(new Error(`Antigravity ACP process already exited before ${method}`));
        return;
      }
      rpcSeq += 1;
      const id = rpcSeq;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            pendingRpc.delete(id);
            reject(Object.assign(new Error(`Antigravity ACP RPC ${method} timed out after ${timeoutMs}ms`), {
              code: method === 'initialize' ? 'AGY_ACP_INITIALIZE_TIMEOUT' : 'AGY_ACP_RPC_TIMEOUT',
            }));
          }, timeoutMs)
        : null;
      timer?.unref?.();
      pendingRpc.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      if (!writeLine({ jsonrpc: '2.0', id, method, params })) {
        pendingRpc.get(id)?.reject(new Error(`Failed to write ACP JSON-RPC request ${method}`));
        pendingRpc.delete(id);
      } else {
        onWrite?.();
      }
    });

    const handleServerRequest = async (msg) => {
      const rpcId = msg.id;
      const method = String(msg.method || '');
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      entry.activeTurnHandlers?.onActivity?.('server_request');
      const handler = entry.activeTurnHandlers?.onServerRequest;
      if (typeof handler === 'function') {
        try {
          const result = await handler(method, params);
          writeLine({ jsonrpc: '2.0', id: rpcId, result: result ?? {} });
          return;
        } catch (error) {
          writeLine({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message: error?.message || String(error) } });
          return;
        }
      }
      if (method === 'session/request_permission') {
        writeLine({ jsonrpc: '2.0', id: rpcId, result: { outcome: { outcome: 'cancelled' } } });
      } else if (method === 'elicitation/create') {
        writeLine({ jsonrpc: '2.0', id: rpcId, result: { action: 'cancel' } });
      } else {
        writeLine({ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Unsupported ACP server request: ${method}` } });
      }
    };

    const handleNotification = (msg) => {
      const method = String(msg.method || '');
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      if (method === 'session/update') {
        const upd = params.update && typeof params.update === 'object' ? params.update : null;
        if (entry.usageChunks && params.sessionId === entry.agySessionId && upd?.sessionUpdate === 'agent_message_chunk') {
          if (upd.content?.type === 'text' && !upd.messageId) entry.usageChunks.push(upd.content.text);
          return;
        }
        if (upd?.sessionUpdate === 'current_mode_update' && typeof upd.currentModeId === 'string') {
          entry.currentModeId = upd.currentModeId;
        } else if (upd?.sessionUpdate === 'config_option_update' && Array.isArray(upd.configOptions)) {
          entry.configOptions = upd.configOptions;
          const modeCfg = upd.configOptions.find((opt) => opt && (opt.id === 'mode' || opt.category === 'mode'));
          if (modeCfg?.currentValue) entry.currentModeId = String(modeCfg.currentValue);
        } else if (upd?.sessionUpdate === 'available_commands_update' && Array.isArray(upd.availableCommands)) {
          const normalized = normalizeAgyAvailableCommands(upd.availableCommands);
          entry.availableCommands = normalized;
          entry.commandsArrived?.();
          if (normalized.length > 0) {
            const sig = JSON.stringify(normalized);
            if (sig !== this.latestAvailableCommandsSig) {
              this.latestAvailableCommandsSig = sig;
              this.latestAvailableCommands = normalized;
              try {
                this.onAvailableCommands?.(this.getAvailableCommands(), {
                  poolKey,
                  agySessionId: entry.agySessionId || '',
                });
              } catch {}
            }
          }
        }
        // Only deliver updates to the UI/turn handler while a prompt turn is active.
        // Historical notifications replayed during session/resume happen while
        // activeTurnHandlers is null and must not duplicate prior turns.
        // When prior autonomous reactive steps were already streamed from the
        // transcript, suppress only exact matching catch-up replay chunks.
        if (entry.activeTurnHandlers && upd) {
          if (
            entry.inReactiveHold
            && !entry.inPromptRpc
            && ['agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update'].includes(String(upd.sessionUpdate || ''))
          ) {
            entry.activeTurnHandlers.onReactiveContentUpdate?.(upd);
          }
          entry.activeTurnHandlers.onActivity?.(upd.sessionUpdate || 'session_update');
          if (entry.inPromptRpc && this.#shouldSuppressWakeupReplayUpdate(entry, upd)) {
            return;
          }
          entry.activeTurnHandlers.onSessionUpdate?.(upd, params);
        }
      }
    };

    const handleRpcLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id !== undefined && msg.method !== undefined) {
        void handleServerRequest(msg);
        return;
      }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const pending = pendingRpc.get(msg.id);
        if (pending) {
          pendingRpc.delete(msg.id);
          entry.activeTurnHandlers?.onActivity?.('rpc_result');
          if (msg.error) {
            pending.reject(Object.assign(
              new Error(msg.error.message || JSON.stringify(msg.error)),
              { rpcCode: msg.error.code, rpcData: msg.error.data },
            ));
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

    let stdoutBuffer = '';
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk) => {
      entry.activeTurnHandlers?.onActivity?.('stdout');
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
      entry.activeTurnHandlers?.onActivity?.('stderr');
      entry.stderrTail = (entry.stderrTail + chunk.toString('utf8')).slice(-16384);
    });

    entry.closePromise = new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        entry.exitOutcome = outcome;
        entry.closed = true;
        this.#clearIdleTimer(entry);
        if (entry.cancelFallbackTimer) {
          clearTimeout(entry.cancelFallbackTimer);
          entry.cancelFallbackTimer = null;
        }
        stdoutBuffer += decoder.end();
        if (stdoutBuffer.trim()) handleRpcLine(stdoutBuffer);
        if (this.entries.get(poolKey) === entry) {
          this.entries.delete(poolKey);
        }
        const err = Object.assign(
          new Error(`Antigravity ACP process exited (${outcome.signal ? `signal ${outcome.signal}` : `code ${outcome.code}`})`),
          { exitCode: outcome.code, exitSignal: outcome.signal || null },
        );
        rejectPending(err);
        resolve(outcome);
      };
      child.once('error', (err) => finish({ code: 1, signal: null, error: err }));
      child.once('close', (code, signal) => finish({ code, signal }));
    });
    void entry.closePromise.catch(() => {});

    this.entries.set(poolKey, entry);

    const initTimeoutMs = Number(this.env.CWEB_AGY_ACP_INIT_TIMEOUT_MS) || DEFAULT_INITIALIZE_TIMEOUT_MS;
    try {
      const initRes = await entry.sendRpc('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'codex-app-server-web', version: '0.4.0' },
        clientCapabilities: { elicitation: { form: {} } },
      }, { timeoutMs: initTimeoutMs });
      entry.agentCapabilities = initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
        ? initRes.agentCapabilities
        : null;
      entry.agentInfo = initRes?.agentInfo && typeof initRes.agentInfo === 'object'
        ? initRes.agentInfo
        : null;
    } catch (error) {
      await this.evictAndKill(poolKey, { preserveLease: true });
      throw error;
    }

    return entry;
  }

  /**
   * Ensure a warm initialized `agy acp` session is open for this thread, configured
   * with the requested MCP servers, additionalDirectories, mode, model, and thought_level.
   */
  async ensureTurnSession({
    poolKey,
    binary,
    cwd,
    stateDir,
    hostGemini,
    collectionScope = null,
    baseEnv = {},
    sharedMcpEnv = null,
    desiredSessionId = '',
    rawModel,
    effort = '',
    mode = null,
    autonomous = false,
    sandboxReadOnly = false,
    systemPromptAppend = '',
    imageFiles = [],
    attachedFiles = null,
    textOnly = false,
  }) {
    if (textOnly) {
      if (!desiredSessionId) throw new Error('Missing session for final answer recovery');
      autonomous = false;
      sandboxReadOnly = true;
      sharedMcpEnv = null;
      mode = null;
    }
    const resolvedCwd = path.resolve(String(cwd || process.cwd()));
    const targetGemini = collectionScope?.client?.collectionPaths?.geminiHome || hostGemini;
    const isSandboxed = Boolean(collectionScope?.client?.collectionRuntime?.launch?.command);
    const bypassPermissions = Boolean(autonomous && !sandboxReadOnly);
    baseEnv = agyCompactionEnv(baseEnv, this.getContextPolicy());
    const fingerprint = JSON.stringify([
      baseEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE || null,
      ...(textOnly ? ['text-only'] : []),
      binary,
      resolvedCwd,
      targetGemini,
      Boolean(sandboxReadOnly),
      bypassPermissions,
      Boolean(isSandboxed),
      collectionScope?.client?.collectionRuntime?.launch?.args || null,
    ]);

    let entry = this.entries.get(poolKey);
    if (entry?.usagePromise) {
      await entry.usagePromise;
      entry = this.entries.get(poolKey);
    }
    if (entry) entry.ready = false;
    const candidateResumeId = String(desiredSessionId || entry?.agySessionId || '').trim();
    if (candidateResumeId && !this.sanitizedSessionIds.has(candidateResumeId)) {
      const healRes = await sanitizeAgyConversationMedia(candidateResumeId, {
        geminiHomes: [hostGemini, targetGemini],
      }).catch(() => ({ modifiedSteps: 0 }));
      this.sanitizedSessionIds.add(candidateResumeId);
      if (healRes?.modifiedSteps > 0 && entry && entry.agySessionId === candidateResumeId) {
        await this.evictAndKill(poolKey, { preserveLease: true });
        entry = null;
      }
    }
    if (
      entry
      && (entry.closed || entry.child.exitCode !== null || entry.child.signalCode !== null || entry.fingerprint !== fingerprint)
    ) {
      await this.evictAndKill(poolKey, { preserveLease: true });
      entry = null;
    }

    if (!entry) {
      entry = await this.#spawnEntry(poolKey, {
        binary,
        cwd: resolvedCwd,
        targetGemini,
        hostGemini,
        collectionScope,
        baseEnv,
        sandboxReadOnly,
        bypassPermissions,
        textOnly,
        fingerprint,
      });
    } else {
      this.#clearIdleTimer(entry);
      this.#touchEntry(poolKey, entry);
      entry.resetTurnStderr();
    }

    const mcpServers = buildAgySharedMcpAcpServers(sharedMcpEnv, entry.agentCapabilities);
    const nextMcpFingerprint = JSON.stringify(mcpServers);
    const nextAddDirs = textOnly ? [] : buildAdditionalDirectories({ cwd: resolvedCwd, stateDir, imageFiles, attachedFiles, isSandboxed });
    const nextAppend = String(systemPromptAppend || '').trim();
    const metaAppend = nextAppend ? { _meta: { antigravity: { systemPrompt: { append: nextAppend } } } } : {};

    const rpcTimeoutMs = Number(this.env.CWEB_AGY_ACP_RPC_TIMEOUT_MS) || DEFAULT_RPC_TIMEOUT_MS;
    const applySessionResult = (res, fallbackSid = '') => {
      entry.lastUsage = null;
      entry.agySessionId = String(res?.sessionId || fallbackSid || entry.agySessionId || '');
      entry.wakeupReplayGuard = null;
      entry.modes = res?.modes || entry.modes;
      const modeCfg = Array.isArray(res?.configOptions)
        ? res.configOptions.find((opt) => opt && (opt.id === 'mode' || opt.category === 'mode'))
        : null;
      entry.currentModeId = res?.modes?.currentModeId
        ? String(res.modes.currentModeId)
        : (modeCfg?.currentValue ? String(modeCfg.currentValue) : '');
      if (Array.isArray(res?.configOptions)) entry.configOptions = res.configOptions;
      entry.mcpSpecFingerprint = nextMcpFingerprint;
      entry.systemPromptAppend = nextAppend;
      entry.additionalDirectories = nextAddDirs;
    };

    const wantsSessionReload = Boolean(entry.agySessionId) && (
      (desiredSessionId && entry.agySessionId !== desiredSessionId)
      || entry.mcpSpecFingerprint !== nextMcpFingerprint
      || entry.systemPromptAppend !== nextAppend
      || nextAddDirs.some((d) => !entry.additionalDirectories.includes(d))
    );

    const openSessionWithFallback = async (resumeId, addDirs) => {
      try {
        const res = await entry.sendRpc('session/resume', {
          sessionId: resumeId,
          cwd: resolvedCwd,
          mcpServers,
          ...(addDirs.length ? { additionalDirectories: addDirs } : {}),
          ...metaAppend,
        }, { timeoutMs: rpcTimeoutMs });
        if (textOnly && res?.sessionId && res.sessionId !== resumeId) throw new Error('AGY resumed a different session');
        applySessionResult(res, resumeId);
        entry.sessionResetFromMissing = false;
        entry.replacedMissingSessionId = '';
      } catch (error) {
        if (textOnly || !isAgySessionNotFoundError(error)) throw error;
        // AGY CLI 1.5.20 rejects missing or non-CLI sessions upfront on session/resume with JSON-RPC -32002.
        // Fall back to a fresh session so the bridge can re-hydrate context from its ledger without failing the turn.
        const res = await entry.sendRpc('session/new', {
          cwd: resolvedCwd,
          mcpServers,
          ...(addDirs.length ? { additionalDirectories: addDirs } : {}),
          ...metaAppend,
        }, { timeoutMs: rpcTimeoutMs });
        applySessionResult(res);
        entry.sessionResetFromMissing = true;
        entry.replacedMissingSessionId = String(resumeId || '');
      }
    };

    let effectiveAddDirs = nextAddDirs;
    if (wantsSessionReload) {
      const resumeId = desiredSessionId || entry.agySessionId;
      await entry.sendRpc('session/close', { sessionId: entry.agySessionId }, { timeoutMs: rpcTimeoutMs }).catch(() => {});
      entry.agySessionId = '';
      effectiveAddDirs = [...new Set([...entry.additionalDirectories, ...nextAddDirs])].sort();
      await openSessionWithFallback(resumeId, effectiveAddDirs);
    } else if (!entry.agySessionId) {
      if (desiredSessionId) {
        await openSessionWithFallback(desiredSessionId, nextAddDirs);
      } else {
        const res = await entry.sendRpc('session/new', {
          cwd: resolvedCwd,
          mcpServers,
          ...(nextAddDirs.length ? { additionalDirectories: nextAddDirs } : {}),
          ...metaAppend,
        }, { timeoutMs: rpcTimeoutMs });
        applySessionResult(res);
        entry.sessionResetFromMissing = false;
        entry.replacedMissingSessionId = '';
      }
    } else {
      effectiveAddDirs = [...new Set([...entry.additionalDirectories, ...nextAddDirs])].sort();
      entry.sessionResetFromMissing = false;
      entry.replacedMissingSessionId = '';
    }

    const applyModeAndConfigOptions = async () => {
      const targetModeId = resolveAgyModeId(entry.modes, entry.configOptions, { mode, autonomous, sandboxReadOnly });
      if (targetModeId && entry.currentModeId !== targetModeId) {
        await entry.sendRpc('session/set_mode', { sessionId: entry.agySessionId, modeId: targetModeId }, { timeoutMs: rpcTimeoutMs });
        entry.currentModeId = targetModeId;
      }

      const currentModelVal = entry.configOptions.find((o) => o?.id === 'model')?.currentValue || '';
      const resolvedModelVal = resolveAgyConfigValue(entry.configOptions, 'model', rawModel);
      if (resolvedModelVal && resolvedModelVal !== currentModelVal) {
        const modelRes = await entry.sendRpc('session/set_config_option', {
          sessionId: entry.agySessionId,
          configId: 'model',
          value: resolvedModelVal,
        }, { timeoutMs: rpcTimeoutMs });
        if (Array.isArray(modelRes?.configOptions)) entry.configOptions = modelRes.configOptions;
      }

      if (effort) {
        const thoughtEntry = entry.configOptions.find((o) => o?.id === 'thought_level');
        const currentThoughtVal = thoughtEntry?.currentValue || '';
        const resolvedThoughtVal = resolveAgyConfigValue(entry.configOptions, 'thought_level', String(effort).toLowerCase());
        if (resolvedThoughtVal && resolvedThoughtVal !== currentThoughtVal) {
          const thoughtRes = await entry.sendRpc('session/set_config_option', {
            sessionId: entry.agySessionId,
            configId: 'thought_level',
            value: resolvedThoughtVal,
          }, { timeoutMs: rpcTimeoutMs });
          if (Array.isArray(thoughtRes?.configOptions)) entry.configOptions = thoughtRes.configOptions;
        }
      }

      // Re-check mode option in case session config updates reset the active mode.
      const postModeCfg = entry.configOptions.find((o) => o && (o.id === 'mode' || o.category === 'mode'));
      const observedModeId = postModeCfg?.currentValue ? String(postModeCfg.currentValue) : entry.currentModeId;
      if (targetModeId && observedModeId && observedModeId !== targetModeId) {
        await entry.sendRpc('session/set_mode', { sessionId: entry.agySessionId, modeId: targetModeId }, { timeoutMs: rpcTimeoutMs });
        entry.currentModeId = targetModeId;
      }
    };

    try {
      await applyModeAndConfigOptions();
    } catch (error) {
      if (textOnly || !isAgySessionNotFoundError(error) || entry.sessionResetFromMissing) throw error;
      // AGY CLI 1.5.23 returns JSON-RPC -32002 (resource not found) on session/set_mode
      // and session/set_config_option when a cached warm session disappeared from disk.
      // Recover once by opening a fresh session so the bridge re-hydrates ledger context.
      const missingSid = String(entry.agySessionId || desiredSessionId || '');
      const res = await entry.sendRpc('session/new', {
        cwd: resolvedCwd,
        mcpServers,
        ...(effectiveAddDirs.length ? { additionalDirectories: effectiveAddDirs } : {}),
        ...metaAppend,
      }, { timeoutMs: rpcTimeoutMs });
      applySessionResult(res);
      entry.sessionResetFromMissing = true;
      entry.replacedMissingSessionId = missingSid;
      await applyModeAndConfigOptions();
    }

    entry.ready = true;
    return entry;
  }

  /**
   * Fork an existing persisted AGY session into a brand-new independent ACP session
   * using the official AGY 1.5.23+ `session/fork` RPC (advertised via `sessionCapabilities.fork`).
   */
  async forkSession({
    poolKey,
    binary,
    cwd,
    stateDir,
    hostGemini,
    collectionScope = null,
    baseEnv = {},
    sharedMcpEnv = null,
    sourceSessionId = '',
    messageId = null,
    autonomous = false,
    sandboxReadOnly = false,
    systemPromptAppend = '',
  }) {
    const srcSid = String(sourceSessionId || '').trim();
    if (!srcSid) {
      throw Object.assign(new Error('缺少源 Antigravity 会话 ID，无法创建分支。'), {
        code: 'AGY_SESSION_NOT_FOUND',
        status: 409,
      });
    }
    const resolvedCwd = path.resolve(String(cwd || process.cwd()));
    const targetGemini = collectionScope?.client?.collectionPaths?.geminiHome || hostGemini;
    const isSandboxed = Boolean(collectionScope?.client?.collectionRuntime?.launch?.command);
    const bypassPermissions = Boolean(autonomous && !sandboxReadOnly);
    baseEnv = agyCompactionEnv(baseEnv, this.getContextPolicy());
    const fingerprint = JSON.stringify([
      baseEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE || null,
      binary,
      resolvedCwd,
      targetGemini,
      Boolean(sandboxReadOnly),
      bypassPermissions,
      Boolean(isSandboxed),
      collectionScope?.client?.collectionRuntime?.launch?.args || null,
    ]);

    if (this.entries.get(poolKey)?.agySessionId === srcSid) {
      throw Object.assign(new Error('分支不能复用源会话。'), { status: 409, code: 'AGY_ACP_FORK_FAILED' });
    }
    if (this.entries.has(poolKey)) {
      await this.evictAndKill(poolKey, { preserveLease: true });
    }

    const entry = await this.#spawnEntry(poolKey, {
      binary,
      cwd: resolvedCwd,
      targetGemini,
      hostGemini,
      collectionScope,
      baseEnv,
      sandboxReadOnly,
      bypassPermissions,
      fingerprint,
    });

    const rpcTimeoutMs = Number(this.env.CWEB_AGY_ACP_RPC_TIMEOUT_MS) || DEFAULT_RPC_TIMEOUT_MS;
    try {
      if (!agyCapabilitiesSupportFork(entry.agentCapabilities)) {
        throw Object.assign(new Error('当前 Antigravity CLI 版本不支持 ACP session/fork，无法创建分支，原始记录未改动。'), {
          code: 'AGY_ACP_FORK_UNSUPPORTED',
          status: 409,
        });
      }

      const mcpServers = buildAgySharedMcpAcpServers(sharedMcpEnv, entry.agentCapabilities);
      const nextAddDirs = buildAdditionalDirectories({ cwd: resolvedCwd, stateDir, isSandboxed });
      const nextAppend = String(systemPromptAppend || '').trim();
      const meta = nextAppend ? { antigravity: { systemPrompt: { append: nextAppend } } } : {};
      if (messageId != null) {
        if (!supportsAgyTurnFork(entry.agentInfo?.version) || typeof messageId !== 'string' || !messageId.trim()) {
          throw Object.assign(new Error('当前 Antigravity CLI 无法确认按轮分支支持，需要 v1.5.28 或更高版本。源会话未改动。'), {
            code: 'AGY_ACP_FORK_UNSUPPORTED', status: 409,
          });
        }
        meta.jetbrains = { air: { fork: { messageId } } };
      }

      const res = await entry.sendRpc('session/fork', {
        sessionId: srcSid,
        cwd: resolvedCwd,
        mcpServers,
        ...(nextAddDirs.length ? { additionalDirectories: nextAddDirs } : {}),
        ...(Object.keys(meta).length ? { _meta: meta } : {}),
      }, { timeoutMs: rpcTimeoutMs });

      const forkedSessionId = String(res?.sessionId || '').trim();
      if (!forkedSessionId || forkedSessionId === srcSid) {
        throw Object.assign(new Error('Antigravity ACP session/fork 未返回新会话 ID。'), {
          code: 'AGY_ACP_FORK_FAILED',
          status: 502,
        });
      }

      entry.agySessionId = forkedSessionId;
      // The first commands update may be delivered just AFTER the fork result.
      if (!entry.availableCommands && supportsAgyTurnFork(entry.agentInfo?.version)) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 750);
          entry.commandsArrived = () => { clearTimeout(timer); resolve(); };
        });
        entry.commandsArrived = null;
      }
      entry.ready = true;
      entry.wakeupReplayGuard = null;
      entry.modes = res?.modes || entry.modes;
      const modeCfg = Array.isArray(res?.configOptions)
        ? res.configOptions.find((opt) => opt && (opt.id === 'mode' || opt.category === 'mode'))
        : null;
      entry.currentModeId = res?.modes?.currentModeId
        ? String(res.modes.currentModeId)
        : (modeCfg?.currentValue ? String(modeCfg.currentValue) : 'default');
      if (Array.isArray(res?.configOptions)) entry.configOptions = res.configOptions;
      entry.mcpSpecFingerprint = JSON.stringify(mcpServers);
      entry.systemPromptAppend = nextAppend;
      entry.additionalDirectories = nextAddDirs;
      entry.sessionResetFromMissing = false;
      entry.replacedMissingSessionId = '';
      this.#armIdleTimer(poolKey, entry);

      return {
        sessionId: forkedSessionId,
        modes: entry.modes,
        configOptions: entry.configOptions,
      };
    } catch (error) {
      await this.evictAndKill(poolKey, { preserveLease: true });
      if (error?.code === 'AGY_ACP_FORK_UNSUPPORTED' || error?.code === 'AGY_ACP_FORK_FAILED') throw error;
      if (messageId != null && Number(error?.rpcCode) === -32602) {
        throw Object.assign(new Error('Antigravity 拒绝了该轮的消息 ID，可能已压缩或版本不支持按轮分支。源会话未改动。'), {
          code: 'AGY_ACP_FORK_UNSUPPORTED', status: 409,
        });
      }
      if (Number(error?.rpcCode) === -32601) {
        throw Object.assign(new Error('当前 Antigravity CLI 不支持 ACP session/fork，无法创建分支，原始记录未改动。'), {
          code: 'AGY_ACP_FORK_UNSUPPORTED',
          status: 409,
          cause: error,
        });
      }
      if (isAgySessionNotFoundError(error)) {
        throw Object.assign(new Error('源 Antigravity 会话记录不存在，无法创建分支，原始记录未改动。'), {
          code: 'AGY_SESSION_NOT_FOUND',
          status: 409,
          cause: error,
        });
      }
      throw error;
    }
  }

  // /usage is a local slash command only when advertised by THIS worker.
  // Keep it out of the turn stream, approval callbacks and conversation history.
  async readUsage(poolKey, sessionId) {
    const entry = this.entries.get(poolKey);
    if (!entry?.ready || entry.closed || !entry.agySessionId || (sessionId && entry.agySessionId !== sessionId)
      || entry.activeTurnHandlers || entry.inPromptRpc || entry.inReactiveHold
      || !entry.availableCommands?.some(c => c.name === 'usage')) return null;
    if (entry.usagePromise) return entry.usagePromise;
    entry.usageChunks = [];
    entry.usagePromise = (async () => {
      try {
        const result = await entry.sendRpc('session/prompt', {
          sessionId: entry.agySessionId, prompt: [{ type: 'text', text: '/usage' }],
        }, { timeoutMs: 3000 });
        if (result?.stopReason !== 'end_turn' || result.usage?.totalTokens > 0 || entry.closed) return null;
        const usage = parseAgyAcpUsage(entry.usageChunks.join(''));
        if (usage) entry.lastUsage = { ...usage, sessionId: entry.agySessionId };
        return usage;
      } catch (error) {
        // Do not let a late reply enter the next user prompt.
        if (error?.code === 'AGY_ACP_RPC_TIMEOUT' && this.entries.get(poolKey) === entry) {
          await this.evictAndKill(poolKey, { preserveLease: true });
        }
        return null;
      } finally {
        entry.usageChunks = null;
        entry.usagePromise = null;
      }
    })();
    return entry.usagePromise;
  }

  /** Execute one `session/prompt` turn on the warm session while streaming updates & interactive RPCs. */
  async runPrompt(poolKey, { promptBlocks, onSessionUpdate, onServerRequest, onActivity, onWrite = null, timeoutMs = 0 }) {
    const entry = this.entries.get(poolKey);
    if (entry?.usagePromise) await entry.usagePromise;
    if (!entry || entry.closed) throw new Error('Antigravity ACP session is unavailable');
    entry.lastUsage = null;
    this.#clearIdleTimer(entry);
    if (entry.cancelFallbackTimer) {
      clearTimeout(entry.cancelFallbackTimer);
      entry.cancelFallbackTimer = null;
    }
    entry.promptEpoch += 1;
    const promptEpoch = entry.promptEpoch;
    entry.inPromptRpc = true;
    entry.activeTurnHandlers = { onSessionUpdate, onServerRequest, onActivity };
    try {
      return await entry.sendRpc('session/prompt', {
        sessionId: entry.agySessionId,
        prompt: promptBlocks,
      }, { timeoutMs, onWrite });
    } finally {
      if (entry.cancelFallbackTimer && entry.promptEpoch === promptEpoch) {
        clearTimeout(entry.cancelFallbackTimer);
        entry.cancelFallbackTimer = null;
      }
      entry.inPromptRpc = false;
      entry.wakeupReplayGuard = null;
      entry.activeTurnHandlers = null;
      if (!entry.inReactiveHold) {
        this.#armIdleTimer(poolKey, entry);
      }
    }
  }

  /** Hold the warm ACP session open for reactive wakeups and interactive RPCs between prompts. */
  holdReactiveWait(poolKey, { onServerRequest = null, onActivity = null } = {}) {
    const entry = this.entries.get(poolKey);
    if (!entry || entry.closed) return null;
    this.#clearIdleTimer(entry);
    entry.inReactiveHold = true;
    let sawOutOfTurnContentUpdate = false;
    const bufferedWakeup = {
      remainingThought: '',
      remainingMessage: '',
      remainingToolNames: [],
      seenReplayToolIds: new Set(),
    };
    entry.activeTurnHandlers = {
      onSessionUpdate: null,
      onServerRequest,
      onActivity,
      onReactiveContentUpdate: () => {
        sawOutOfTurnContentUpdate = true;
        entry.wakeupReplayGuard = null;
      },
    };
    let released = false;
    return {
      markStreamedAutonomousSteps: (stepSummary = null) => {
        if (entry.closed) return;
        if (stepSummary && typeof stepSummary === 'object') {
          if (typeof stepSummary.thought === 'string' && stepSummary.thought) {
            bufferedWakeup.remainingThought += stepSummary.thought;
          }
          if (typeof stepSummary.message === 'string' && stepSummary.message) {
            bufferedWakeup.remainingMessage += stepSummary.message;
          }
          if (Array.isArray(stepSummary.toolNames)) {
            for (const name of stepSummary.toolNames) {
              if (typeof name === 'string' && name.trim()) bufferedWakeup.remainingToolNames.push(name.trim());
            }
          }
        }
        entry.wakeupReplayGuard = sawOutOfTurnContentUpdate ? null : bufferedWakeup;
      },
      release: () => {
        if (released) return;
        released = true;
        entry.inReactiveHold = false;
        if (entry.activeTurnHandlers && !entry.inPromptRpc) {
          entry.activeTurnHandlers = null;
        }
        if (!entry.closed && !entry.inPromptRpc) {
          this.#armIdleTimer(poolKey, entry);
        }
      },
    };
  }

  /** Close the active ACP session inside a warm worker without tearing down the process or MCP lease. */
  async resetSessionKeepWorker(poolKey) {
    const entry = this.entries.get(poolKey);
    if (!entry || entry.closed) return false;
    if (entry.cancelFallbackTimer) {
      clearTimeout(entry.cancelFallbackTimer);
      entry.cancelFallbackTimer = null;
    }
    entry.inReactiveHold = false;
    const sid = entry.agySessionId;
    entry.agySessionId = '';
    entry.wakeupReplayGuard = null;
    if (sid && entry.child.exitCode === null && entry.child.signalCode === null) {
      try {
        await entry.sendRpc('session/close', { sessionId: sid }, { timeoutMs: 2_000 });
      } catch {
        await this.evictAndKill(poolKey, { preserveLease: true });
        return false;
      }
    }
    return true;
  }

  /** Send non-destructive `session/cancel` to stop the current prompt without killing the warm worker. */
  cancelActivePrompt(poolKey, { graceMs = 4_000 } = {}) {
    const entry = this.entries.get(poolKey);
    if (!entry || entry.closed || !entry.agySessionId) return false;
    const targetEpoch = entry.promptEpoch;
    if (entry.cancelFallbackTimer) {
      clearTimeout(entry.cancelFallbackTimer);
      entry.cancelFallbackTimer = null;
    }
    const sent = entry.sendNotification('session/cancel', { sessionId: entry.agySessionId });
    if (entry.inPromptRpc) {
      entry.cancelFallbackTimer = setTimeout(() => {
        entry.cancelFallbackTimer = null;
        if (entry.inPromptRpc && entry.promptEpoch === targetEpoch) {
          void this.evictAndKill(poolKey, { preserveLease: true });
        }
      }, graceMs);
      entry.cancelFallbackTimer.unref?.();
    }
    return sent;
  }

  async evictAndKill(poolKey, { preserveLease = false } = {}) {
    const entry = this.entries.get(poolKey);
    if (!preserveLease) this.#closeLease(poolKey);
    if (!entry) return;
    this.entries.delete(poolKey);
    this.#clearIdleTimer(entry);
    if (entry.cancelFallbackTimer) {
      clearTimeout(entry.cancelFallbackTimer);
      entry.cancelFallbackTimer = null;
    }
    entry.closed = true;
    const reapTimer = terminateChildProcessTree(entry.child, { graceMs: 1200 });
    await Promise.race([
      entry.closePromise,
      new Promise((resolve) => { const t = setTimeout(resolve, 1500); t.unref?.(); }),
    ]);
    clearTimeout(reapTimer);
  }

  async closeThreadSession(poolKey) {
    const entry = this.entries.get(poolKey);
    this.#closeLease(poolKey);
    if (!entry) return;
    this.#clearIdleTimer(entry);
    if (entry.agySessionId && !entry.closed && entry.child.exitCode === null && entry.child.signalCode === null) {
      await entry.sendRpc('session/close', { sessionId: entry.agySessionId }, { timeoutMs: 2_000 }).catch(() => {});
    }
    await this.evictAndKill(poolKey, { preserveLease: true });
  }

  async closeSessionByAgyId(agySessionId) {
    const target = String(agySessionId || '').trim();
    if (!target) return;
    const matches = [];
    for (const [key, entry] of this.entries.entries()) {
      if (entry.agySessionId === target) matches.push(key);
    }
    for (const key of matches) {
      await this.closeThreadSession(key);
    }
  }

  /**
   * Invoke the official ACP `logout` RPC on a transient worker after closing all warm pool sessions,
   * ensuring cached AGY account metadata and credential scopes are cleared alongside OAuth tokens.
   */
  async logout({
    binary,
    cwd = process.cwd(),
    hostGemini,
    baseEnv = {},
    timeoutMs = 8_000,
  } = {}) {
    await this.closeAll({ shuttingDown: false });
    if (!binary) return { ok: false, usedRpc: false };

    const effectiveTimeout = Math.max(1_000, Number(timeoutMs) || 8_000);
    const resolvedCwd = path.resolve(String(cwd || process.cwd()));
    const cliArgs = ['acp', '--stdio'];
    if (hostGemini) cliArgs.push('--gemini-dir', path.resolve(String(hostGemini)));
    if (process.platform !== 'win32') cliArgs.push('--log-file', '/dev/stderr');

    let child;
    try {
      child = spawn(binary, cliArgs, {
        cwd: resolvedCwd,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...baseEnv },
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      return { ok: false, usedRpc: false, error: error?.message || String(error) };
    }
    if (process.platform !== 'win32') ownedProcessGroups.add(child);

    return await new Promise((resolve) => {
      let settled = false;
      let stdoutBuf = '';
      const decoder = new StringDecoder('utf8');
      let reapTimer = null;
      let closeWaitResolved = false;
      let resolveCloseWait = null;
      const closeWait = new Promise((r) => { resolveCloseWait = r; });
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        try { child.stdin?.end(); } catch {}
        reapTimer = terminateChildProcessTree(child, { graceMs: 400 });
        Promise.race([
          closeWait,
          new Promise((r) => { const t = setTimeout(r, 600); t.unref?.(); }),
        ]).finally(() => {
          if (reapTimer) { clearTimeout(reapTimer); reapTimer = null; }
          resolve(result);
        });
      };
      const overallTimer = setTimeout(() => {
        done({ ok: false, usedRpc: false, error: 'Antigravity ACP logout timed out' });
      }, effectiveTimeout);
      overallTimer.unref?.();

      const writeObj = (obj) => {
        try {
          child.stdin.write(`${JSON.stringify(obj)}\n`);
          return true;
        } catch {
          return false;
        }
      };

      child.on('error', (error) => {
        if (!closeWaitResolved) { closeWaitResolved = true; resolveCloseWait?.(); }
        done({ ok: false, usedRpc: false, error: error?.message || String(error) });
      });
      child.on('close', () => {
        if (!closeWaitResolved) { closeWaitResolved = true; resolveCloseWait?.(); }
        if (reapTimer) { clearTimeout(reapTimer); reapTimer = null; }
        done({ ok: false, usedRpc: false, error: 'Antigravity ACP exited before logout completed' });
      });

      child.stdout.on('data', (chunk) => {
        stdoutBuf += decoder.write(chunk);
        for (;;) {
          const nl = stdoutBuf.indexOf('\n');
          if (nl < 0) break;
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id === 1) {
            if (msg.error) {
              done({ ok: false, usedRpc: false, error: msg.error.message || 'initialize failed' });
              return;
            }
            const caps = msg.result?.agentCapabilities;
            if (caps && typeof caps === 'object' && !agyCapabilitiesSupportLogout(caps)) {
              done({ ok: false, usedRpc: false, unsupported: true });
              return;
            }
            if (!writeObj({ jsonrpc: '2.0', id: 2, method: 'logout', params: {} })) {
              done({ ok: false, usedRpc: false, error: 'Failed to write logout request' });
              return;
            }
          } else if (msg.id === 2) {
            if (msg.error) {
              done({ ok: false, usedRpc: false, error: msg.error.message || 'logout failed' });
            } else {
              done({ ok: true, usedRpc: true });
            }
            return;
          }
        }
      });

      if (!writeObj({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientInfo: { name: 'codex-app-server-web', version: '0.4.0' },
          clientCapabilities: {},
        },
      })) {
        done({ ok: false, usedRpc: false, error: 'Failed to write initialize request' });
      }
    });
  }

  async closeAll({ shuttingDown = true } = {}) {
    if (shuttingDown) this.closing = true;
    const keys = [...new Set([...this.entries.keys(), ...this.sharedMcpLeases.keys()])];
    await Promise.allSettled(keys.map((key) => this.closeThreadSession(key)));
  }
}
