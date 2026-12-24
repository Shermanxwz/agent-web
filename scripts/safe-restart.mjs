#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const serviceName = process.env.CWEB_SERVICE_NAME || 'codex-app-server-web.service';
const checkOnly = process.argv.includes('--check');
const forceDetach = process.argv.includes('--detach');

export function resolveSafeRestartTimeoutMs(env = process.env, { detached = false } = {}) {
  const raw = Number(env?.CWEB_SAFE_RESTART_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(5_000, raw);
  }
  return detached ? 14_400_000 : 600_000;
}

function stopPriorDetachedUnits() {
  const listed = spawnSync(
    'systemctl',
    ['--user', 'list-units', '--plain', '--no-legend', '--state=active,activating', 'cweb-safe-restart-*.service'],
    { encoding: 'utf8' },
  );
  if (listed.status !== 0 || !listed.stdout) return;
  const units = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((u) => u && u.startsWith('cweb-safe-restart-'));
  if (units.length > 0) {
    spawnSync('systemctl', ['--user', 'stop', ...units], { encoding: 'utf8' });
  }
}

function isInsideManagedServiceCgroup() {
  try {
    const cg = fs.readFileSync('/proc/self/cgroup', 'utf8');
    return cg.includes(serviceName) || cg.includes('codex-app-server-web.service');
  } catch {
    return false;
  }
}

function readCollections(stateDirs) {
  const dirs = [];
  for (const stateDir of stateDirs) {
    const registryFile = path.join(stateDir, 'collections.json');
    const localColStateRegistry = path.join(stateDir, 'local-collections', 'collections.json');
    for (const reg of [registryFile, localColStateRegistry]) {
      try {
        const parsed = JSON.parse(fs.readFileSync(reg, 'utf8'));
        for (const col of parsed?.collections || []) {
          if (col?.path && !col?.archivedAt) {
            dirs.push(path.resolve(col.path));
          }
        }
      } catch { /* optional collections registry */ }
    }
  }
  return dirs;
}

function resolveStateDirs() {
  const dirs = new Set();
  const home = os.homedir();
  const envFile = process.env.CWEB_ENV_FILE || path.join(home, '.config', 'codex-app-server-web', 'env');
  if (process.env.CWEB_STATE_DIR) dirs.add(path.resolve(process.env.CWEB_STATE_DIR));
  dirs.add(path.join(home, '.local', 'state', 'codex-app-server-web'));
  try {
    const rawEnv = fs.readFileSync(envFile, 'utf8');
    for (const line of rawEnv.split(/\r?\n/)) {
      const m = line.match(/^\s*CWEB_STATE_DIR\s*=\s*["']?([^"'\r\n]+)["']?/);
      if (m?.[1]) dirs.add(path.resolve(m[1].trim()));
    }
  } catch { /* optional env file */ }

  const expanded = [...dirs];
  for (const colPath of readCollections(expanded)) {
    dirs.add(path.join(colPath, '.gateway'));
  }
  return [...dirs];
}

