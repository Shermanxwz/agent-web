import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectBusyState, resolveSafeRestartTimeoutMs } from '../scripts/safe-restart.mjs';

test('resolveSafeRestartTimeoutMs gives detached units a 4-hour default while respecting explicit overrides', () => {
  assert.equal(resolveSafeRestartTimeoutMs({}, { detached: false }), 600_000);
  assert.equal(resolveSafeRestartTimeoutMs({}, { detached: true }), 14_400_000);
  assert.equal(resolveSafeRestartTimeoutMs({ CWEB_SAFE_RESTART_TIMEOUT_MS: '90000' }, { detached: true }), 90_000);
  assert.equal(resolveSafeRestartTimeoutMs({ CWEB_SAFE_RESTART_TIMEOUT_MS: '1000' }, { detached: true }), 5_000);
  assert.equal(resolveSafeRestartTimeoutMs({ CWEB_SAFE_RESTART_TIMEOUT_MS: 'invalid' }, { detached: true }), 14_400_000);
});

test('inspectBusyState detects inProgress turns, dispatching queue, and readyQueue until all turns reach terminal status', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-safe-restart-test-'));
  const turnsDir = path.join(stateDir, 'external-turns');
  await fs.mkdir(turnsDir, { recursive: true });
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));

  const fileA = path.join(turnsDir, 'thread-a.json');
  const fileB = path.join(turnsDir, 'thread-b.json');

  // 1. Active turn -> inProgress
  await fs.writeFile(fileA, JSON.stringify({
    externalTurns: [{ id: 't-1', status: 'inProgress' }],
    queuedPrompts: [],
  }));
  let status = inspectBusyState([stateDir], { checkExternalProcesses: false });
  assert.equal(status.busy, true);
  assert.deepEqual(status.reasons, ['inProgress:thread-a.json']);

  // 2. Completed turn with dispatching queue entry -> dispatching + readyQueue
  await fs.writeFile(fileA, JSON.stringify({
    externalTurns: [{ id: 't-1', status: 'completed' }],
    queuedPrompts: [{ id: 'q-1', dispatchingAt: 1700000000000 }],
  }));
  status = inspectBusyState([stateDir], { checkExternalProcesses: false });
  assert.equal(status.busy, true);
  assert.deepEqual(status.reasons, ['dispatching:thread-a.json', 'readyQueue:thread-a.json']);

  // 3. No prior turn with queued prompt -> readyQueue
  await fs.writeFile(fileA, JSON.stringify({
    externalTurns: [{ id: 't-1', status: 'completed' }],
    queuedPrompts: [],
  }));
  await fs.writeFile(fileB, JSON.stringify({
    externalTurns: [],
    queuedPrompts: [{ id: 'q-2' }],
  }));
  status = inspectBusyState([stateDir], { checkExternalProcesses: false });
  assert.equal(status.busy, true);
  assert.deepEqual(status.reasons, ['readyQueue:thread-b.json']);

  // 4. All terminal (completed / failed) with empty queues -> idle
  await fs.writeFile(fileB, JSON.stringify({
    externalTurns: [{ id: 't-2', status: 'failed' }],
    queuedPrompts: [],
  }));
  status = inspectBusyState([stateDir], { checkExternalProcesses: false });
  assert.equal(status.busy, false);
  assert.deepEqual(status.reasons, []);
});

test('inspectBusyState treats recently active AGY transcript.jsonl as busy until quiet window elapses', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-safe-restart-agy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const brainDir = path.join(root, 'brain');
  const logDir = path.join(brainDir, 'sess-1', '.system_generated', 'logs');
  await fs.mkdir(logDir, { recursive: true });
  const logFile = path.join(logDir, 'transcript.jsonl');
  await fs.writeFile(logFile, '{"step_index":0,"type":"PLANNER_RESPONSE"}\n');
  const st = await fs.stat(logFile);

  const busyStatus = inspectBusyState([], {
    checkExternalProcesses: false,
    agyBrainDirs: [brainDir],
    nowMs: st.mtimeMs + 5_000,
    agyTranscriptQuietMs: 12_000,
  });
  assert.equal(busyStatus.busy, true);
  assert.deepEqual(busyStatus.reasons, ['agy-acp-transcript-active']);

  const idleStatus = inspectBusyState([], {
    checkExternalProcesses: false,
    agyBrainDirs: [brainDir],
    nowMs: st.mtimeMs + 12_500,
    agyTranscriptQuietMs: 12_000,
  });
  assert.equal(idleStatus.busy, false);
  assert.deepEqual(idleStatus.reasons, []);
});