function resolveAgyBrainDirs(stateDirs = resolveStateDirs()) {
  const candidates = new Set([
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
  ]);
  for (const colPath of readCollections(stateDirs)) {
    candidates.add(path.join(colPath, '.gemini', 'antigravity-cli', 'brain'));
  }
  return [...candidates].filter((dir) => {
    try {
      return fs.lstatSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

function hasAgyAcpToolSubprocess(rootPid, selfPid = process.pid) {
  if (process.platform !== 'linux') return false;
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 1) return false;
  const visited = new Set([pid, selfPid]);
  const queue = [pid];
  while (queue.length > 0) {
    const current = queue.shift();
    let tids = [String(current)];
    try {
      tids = fs.readdirSync(`/proc/${current}/task`);
    } catch { /* single-thread fallback */ }
    for (const tid of tids) {
      let raw = '';
      try {
        raw = fs.readFileSync(`/proc/${current}/task/${tid}/children`, 'utf8');
      } catch {
        continue;
      }
      for (const token of raw.trim().split(/\s+/)) {
        const childPid = Number(token);
        if (!Number.isInteger(childPid) || childPid <= 1 || visited.has(childPid)) continue;
        visited.add(childPid);
        let cmd = '';
        try {
          cmd = fs.readFileSync(`/proc/${childPid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
        } catch {
          continue;
        }
        if (cmd && !/(?:^|\s|\/)(?:bwrap|agy|cweb-mcp-stdio\.mjs|shared-mcp(?:-stdio)?\.mjs|safe-restart\.mjs|ps|systemd-run)(?:\s|$)/.test(cmd)) {
          return true;
        }
        queue.push(childPid);
      }
    }
  }
  return false;
}

function hasRecentAgyTranscript(agyBrainDirs = [], nowMs = Date.now(), agyTranscriptQuietMs = 12_000) {
  for (const brainDir of agyBrainDirs) {
    let sessions = [];
    try {
      sessions = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of sessions) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const logPath = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = fs.statSync(logPath);
        if (st.isFile() && (nowMs - st.mtimeMs) < agyTranscriptQuietMs) {
          return true;
        }
      } catch { /* missing transcript */ }
    }
  }
  return false;
}

function inspectExternalCliActivity({
  selfPid = process.pid,
  agyBrainDirs = [],
  nowMs = Date.now(),
  agyTranscriptQuietMs = 12_000,
  forceTranscriptCheck = false,
} = {}) {
  const reasons = [];
  const acpPids = [];
  let legacyBusy = false;
  const res = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
  if (res.status === 0) {
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(\d+)\s+(.*)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const cmd = match[2];
      if (pid === selfPid) continue;
      if (/(?:^|\/)agy\s+--output-format\s+stream-json\b/.test(cmd)) legacyBusy = true;
      else if (/(?:^|\/|\s)dsh\b.*(?:\brun\b|--headless|--output-format)\b/.test(cmd)) legacyBusy = true;
      else if (/(?:^|\/|\s)agy\s+acp\b/.test(cmd)) acpPids.push(pid);
    }
  }
  if (legacyBusy) reasons.push('external-cli-process-running');
  if (acpPids.some((pid) => hasAgyAcpToolSubprocess(pid, selfPid))) {
    reasons.push('agy-acp-tool-running');
  }
  if ((acpPids.length > 0 || forceTranscriptCheck) && hasRecentAgyTranscript(agyBrainDirs, nowMs, agyTranscriptQuietMs)) {
    reasons.push('agy-acp-transcript-active');
  }
  return reasons;
}

export function inspectBusyState(
  stateDirs = resolveStateDirs(),
  { checkExternalProcesses = true, agyBrainDirs = null, nowMs = Date.now(), agyTranscriptQuietMs = 12_000 } = {},
) {
  const reasons = [];
  if (checkExternalProcesses) {
    reasons.push(...inspectExternalCliActivity({
      agyBrainDirs: Array.isArray(agyBrainDirs) ? agyBrainDirs : resolveAgyBrainDirs(stateDirs),
      nowMs,
      agyTranscriptQuietMs,
      forceTranscriptCheck: Array.isArray(agyBrainDirs),
    }));
  } else if (Array.isArray(agyBrainDirs) && hasRecentAgyTranscript(agyBrainDirs, nowMs, agyTranscriptQuietMs)) {
    reasons.push('agy-acp-transcript-active');
  }
  for (const stateDir of stateDirs) {
    const turnsDir = path.join(stateDir, 'external-turns');
    let entries = [];
    try {
      entries = fs.readdirSync(turnsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.tmp')) continue;
      const fullPath = path.join(turnsDir, entry.name);
      try {
        const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        const turns = Array.isArray(data?.externalTurns) ? data.externalTurns : [];
        if (turns.some((t) => t?.status === 'inProgress')) {
          reasons.push(`inProgress:${entry.name}`);
        }
        const queue = Array.isArray(data?.queuedPrompts) ? data.queuedPrompts : [];
        if (queue.some((q) => Number(q?.dispatchingAt) > 0)) {
          reasons.push(`dispatching:${entry.name}`);
        }
        const lastTurn = turns.length ? turns.at(-1) : null;
        if (queue.length > 0 && (!lastTurn || lastTurn.status === 'completed')) {
          reasons.push(`readyQueue:${entry.name}`);
        }
      } catch {
        reasons.push(`transientRead:${entry.name}`);
      }
    }
  }
  return { busy: reasons.length > 0, reasons };
}

async function main() {
  const stateDirs = resolveStateDirs();
  if (checkOnly) {
    const status = inspectBusyState(stateDirs);
    console.log(JSON.stringify(status));
    process.exit(status.busy ? 1 : 0);
  }
  const isDetachedWorker = process.env.CWEB_SAFE_RESTART_DETACHED === '1';
  const shouldDetach = !isDetachedWorker
    && process.env.CWEB_SAFE_RESTART_NO_DETACH !== '1'
    && (forceDetach || isInsideManagedServiceCgroup());
  const timeoutMs = resolveSafeRestartTimeoutMs(process.env, {
    detached: isDetachedWorker || shouldDetach,
  });
  if (shouldDetach) {
    stopPriorDetachedUnits();
    const unitName = `cweb-safe-restart-${Date.now()}-${process.pid}`;
    const scriptPath = path.resolve(fileURLToPath(import.meta.url));
    const systemdArgs = [
      '--user',
      '--collect',
      `--unit=${unitName}`,
      '--setenv=CWEB_SAFE_RESTART_DETACHED=1',
      ...(process.env.CWEB_SERVICE_NAME ? [`--setenv=CWEB_SERVICE_NAME=${process.env.CWEB_SERVICE_NAME}`] : []),
      ...(process.env.CWEB_STATE_DIR ? [`--setenv=CWEB_STATE_DIR=${process.env.CWEB_STATE_DIR}`] : []),
      ...(process.env.CWEB_ENV_FILE ? [`--setenv=CWEB_ENV_FILE=${process.env.CWEB_ENV_FILE}`] : []),
      `--setenv=CWEB_SAFE_RESTART_TIMEOUT_MS=${timeoutMs}`,
      process.execPath,
      scriptPath,
    ];
    const detached = spawnSync('systemd-run', systemdArgs, { encoding: 'utf8' });
    if (detached.status === 0) {
      console.log(`[safe-restart] Detached into transient user unit ${unitName}; will restart ${serviceName} once idle.`);
      process.exit(0);
    }
  }
  const deadline = Date.now() + timeoutMs;
  let consecutiveIdle = 0;
  while (Date.now() < deadline) {
    const status = inspectBusyState(stateDirs);
    if (!status.busy) {
      consecutiveIdle += 1;
      if (consecutiveIdle >= 2) {
        const res = spawnSync('systemctl', ['--user', 'restart', serviceName], { stdio: 'inherit' });
        process.exit(res.status ?? 0);
      }
    } else {
      consecutiveIdle = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  console.error(`[safe-restart] Timed out after ${timeoutMs}ms waiting for idle state.`);
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main();
}
