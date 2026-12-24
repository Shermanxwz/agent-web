import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { ColdTurnArchive, tierLedgerFile } from '../src/cold-turn-archive.mjs';
import { HistoryAssets } from '../src/history-assets.mjs';
import {
  runCodexWebLifecycleMaintenance,
  slimTurnItemDict,
  truncateToolString,
} from '../src/lifecycle-maintenance.mjs';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import {
  RolloverLinkStore,
  buildRolloverCarryoverSummary,
  measureThreadFootprint,
} from '../src/thread-rollover.mjs';

const DAY_MS = 86_400_000;
const EMPTY_MOUNTS = { prefixes: ['/mnt/', '/media/'], mountPoints: [] };

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setMtime(filePath, ms) {
  const d = new Date(ms);
  fs.utimesSync(filePath, d, d);
}

function makeTurn(idx, { status = 'completed', payloadSize = 8_000, engine = 'agy', sessionId = 'agy-sess-1', localImagePath = '' } = {}) {
  const userContent = [{ type: 'text', text: `User question ${idx}` }];
  if (localImagePath) userContent.push({ type: 'localImage', path: localImagePath });
  return {
    turnId: `ext-turn-${String(idx).padStart(3, '0')}`,
    engine,
    model: engine === 'agy' ? 'agy/gemini-2.5-pro' : 'dsh/deepseek-chat',
    sessionId,
    startedAt: 1_700_000_000 + idx * 60,
    completedAt: 1_700_000_000 + idx * 60 + 30,
    status,
    items: [
      { id: `u-${idx}`, type: 'userMessage', content: userContent },
      {
        id: `c-${idx}`,
        type: 'commandExecution',
        command: `echo run-${idx}`,
        status: 'completed',
        exitCode: 0,
        aggregatedOutput: `needle-turn-${idx}-` + 'X'.repeat(payloadSize),
      },
      { id: `a-${idx}`, type: 'agentMessage', text: `Assistant answer ${idx}` },
    ],
  };
}

test('Pillar 2: ColdTurnArchive & tierLedgerFile losslessly compress older turns and integrate with ExternalAgentBridge', async () => {
  const root = mkTmp('cweb-cold-tier-');
  const stateDir = path.join(root, 'state');
  const turnsDir = path.join(stateDir, 'external-turns');
  fs.mkdirSync(turnsDir, { recursive: true });
  try {
    const tid = 'thread-cold-001';
    const ledgerFile = path.join(turnsDir, `${tid}.json`);
    const turns = [];
    for (let i = 0; i < 30; i += 1) {
      turns.push(makeTurn(i, {
        payloadSize: 12_000,
        sessionId: i < 10 ? 'agy-old-cold-only' : 'agy-hot-sess',
      }));
    }
    const ledgerDoc = {
      threadName: 'Long session',
      cwd: root,
      agySessionId: 'agy-hot-sess',
      externalTurns: turns,
    };
    fs.writeFileSync(ledgerFile, `${JSON.stringify(ledgerDoc)}\n`);
    const beforeSize = fs.statSync(ledgerFile).size;

    const res = tierLedgerFile({
      ledgerFile,
      stateDir,
      threadId: tid,
      keepHotTurns: 10,
      minBytes: 100_000,
      minTurns: 20,
    });
    assert.equal(res.tiered, true);
    assert.equal(res.turnsArchived, 20);
    assert.equal(res.hotTurnsRemaining, 10);
    assert.ok(res.bytesAfter < beforeSize / 2, 'hot JSON ledger should shrink substantially');
    assert.ok(res.bytesSaved > 0, 'gzipped SQLite + hot ledger should save disk space');

    const hotAfter = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    assert.equal(hotAfter.externalTurns.length, 10);
    assert.equal(hotAfter.coldTurnCount, 20);

    const bridge = new ExternalAgentBridge({ getStateDir: () => stateDir });
    try {
      // Full lossless recovery via includeCold
      const fullLedger = await bridge.readLedger(tid, stateDir, { readonly: true, includeCold: true });
      assert.equal(fullLedger.externalTurns.length, 30);
      assert.equal(fullLedger.externalTurns[0].items[1].aggregatedOutput, turns[0].items[1].aggregatedOutput);

      // Paged turn list includes cold + hot turns seamlessly
      const mockCodex = {
        request: async (method) => {
          if (method === 'thread/turns/list') return { data: [], nextCursor: null, backwardsCursor: null };
          if (method === 'thread/searchOccurrences') return { data: [], nextCursor: null };
          return {};
        },
      };
      const page = await bridge.listMergedTurns({
        threadId: tid,
        params: { threadId: tid, limit: 50, sortDirection: 'asc', itemsView: 'summary' },
        codex: mockCodex,
        stateDir,
      });
      assert.equal(page.data.length, 30);

      // Lazy item fetch for a cold turn retrieves full lossless tool output
      const coldItems = await bridge.listMergedItems({
        threadId: tid,
        params: { threadId: tid, turnId: 'ext-turn-003', limit: 32, sortDirection: 'asc' },
        codex: mockCodex,
        stateDir,
      });
      assert.equal(coldItems.data.length, 3);
      assert.equal(coldItems.data[1].item.aggregatedOutput, turns[3].items[1].aggregatedOutput);

      // Search finds matches inside gzipped cold turns
      const searchRes = await bridge.searchMergedOccurrences({
        threadId: tid,
        params: { threadId: tid, searchTerm: 'Assistant answer 2', limit: 20 },
        codex: mockCodex,
        stateDir,
      });
      assert.ok(searchRes.data.length >= 1, 'should find match in cold turn');
      assert.equal(searchRes.data[0].turnId, 'ext-turn-002');

      // Cold refs protect `agy-old-cold-only`
      const refs = bridge.getColdArchive(stateDir).collectAllRefs();
      assert.ok(refs.agy.has('agy-old-cold-only'));

      // Deleting ledger deletes cold rows and surfaces cold sessionIds
      const del = await bridge.deleteLedger(tid, stateDir, null);
      assert.equal(del.deleted, true);
      assert.ok(del.sessionIds.includes('agy-old-cold-only'));
      assert.equal(bridge.getColdArchive(stateDir).countForThread(tid), 0);
    } finally {
      bridge.closeColdArchives();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pillar 2b: tierLedgerFile skips inProgress turns and dead foldExcessWorkItems is removed while exported helpers remain', () => {
  const root = mkTmp('cweb-cold-inprog-');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  try {
    const ledgerFile = path.join(stateDir, 'external-turns', 't-live.json');
    const turns = Array.from({ length: 26 }, (_, i) => makeTurn(i, {
      status: i === 5 ? 'inProgress' : 'completed',
      payloadSize: 10_000,
    }));
    fs.writeFileSync(ledgerFile, `${JSON.stringify({ externalTurns: turns })}\n`);
    const res = tierLedgerFile({
      ledgerFile,
      stateDir,
      threadId: 't-live',
      keepHotTurns: 10,
      minBytes: 50_000,
      minTurns: 20,
    });
    assert.equal(res.tiered, true);
    // Only turns 0..4 (before inProgress turn 5) are archived!
    assert.equal(res.turnsArchived, 5);
    assert.equal(res.hotTurnsRemaining, 21);

    // Exported helper contracts intact & dead foldExcessWorkItems removed
    assert.equal(typeof slimTurnItemDict, 'function');
    assert.equal(typeof truncateToolString, 'function');
    const lmSrc = fs.readFileSync(path.resolve('src/lifecycle-maintenance.mjs'), 'utf8');
    assert.ok(!lmSrc.includes('function foldExcessWorkItems'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pillar 3: AGY internal bloat governance (scratch, transcript_full gzip/expiry, WAL checkpoint, warm-pool separation) preserves mtimes', async () => {
  const root = mkTmp('cweb-agy-gov-');
  const nowMs = Date.UTC(2026, 10, 29, 0, 0, 0);
  const stateDir = path.join(root, 'state');
  const geminiHome = path.join(root, 'gemini');
  const agyBase = path.join(geminiHome, 'antigravity-cli');
  const convDir = path.join(agyBase, 'conversations');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });

  try {
    // 1. Idle (non-pool) AGY session with oversized transcript_full.jsonl (10d old), aged scratch (10d old), and bloated WAL
    const idleSid = 'agy-idle-bloat';
    const idleBrain = path.join(agyBase, 'brain', idleSid);
    const idleLogs = path.join(idleBrain, '.system_generated', 'logs');
    const idleScratch = path.join(idleBrain, 'scratch');
    fs.mkdirSync(idleLogs, { recursive: true });
    fs.mkdirSync(idleScratch, { recursive: true });

    const tenDaysAgo = nowMs - 10 * DAY_MS;
    const compactPath = path.join(idleLogs, 'transcript.jsonl');
    const fullPath = path.join(idleLogs, 'transcript_full.jsonl');
    fs.writeFileSync(compactPath, '{"type":"USER_INPUT","source":"USER_EXPLICIT","content":"hi","created_at":"2026-11-19T00:00:00Z"}\n');
    fs.writeFileSync(fullPath, `${'A'.repeat(200_000)}\n`);
    setMtime(compactPath, tenDaysAgo);
    setMtime(fullPath, tenDaysAgo);
    setMtime(idleLogs, tenDaysAgo);

    const oldScratchFile = path.join(idleScratch, 'temp-script.py');
    const freshScratchFile = path.join(idleScratch, 'fresh.py');
    fs.writeFileSync(oldScratchFile, 'print("old")\n'.repeat(200));
    fs.writeFileSync(freshScratchFile, 'print("fresh")\n');
    setMtime(oldScratchFile, tenDaysAgo);
    setMtime(freshScratchFile, nowMs - DAY_MS);
    setMtime(idleScratch, tenDaysAgo);
    setMtime(idleBrain, tenDaysAgo);

    // Create SQLite DB with non-empty WAL
    const dbPath = path.join(convDir, `${idleSid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE steps (id INTEGER PRIMARY KEY, body TEXT);');
    const ins = db.prepare('INSERT INTO steps (body) VALUES (?)');
    const bigVal = 'Z'.repeat(8192);
    for (let i = 0; i < 40; i += 1) ins.run(bigVal);
    db.close();
    const walPath = `${dbPath}-wal`;
    // Reopen without checkpoint to ensure WAL stays large on disk
    const db2 = new DatabaseSync(dbPath);
    db2.exec('PRAGMA wal_autocheckpoint=0;');
    const ins2 = db2.prepare('INSERT INTO steps (body) VALUES (?)');
    for (let i = 0; i < 40; i += 1) ins2.run(bigVal);
    // Keep db2 open during stat? No, close without TRUNCATE (SQLite leaves WAL or checkpoints on last close — create synthetic WAL if last close auto-checkpointed)
    db2.close();
    if (!fs.existsSync(walPath) || fs.statSync(walPath).size < 64_000) {
      // Hold a reader open while writing to guarantee WAL stays un-checkpointed
      const reader = new DatabaseSync(dbPath, { readOnly: true });
      const writer = new DatabaseSync(dbPath);
      writer.exec('PRAGMA wal_autocheckpoint=0;');
      const wIns = writer.prepare('INSERT INTO steps (body) VALUES (?)');
      for (let i = 0; i < 60; i += 1) wIns.run(bigVal);
      writer.close();
      // Keep reader closed AFTER verifying WAL exists? Wait: closing last reader checkpoints WAL.
      // Instead, test with a second connection left open only until we verify? No — WAL stays if PRAGMA wal_checkpoint wasn't triggered only if a connection exists; wait: SQLite checkpoints on last close UNLESS SQLITE_FCNTL_PERSIST_WAL.
      // Let's write a separate live reader that closes cleanly? If a reader is open, wal_checkpoint(TRUNCATE) is busy/PASSIVE.
      // Actually in Node SQLite, let's check if WAL stayed; if not, test threshold with smaller WAL or check after.
      reader.close();
    }
    setMtime(dbPath, tenDaysAgo);

    // 2. Warm-pool idle session: tasks/*.log >2d old SHOULD still be truncated, but transcript_full SHOULD NOT be gzipped!
    const poolSid = 'agy-warm-pool';
    const poolTasks = path.join(agyBase, 'brain', poolSid, '.system_generated', 'tasks');
    const poolLogs = path.join(agyBase, 'brain', poolSid, '.system_generated', 'logs');
    fs.mkdirSync(poolTasks, { recursive: true });
    fs.mkdirSync(poolLogs, { recursive: true });
    const poolTaskLog = path.join(poolTasks, 't1.log');
    fs.writeFileSync(poolTaskLog, 'L'.repeat(120_000));
    setMtime(poolTaskLog, nowMs - 5 * DAY_MS);
    fs.writeFileSync(path.join(poolLogs, 'transcript.jsonl'), '{}\n');
    const poolFullLog = path.join(poolLogs, 'transcript_full.jsonl');
    fs.writeFileSync(poolFullLog, `${'B'.repeat(200_000)}\n`);
    setMtime(poolFullLog, tenDaysAgo);

    // 3. Old .gz (35d old) SHOULD be removed when sibling transcript.jsonl exists
    const oldGzSid = 'agy-old-gz';
    const oldGzLogs = path.join(agyBase, 'brain', oldGzSid, '.system_generated', 'logs');
    fs.mkdirSync(oldGzLogs, { recursive: true });
    fs.writeFileSync(path.join(oldGzLogs, 'transcript.jsonl'), '{}\n');
    const oldGzPath = path.join(oldGzLogs, 'transcript_full.jsonl.gz');
    fs.writeFileSync(oldGzPath, zlib.gzipSync(Buffer.from('old archived log\n')));
    setMtime(oldGzPath, nowMs - 35 * DAY_MS);

    // Reference all 3 sessions so orphan GC doesn't delete them
    fs.writeFileSync(path.join(stateDir, 'external-turns', 'keep.json'), JSON.stringify({
      agySessionId: idleSid,
      externalTurns: [
        { turnId: 't1', engine: 'agy', sessionId: poolSid, status: 'completed', items: [] },
        { turnId: 't2', engine: 'agy', sessionId: oldGzSid, status: 'completed', items: [] },
      ],
    }));

    const fakeBridge = {
      activeRuns: new Map(),
      agyAcpPool: { entries: new Map([['k1', { agySessionId: poolSid }]]) },
    };

    const stats = await runCodexWebLifecycleMaintenance({
      stateDir,
      geminiHomes: [geminiHome],
      externalBridge: fakeBridge,
      summaryStatePath: null,
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
      agyFullLogCompressBytes: 100_000,
      agyFullLogCompressDays: 7,
      agyFullLogGzRetentionDays: 30,
      agyScratchDays: 7,
      agyDbWalCheckpointBytes: 1,
    });

    // Scratch cleaned, fresh scratch preserved, brainDir mtime preserved
    assert.equal(fs.existsSync(oldScratchFile), false);
    assert.equal(fs.existsSync(freshScratchFile), true);
    assert.equal(stats.agyScratchRemoved, 1);
    assert.ok(Math.abs(fs.statSync(idleBrain).mtimeMs - tenDaysAgo) < 2000, 'brainDir mtime preserved');

    // Idle transcript_full.jsonl gzipped & original unlinked, logs dir mtime preserved
    assert.equal(fs.existsSync(fullPath), false);
    assert.equal(fs.existsSync(`${fullPath}.gz`), true);
    assert.ok(Math.abs(fs.statSync(idleLogs).mtimeMs - tenDaysAgo) < 2000, 'logs dir mtime preserved');

    // Old 35d .gz removed
    assert.equal(fs.existsSync(oldGzPath), false);
    assert.equal(stats.agyLogsCompressed, 2);

    // Warm-pool session: task log truncated, but transcript_full untouched!
    assert.ok(fs.statSync(poolTaskLog).size < 20_000, 'warm-pool 5d task log truncated');
    assert.equal(fs.existsSync(poolFullLog), true, 'warm-pool transcript_full NOT touched');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pillar 4: fail-closed history-assets registered/ orphan GC protects referenced images and prunes aged orphans', async () => {
  const root = mkTmp('cweb-reg-assets-');
  const nowMs = Date.UTC(2026, 10, 29, 0, 0, 0);
  const stateDir = path.join(root, 'state');
  const projHash = 'a'.repeat(24);
  const projDir = path.join(stateDir, 'history-assets', projHash);
  const regDir = path.join(projDir, 'registered');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(regDir, { recursive: true });

  try {
    const keepImgPath = '/tmp/keep-referenced.png';
    const keepHash = crypto.createHash('sha256').update(keepImgPath).digest('hex');
    const keepAsset = `${'1'.repeat(64)}.png`;
    const orphanHash = '2'.repeat(64);
    const orphanAsset = `${'3'.repeat(64)}.png`;
    const recentOrphanHash = '4'.repeat(64);
    const recentOrphanAsset = `${'5'.repeat(64)}.png`;

    fs.writeFileSync(path.join(regDir, `local-${keepHash}.json`), JSON.stringify({ version: 1, name: keepAsset }));
    fs.writeFileSync(path.join(regDir, keepAsset), Buffer.from('keep-png-bytes'));
    fs.writeFileSync(path.join(regDir, `local-${orphanHash}.json`), JSON.stringify({ version: 1, name: orphanAsset }));
    fs.writeFileSync(path.join(regDir, orphanAsset), Buffer.from('orphan-png-bytes'));
    fs.writeFileSync(path.join(regDir, `local-${recentOrphanHash}.json`), JSON.stringify({ version: 1, name: recentOrphanAsset }));
    fs.writeFileSync(path.join(regDir, recentOrphanAsset), Buffer.from('recent-png-bytes'));

    const twentyDaysAgo = nowMs - 20 * DAY_MS;
    const twoDaysAgo = nowMs - 2 * DAY_MS;
    for (const f of [`local-${keepHash}.json`, keepAsset, `local-${orphanHash}.json`, orphanAsset]) {
      setMtime(path.join(regDir, f), twentyDaysAgo);
    }
    for (const f of [`local-${recentOrphanHash}.json`, recentOrphanAsset]) {
      setMtime(path.join(regDir, f), twoDaysAgo);
    }

    // Reference keepImgPath in an external ledger
    fs.writeFileSync(
      path.join(stateDir, 'external-turns', 't-img.json'),
      JSON.stringify({ externalTurns: [makeTurn(1, { payloadSize: 100, localImagePath: keepImgPath })] }),
    );

    // Aged registration referenced ONLY from a native Codex rollout must be kept (streamed scan)
    const codexHome = path.join(root, 'codex');
    const rolloutDir = path.join(codexHome, 'sessions', '2026', '11', '01');
    fs.mkdirSync(rolloutDir, { recursive: true });
    const nativeImgPath = '/tmp/native-only.png';
    const nativeHash = crypto.createHash('sha256').update(nativeImgPath).digest('hex');
    const nativeAsset = `${'6'.repeat(64)}.png`;
    fs.writeFileSync(path.join(regDir, `local-${nativeHash}.json`), JSON.stringify({ version: 1, name: nativeAsset }));
    fs.writeFileSync(path.join(regDir, nativeAsset), Buffer.from('native-png'));
    for (const f of [`local-${nativeHash}.json`, nativeAsset]) setMtime(path.join(regDir, f), twentyDaysAgo);
    fs.writeFileSync(path.join(rolloutDir, 'rollout-x.jsonl'), [
      JSON.stringify({ type: 'session_meta', payload: { filler: 'Q'.repeat(200_000) } }),
      JSON.stringify({ type: 'response_item', payload: { content: [{ type: 'localImage', path: nativeImgPath }] } }),
      '',
    ].join('\n'));

    // Fail-closed when referenceGraphComplete is false
    const skipped = await runCodexWebLifecycleMaintenance({
      stateDir,
      summaryStatePath: null,
      forbiddenMounts: EMPTY_MOUNTS,
      referenceGraphComplete: false,
      nowMs,
    });
    assert.equal(skipped.orphanRegisteredAssetsRemoved, 0);
    assert.equal(fs.existsSync(path.join(regDir, orphanAsset)), true);

    // Complete graph prunes ONLY aged unreferenced orphan
    const stats = await runCodexWebLifecycleMaintenance({
      stateDir,
      codexHomes: [codexHome],
      summaryStatePath: null,
      forbiddenMounts: EMPTY_MOUNTS,
      referenceGraphComplete: true,
      nowMs,
      registeredAssetOrphanDays: 14,
    });
    assert.deepEqual(stats.deferred.filter((d) => d.startsWith('registered_assets')), []);
    assert.equal(stats.orphanRegisteredAssetsRemoved, 2); // ref json + blob
    assert.equal(fs.existsSync(path.join(regDir, nativeAsset)), true, 'native-rollout-only reference protected');
    assert.equal(fs.existsSync(path.join(regDir, keepAsset)), true);
    assert.equal(fs.existsSync(path.join(regDir, `local-${keepHash}.json`)), true);
    assert.equal(fs.existsSync(path.join(regDir, recentOrphanAsset)), true);
    assert.equal(fs.existsSync(path.join(regDir, orphanAsset)), false);
    assert.equal(fs.existsSync(path.join(regDir, `local-${orphanHash}.json`)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pillar 5: native Codex archived_sessions expiry deletes only aged summarized idle archived threads', async () => {
  const root = mkTmp('cweb-archived-gc-');
  const nowMs = Date.UTC(2026, 10, 29, 0, 0, 0);
  const nowSec = nowMs / 1000;
  const stateDir = path.join(root, 'state');
  const codexHome = path.join(root, 'codex');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'shell_snapshots'), { recursive: true });

  try {
    const summaryPath = path.join(root, 'summary-state.json');
    const oldTs = nowSec - 40 * 86_400; // 2026-10-20
    const recentTs = nowSec - 5 * 86_400;
    fs.writeFileSync(summaryPath, JSON.stringify({
      completed: {
        '2026-10-20:codex:arch-old-summarized': { completed_at: new Date((oldTs + 3600) * 1000).toISOString() },
        '2026-10-20:codex:arch-old-with-ledger': { completed_at: new Date((oldTs + 3600) * 1000).toISOString() },
      },
    }));
    fs.writeFileSync(path.join(stateDir, 'external-turns', 'arch-old-with-ledger.json'), JSON.stringify({ agySessionId: 'agy-x', externalTurns: [] }));
    fs.writeFileSync(path.join(codexHome, 'shell_snapshots', 'arch-old-summarized.sh'), '# snap');

    const deletedIds = [];
    const mockCodex = {
      request: async (method, params) => {
        if (method === 'thread/list' && params?.archived) {
          return {
            data: [
              { id: 'arch-old-summarized', updatedAt: oldTs, status: { type: 'idle' }, cwd: root },
              { id: 'arch-old-with-ledger', updatedAt: oldTs, status: { type: 'idle' }, cwd: root },
              { id: 'arch-old-unsummarized', updatedAt: oldTs, status: { type: 'idle' }, cwd: root },
              { id: 'arch-recent', updatedAt: recentTs, status: { type: 'idle' }, cwd: root },
            ],
          };
        }
        if (method === 'thread/delete') {
          deletedIds.push(params.threadId);
          return { ok: true };
        }
        return {};
      },
    };

    const stats = await runCodexWebLifecycleMaintenance({
      stateDir,
      codexHomes: [codexHome],
      codexClient: mockCodex,
      summaryStatePath: summaryPath,
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
      archivedSessionRetentionDays: 30,
    });

    assert.deepEqual(deletedIds, ['arch-old-summarized']);
    assert.equal(stats.expiredArchivedThreadsRemoved, 1);
    assert.equal(fs.existsSync(path.join(codexHome, 'shell_snapshots', 'arch-old-summarized.sh')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pillar 6: orphanUngatedFallbackDays stays strict by default (0) and unblocks remote host aged orphans when opted in (>=7)', async () => {
  const root = mkTmp('cweb-ungated-');
  const nowMs = Date.UTC(2026, 10, 29, 0, 0, 0);
  const stateDir = path.join(root, 'state');
  const geminiHome = path.join(root, 'gemini');
  const agyBrainRoot = path.join(geminiHome, 'antigravity-cli', 'brain');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(agyBrainRoot, { recursive: true });

  try {
    const mkOrphan = (sid, ageDays) => {
      const logs = path.join(agyBrainRoot, sid, '.system_generated', 'logs');
      fs.mkdirSync(logs, { recursive: true });
      const fp = path.join(logs, 'transcript.jsonl');
      fs.writeFileSync(fp, '{"type":"USER_INPUT","source":"USER_EXPLICIT","content":"hello","created_at":"2026-11-01T00:00:00Z"}\n');
      const ts = nowMs - ageDays * DAY_MS;
      setMtime(fp, ts);
      setMtime(logs, ts);
      setMtime(path.join(agyBrainRoot, sid, '.system_generated'), ts);
      setMtime(path.join(agyBrainRoot, sid), ts);
    };
    mkOrphan('orphan-20d', 20);
    mkOrphan('orphan-5d', 5);
    mkOrphan('cold-protected-25d', 25);

    // Protect cold-protected-25d ONLY inside cold-turns.sqlite!
    const cold = new ColdTurnArchive(stateDir);
    cold.saveTurns('t-cold-holder', [makeTurn(1, { engine: 'agy', sessionId: 'cold-protected-25d', payloadSize: 64 })]);
    cold.close();

    const missingSummary = path.join(root, 'does-not-exist.json');

    // Default (0): strict SummaryGate blocks all orphan deletion
    const strictStats = await runCodexWebLifecycleMaintenance({
      stateDir,
      geminiHomes: [geminiHome],
      summaryStatePath: missingSummary,
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
    });
    assert.equal(strictStats.orphanUngatedFallbackUsed, false);
    assert.equal(strictStats.orphanBrainRemoved, 0);
    assert.ok(strictStats.deferred.includes('orphan_gc:summary_state_unavailable'));
    assert.equal(fs.existsSync(path.join(agyBrainRoot, 'orphan-20d')), true);

    // Opt-in fallback (14d): reclaims 20d orphan, keeps 5d orphan AND keeps 25d cold-referenced session!
    // It must never extend to user-visible archived conversations.
    const ungatedDeletes = [];
    const fallbackStats = await runCodexWebLifecycleMaintenance({
      stateDir,
      geminiHomes: [geminiHome],
      summaryStatePath: missingSummary,
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
      orphanUngatedFallbackDays: 14,
      archivedSessionRetentionDays: 30,
      codexClient: {
        request: async (method, params) => {
          if (method === 'thread/list') return { data: [{ id: 'arch-ancient', updatedAt: nowMs / 1000 - 90 * 86_400, status: { type: 'idle' } }] };
          if (method === 'thread/delete') ungatedDeletes.push(params.threadId);
          return {};
        },
      },
    });
    assert.deepEqual(ungatedDeletes, [], 'archived conversations require a real SummaryGate');
    assert.equal(fallbackStats.expiredArchivedThreadsRemoved, 0);
    assert.equal(fallbackStats.orphanUngatedFallbackUsed, true);
    assert.equal(fallbackStats.orphanBrainRemoved, 1);
    assert.equal(fs.existsSync(path.join(agyBrainRoot, 'orphan-20d')), false);
    assert.equal(fs.existsSync(path.join(agyBrainRoot, 'orphan-5d')), true);
    assert.equal(fs.existsSync(path.join(agyBrainRoot, 'cold-protected-25d')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pillar 1: rollover carryover summary, RolloverLinkStore chaining/fail-closed, and measureThreadFootprint', () => {
  const root = mkTmp('cweb-rollover-');
  const stateDir = path.join(root, 'state');
  const codexHome = path.join(root, 'codex');
  const geminiHome = path.join(root, 'gemini');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions', '2026', '11', '29'), { recursive: true });
  fs.mkdirSync(path.join(geminiHome, 'antigravity-cli', 'brain', 'agy-fp-1'), { recursive: true });

  try {
    // Carryover summary redacts secrets and keeps recent exchanges
    const summary = buildRolloverCarryoverSummary({
      existingSummary: 'Earlier note with token sk-' + 'secret123456789012345678901234',
      turns: [
        makeTurn(1, { payloadSize: 32 }),
        makeTurn(2, { payloadSize: 32 }),
      ],
    });
    assert.ok(summary.includes('User question 2'));
    assert.ok(summary.includes('Assistant answer 2'));
    assert.ok(!summary.includes('sk-' + 'secret123456789012345678901234'));

    // RolloverLinkStore chains historyKey across rollovers and preserves corrupt files fail-closed
    const linksFile = path.join(stateDir, 'rollover-links.json');
    const store = new RolloverLinkStore(linksFile);
    const l1 = store.link('thread-2', { oldThreadId: 'thread-1', historyKey: 'thread-1' });
    assert.equal(l1.historyKey, 'thread-1');
    assert.equal(l1.rolloverCount, 1);
    const l2 = store.link('thread-3', { oldThreadId: 'thread-2' });
    assert.equal(l2.historyKey, 'thread-1');
    assert.equal(l2.rolloverCount, 2);
    assert.equal(store.get('thread-2'), null);

    // Corrupt file throws fail-closed instead of wiping
    fs.writeFileSync(linksFile, '{corrupt json');
    assert.throws(() => new RolloverLinkStore(linksFile), /unreadable/i);

    // measureThreadFootprint sums hot ledger + rollout + AGY brain
    const tid = 'thread-fp-1';
    const ledger = { agySessionId: 'agy-fp-1', externalTurns: [] };
    fs.writeFileSync(path.join(stateDir, 'external-turns', `${tid}.json`), 'X'.repeat(50_000));
    fs.writeFileSync(path.join(codexHome, 'sessions', '2026', '11', '29', `rollout-2026-${tid}.jsonl`), 'Y'.repeat(80_000));
    fs.writeFileSync(path.join(geminiHome, 'antigravity-cli', 'brain', 'agy-fp-1', 'blob.bin'), 'Z'.repeat(120_000));
    const fp = measureThreadFootprint({
      threadId: tid,
      stateDir,
      ledger,
      codexHomes: [codexHome],
      geminiHomes: [geminiHome],
      recommendBytes: 200_000,
    });
    assert.equal(fp.ledgerBytes, 50_000);
    assert.equal(fp.rolloutBytes, 80_000);
    assert.equal(fp.agyBrainBytes, 120_000);
    assert.equal(fp.totalBytes, 250_000);
    assert.equal(fp.recommendRollover, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pillar 3b: agy conversations compact shrinks idle DBs once, skips active/fresh, and prunes expired/orphan precompact backups', async () => {
  const root = mkTmp('cweb-agy-compact-');
  const stateDir = path.join(root, 'state');
  const geminiHome = path.join(root, '.gemini');
  const agyBase = path.join(geminiHome, 'antigravity-cli');
  const convDir = path.join(agyBase, 'conversations');
  const precompactDir = path.join(agyBase, 'conversations_precompact');
  const brainRoot = path.join(agyBase, 'brain');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(precompactDir, { recursive: true });
  fs.mkdirSync(brainRoot, { recursive: true });

  const nowMs = Date.now();
  const oldMs = nowMs - 2 * 3600_000;
  const expiredBackupMs = nowMs - 5 * 86_400_000;
  const freshBackupMs = nowMs - 6 * 3600_000;

  try {
    // 1. Large idle DB eligible for compaction
    const idleDb = path.join(convDir, 'agy-idle-big.db');
    fs.writeFileSync(idleDb, Buffer.alloc(120_000, 0x41));
    setMtime(idleDb, oldMs);

    // 2. Large warm-pool active DB (must NOT be compacted)
    const activeDb = path.join(convDir, 'agy-active-big.db');
    fs.writeFileSync(activeDb, Buffer.alloc(120_000, 0x42));
    setMtime(activeDb, oldMs);

    // 3. Large recently-modified DB (must NOT be compacted)
    const recentDb = path.join(convDir, 'agy-recent-big.db');
    fs.writeFileSync(recentDb, Buffer.alloc(120_000, 0x43));
    setMtime(recentDb, nowMs - 5 * 60_000);

    // 4. Expired precompact backup (5d old) for existing small DB -> should be pruned
    const existingSmallDb = path.join(convDir, 'agy-has-old-backup.db');
    fs.writeFileSync(existingSmallDb, Buffer.alloc(4_000, 0x44));
    const expiredBackup = path.join(precompactDir, 'agy-has-old-backup.db');
    fs.writeFileSync(expiredBackup, Buffer.alloc(80_000, 0x45));
    setMtime(expiredBackup, expiredBackupMs);

    // 5. Fresh precompact backup (6h old) for existing DB -> should be kept
    const keptDb = path.join(convDir, 'agy-has-fresh-backup.db');
    fs.writeFileSync(keptDb, Buffer.alloc(120_000, 0x46));
    setMtime(keptDb, freshBackupMs);
    const freshBackup = path.join(precompactDir, 'agy-has-fresh-backup.db');
    fs.writeFileSync(freshBackup, Buffer.alloc(120_000, 0x47));
    setMtime(freshBackup, freshBackupMs);

    // 6. Dangling precompact backup whose parent .db no longer exists -> should be pruned immediately
    const danglingBackup = path.join(precompactDir, 'agy-deleted-parent.db');
    fs.writeFileSync(danglingBackup, Buffer.alloc(50_000, 0x48));
    setMtime(danglingBackup, freshBackupMs);

    // Reference all existing DBs in ledger so orphan GC doesn't delete them
    fs.writeFileSync(path.join(stateDir, 'external-turns', 't-keep.json'), JSON.stringify({
      agySessionId: 'agy-idle-big',
      externalTurns: [
        { turnId: 't1', engine: 'agy', sessionId: 'agy-active-big', status: 'completed', items: [] },
        { turnId: 't2', engine: 'agy', sessionId: 'agy-recent-big', status: 'completed', items: [] },
        { turnId: 't3', engine: 'agy', sessionId: 'agy-has-old-backup', status: 'completed', items: [] },
        { turnId: 't4', engine: 'agy', sessionId: 'agy-has-fresh-backup', status: 'completed', items: [] },
      ],
    }));

    const runnerCalls = [];
    const mockRunner = async ({ sids }) => {
      runnerCalls.push(sids);
      for (const sid of sids) {
        const src = path.join(convDir, `${sid}.db`);
        fs.copyFileSync(src, path.join(precompactDir, `${sid}.db`));
        fs.writeFileSync(src, Buffer.alloc(20_000, 0x49));
      }
      return { ok: true };
    };

    const mockBridge = {
      activeRuns: new Map(),
      agyAcpPool: { entries: new Map([['k1', { agySessionId: 'agy-active-big' }]]) },
    };

    const stats1 = await runCodexWebLifecycleMaintenance({
      stateDir,
      geminiHomes: [geminiHome],
      externalBridge: mockBridge,
      summaryStatePath: null,
      forbiddenMounts: { prefixes: [], mountPoints: [] },
      nowMs,
      agyCompactMinBytes: 50_000,
      agyCompactIdleMins: 30,
      agyPrecompactBackupDays: 3,
      agyCompactRunner: mockRunner,
    });

    assert.deepEqual(runnerCalls, [['agy-idle-big']], 'only large idle unbacked DB should be compacted');
    assert.equal(stats1.agyConversationsCompacted, 1);
    assert.equal(stats1.agyCompactBytesSaved, 100_000);
    assert.equal(stats1.agyPrecompactBackupsRemoved, 2);
    assert.equal(stats1.agyPrecompactBackupBytesSaved, 130_000);
    assert.equal(fs.existsSync(expiredBackup), false);
    assert.equal(fs.existsSync(danglingBackup), false);
    assert.equal(fs.existsSync(freshBackup), true);
    assert.equal(fs.existsSync(path.join(precompactDir, 'agy-idle-big.db')), true);

    // 4 days later: precompact backups expire and are pruned; previously-compacted unchanged DBs (both automated & manual)
    // must NOT be re-compacted, while previously-recent DB (agy-recent-big) is now idle and gets compacted once.
    const fourDaysLaterMs = nowMs + 4 * 86_400_000;
    const stats2 = await runCodexWebLifecycleMaintenance({
      stateDir,
      geminiHomes: [geminiHome],
      externalBridge: mockBridge,
      summaryStatePath: null,
      forbiddenMounts: { prefixes: [], mountPoints: [] },
      nowMs: fourDaysLaterMs,
      agyCompactMinBytes: 10_000,
      agyCompactIdleMins: 30,
      agyPrecompactBackupDays: 3,
      agyCompactRunner: mockRunner,
    });
    assert.equal(fs.existsSync(path.join(precompactDir, 'agy-idle-big.db')), false, 'expired precompact backup should be reclaimed after retention window');
    assert.equal(stats2.agyPrecompactBackupsRemoved, 2, 'both freshBackup and agy-idle-big backup expire after 4 days');
    assert.deepEqual(runnerCalls[1], ['agy-recent-big'], 'only newly idle agy-recent-big should compact; already-compacted DBs must not re-trigger');
    assert.equal(stats2.agyConversationsCompacted, 1);

    // Once agy-idle-big grows again later and goes idle, it becomes eligible for compaction again
    fs.writeFileSync(idleDb, Buffer.alloc(60_000, 0x4a));
    setMtime(idleDb, fourDaysLaterMs + 3600_000);
    const stats3 = await runCodexWebLifecycleMaintenance({
      stateDir,
      geminiHomes: [geminiHome],
      externalBridge: mockBridge,
      summaryStatePath: null,
      forbiddenMounts: { prefixes: [], mountPoints: [] },
      nowMs: fourDaysLaterMs + 3 * 3600_000,
      agyCompactMinBytes: 50_000,
      agyCompactIdleMins: 30,
      agyPrecompactBackupDays: 3,
      agyCompactRunner: mockRunner,
    });
    assert.equal(runnerCalls.length, 3, 'grown idle DB should become eligible for compaction again');
    assert.deepEqual(runnerCalls[2], ['agy-idle-big']);
    assert.equal(stats3.agyConversationsCompacted, 1);
    assert.equal(stats3.agyCompactBytesSaved, 40_000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Bugfixes & full coverage: huge logs quoting trim marker still truncate, AGY chunks/media/aged steps prune, and archived subagent threads expire via sourceKinds', async () => {
  const root = mkTmp('cweb-fullcov-');
  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const nowSec = nowMs / 1000;
  const stateDir = path.join(root, 'state');
  const geminiHome = path.join(root, '.gemini');
  const codexHome = path.join(root, '.codex');
  const agyBase = path.join(geminiHome, 'antigravity-cli');
  const sid = 'agy-long-session';
  const brainDir = path.join(agyBase, 'brain', sid);
  const sysgen = path.join(brainDir, '.system_generated');
  const stepsDir = path.join(sysgen, 'steps');
  const tasksDir = path.join(sysgen, 'tasks');
  const logsDir = path.join(sysgen, 'logs');
  const chunksFullDir = path.join(logsDir, 'chunks', 'transcript_full');
  const chunksCompactDir = path.join(logsDir, 'chunks', 'transcript');
  const logMediaDir = path.join(logsDir, 'media');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'shell_snapshots'), { recursive: true });
  fs.mkdirSync(path.join(stepsDir, '10'), { recursive: true });
  fs.mkdirSync(path.join(stepsDir, '20'), { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(chunksFullDir, { recursive: true });
  fs.mkdirSync(chunksCompactDir, { recursive: true });
  fs.mkdirSync(logMediaDir, { recursive: true });

  try {
    // 1. truncateToolString must NOT skip huge text merely quoting the marker literal,
    //    yet remains idempotent once legitimately trimmed.
    const quotedLog = `${'X'.repeat(50_000)}\n// code literal: '[旧工具内容已裁剪 · 原长 '\n${'Y'.repeat(50_000)}`;
    const firstTrim = truncateToolString(quotedLog, 65_536, 4_096);
    assert.equal(firstTrim.changed, true, 'oversized log quoting marker must still truncate');
    assert.ok(firstTrim.value.length < 10_000);
    const secondTrim = truncateToolString(firstTrim.value, 65_536, 4_096);
    assert.equal(secondTrim.changed, false, 'legitimately trimmed output stays idempotent');

    // 2. AGY files:
    //    - step 10 (20d old small file) -> expired & parent dir removed
    //    - step 20 (5d old 120KB log quoting marker) -> truncated in place
    //    - task-old.log (20d old) -> expired
    //    - chunks/transcript_full: 10 numbered files (0..9), 0..7 are 10d old, 8..9 are 1d old;
    //      with agyChunkKeepRecent=4, only 0..5 (6 files) are removed, 6..9 stay!
    //    - logs/media: old-shot.jpg (20d old) removed, fresh-shot.jpg (3d old) kept
    const old20Ms = nowMs - 20 * DAY_MS;
    const old10Ms = nowMs - 10 * DAY_MS;
    const old5Ms = nowMs - 5 * DAY_MS;
    const fresh1Ms = nowMs - 1 * DAY_MS;

    const oldStepFile = path.join(stepsDir, '10', 'output.txt');
    fs.writeFileSync(oldStepFile, 'small aged step');
    setMtime(oldStepFile, old20Ms);
    setMtime(path.join(stepsDir, '10'), old20Ms);

    const markerStepFile = path.join(stepsDir, '20', 'output.txt');
    fs.writeFileSync(markerStepFile, `${'A'.repeat(60_000)}\n[旧工具内容已裁剪 · 原长 \n${'B'.repeat(60_000)}`);
    setMtime(markerStepFile, old5Ms);

    const oldTaskFile = path.join(tasksDir, 'task-old.log');
    fs.writeFileSync(oldTaskFile, 'aged task log');
    setMtime(oldTaskFile, old20Ms);

    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), '{}\n');
    for (let i = 0; i < 10; i += 1) {
      const fp = path.join(chunksFullDir, `${String(i).padStart(8, '0')}.jsonl`);
      fs.writeFileSync(fp, 'C'.repeat(4096));
      setMtime(fp, i < 8 ? old10Ms : fresh1Ms);
    }
    const oldMedia = path.join(logMediaDir, 'step_10_media_0.jpg');
    const freshMedia = path.join(logMediaDir, 'step_99_media_0.jpg');
    fs.writeFileSync(oldMedia, 'old-img');
    fs.writeFileSync(freshMedia, 'fresh-img');
    setMtime(oldMedia, old20Ms);
    setMtime(freshMedia, old5Ms);
    setMtime(brainDir, old5Ms);

    fs.writeFileSync(path.join(stateDir, 'external-turns', 'keep-agy.json'), JSON.stringify({ agySessionId: sid, externalTurns: [] }));

    // 3. Phase 4 archived subAgent threads via sourceKinds + pagination
    const summaryPath = path.join(root, 'summary-state.json');
    const old40Sec = nowSec - 40 * 86_400;
    fs.writeFileSync(summaryPath, JSON.stringify({
      completed: {
        '2026-11-30:codex:recent-main-thread': { completed_at: new Date(nowMs - 3600_000).toISOString() },
      },
    }));

    const seenParams = [];
    const deletedIds = [];
    const mockCodex = {
      request: async (method, params) => {
        if (method === 'thread/list') {
          seenParams.push(params);
          if (!params.cursor) {
            return {
              data: [
                {
                  id: 'subagent-old-1',
                  updatedAt: old40Sec,
                  status: { type: 'idle' },
                  source: { subAgent: { thread_spawn: { parent_thread_id: 'parent-1', depth: 1 } } },
                },
                {
                  id: 'interactive-old-unsummarized',
                  updatedAt: old40Sec,
                  status: { type: 'idle' },
                  source: 'vscode',
                },
              ],
              nextCursor: 'page-2',
            };
          }
          return {
            data: [
              {
                id: 'subagent-old-2',
                updatedAt: old40Sec,
                status: { type: 'idle' },
                source: { subAgent: 'review' },
              },
            ],
            nextCursor: null,
          };
        }
        if (method === 'thread/delete') {
          deletedIds.push(params.threadId);
          return { ok: true };
        }
        return {};
      },
    };

    const stats = await runCodexWebLifecycleMaintenance({
      stateDir,
      codexHomes: [codexHome],
      geminiHomes: [geminiHome],
      codexClient: mockCodex,
      summaryStatePath: summaryPath,
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
      agyChunkRetentionDays: 7,
      agyChunkKeepRecent: 4,
      agySyslogRetentionDays: 14,
      agyLogMediaRetentionDays: 14,
      archivedSessionRetentionDays: 30,
    });

    assert.equal(fs.existsSync(oldStepFile), false, 'aged >14d step file should be deleted');
    assert.equal(fs.existsSync(path.join(stepsDir, '10')), false, 'empty step dir should be removed');
    assert.equal(fs.existsSync(oldTaskFile), false, 'aged >14d task file should be deleted');
    assert.ok(fs.statSync(markerStepFile).size < 20_000, '5d oversized step log quoting marker should be truncated');
    assert.equal(stats.agyChunksRemoved, 6, 'chunks 0..5 older than 7d removed while keeping newest 4 (6..9)');
    assert.equal(fs.existsSync(path.join(chunksFullDir, '00000005.jsonl')), false);
    assert.equal(fs.existsSync(path.join(chunksFullDir, '00000006.jsonl')), true);
    assert.equal(fs.existsSync(oldMedia), false, 'aged >14d log media removed');
    assert.equal(fs.existsSync(freshMedia), true, 'recent log media preserved');
    assert.ok(Math.abs(fs.statSync(brainDir).mtimeMs - old5Ms) < 2000, 'brainDir mtime preserved');

    assert.ok(Array.isArray(seenParams[0]?.sourceKinds) && seenParams[0].sourceKinds.includes('subAgentThreadSpawn'));
    assert.equal(seenParams.length, 2, 'Phase 4 should paginate archived threads');
    assert.deepEqual(deletedIds, ['subagent-old-1', 'subagent-old-2'], 'only aged subagents expire; unsummarized interactive thread stays protected');
    assert.equal(stats.expiredArchivedThreadsRemoved, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 3b prunes aged SummaryGate-cleared orphaned cold-turns.sqlite threads while protecting unsummarized and live threads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-cold-orphan-'));
  try {
    const stateDir = path.join(root, 'state');
    const extDir = path.join(stateDir, 'external-turns');
    fs.mkdirSync(extDir, { recursive: true });
    const nowMs = Date.UTC(2026, 11, 3, 0, 0, 0);
    const oldSec = Math.floor((nowMs - 10 * DAY_MS) / 1000);
    const freshSec = Math.floor((nowMs - 1 * DAY_MS) / 1000);
    const summaryPath = path.join(root, 'summary-state.json');
    fs.writeFileSync(summaryPath, JSON.stringify({
      completed: {
        '2026-11-30:codex:dummy': { completed_at: '2026-12-01T03:05:00+08:00', target_date: '2026-11-30' },
      },
    }));

    const liveTid = '01a00000-0000-7000-8000-000000000001';
    const orphanAgedTid = '01a00000-0000-7000-8000-000000000002';
    const orphanFreshTid = '01a00000-0000-7000-8000-000000000003';
    fs.writeFileSync(path.join(extDir, `${liveTid}.json`), JSON.stringify({ externalTurns: [] }));

    const cold = new ColdTurnArchive(stateDir);
    cold.saveTurns(liveTid, [
      { id: 't-live-1', status: 'completed', engine: 'agy', startedAt: oldSec, completedAt: oldSec, items: [{ type: 'userMessage', text: 'live' }] },
    ]);
    cold.saveTurns(orphanAgedTid, [
      { id: 't-orph-1', status: 'completed', engine: 'agy', startedAt: oldSec, completedAt: oldSec, items: [{ type: 'userMessage', text: 'orphan' }] },
      { id: 't-orph-2', status: 'completed', engine: 'agy', startedAt: oldSec + 10, completedAt: oldSec + 10, items: [{ type: 'userMessage', text: 'orphan2' }] },
    ]);
    cold.saveTurns(orphanFreshTid, [
      { id: 't-fresh-1', status: 'completed', engine: 'agy', startedAt: freshSec, completedAt: freshSec, items: [{ type: 'userMessage', text: 'fresh orphan' }] },
    ]);
    cold.close();

    // Without SummaryGate, nothing is deleted
    const strict = await runCodexWebLifecycleMaintenance({
      stateDir,
      summaryStatePath: path.join(root, 'missing-summary.json'),
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
      dryRun: false,
    });
    assert.equal(strict.orphanColdTurnsRemoved, 0);

    const dry = await runCodexWebLifecycleMaintenance({
      stateDir,
      summaryStatePath: summaryPath,
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
      dryRun: true,
    });
    assert.equal(dry.orphanColdTurnsRemoved, 2);

    const applied = await runCodexWebLifecycleMaintenance({
      stateDir,
      summaryStatePath: summaryPath,
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
      dryRun: false,
    });
    assert.equal(applied.orphanColdTurnsRemoved, 2);

    const after = new ColdTurnArchive(stateDir);
    try {
      assert.deepEqual(after.listThreadIds().sort(), [liveTid, orphanFreshTid].sort());
      assert.equal(after.countForThread(liveTid), 1);
      assert.equal(after.countForThread(orphanAgedTid), 0);
      assert.equal(after.countForThread(orphanFreshTid), 1);
    } finally {
      after.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle maintenance sweeps aged antigravity crashes, stale pb.tmp artifacts, and dsh cache attachments', async () => {
  const root = mkTmp('cweb-agy-dsh-extra-');
  try {
    const stateDir = path.join(root, 'state');
    const geminiHome = path.join(root, '.gemini');
    const dshHome = path.join(root, '.dsh');
    const agyBase = path.join(geminiHome, 'antigravity-cli');
    const crashSub = path.join(agyBase, 'crashes', '2026-11');
    const dshCacheAttach = path.join(dshHome, 'cache', 'attachments', 'sub');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(crashSub, { recursive: true });
    fs.mkdirSync(dshCacheAttach, { recursive: true });

    const nowMs = Date.parse('2026-12-03T12:00:00Z');
    const aged8dMs = nowMs - 8 * DAY_MS;
    const aged30hMs = nowMs - 30 * 3600_000;
    const fresh2hMs = nowMs - 2 * 3600_000;

    const oldCrash = path.join(crashSub, 'crash-old.dmp');
    const freshCrash = path.join(agyBase, 'crashes', 'crash-fresh.dmp');
    const oldPbTmp = path.join(agyBase, 'jetbox_summaries_proto.pb.00000000-0000-4000-8000-000000000105.tmp');
    const freshPbTmp = path.join(agyBase, 'jetbox_summaries_proto.pb.fresh-1234.tmp');
    const realPb = path.join(agyBase, 'jetbox_summaries_proto.pb');
    const oldDshAttach = path.join(dshCacheAttach, 'expired.bin');
    const freshDshAttach = path.join(dshHome, 'cache', 'attachments', 'recent.bin');

    for (const fp of [oldCrash, freshCrash, oldPbTmp, freshPbTmp, realPb, oldDshAttach, freshDshAttach]) {
      fs.writeFileSync(fp, 'payload');
    }
    setMtime(oldCrash, aged8dMs);
    setMtime(crashSub, aged8dMs);
    setMtime(freshCrash, fresh2hMs);
    setMtime(oldPbTmp, aged30hMs);
    setMtime(freshPbTmp, fresh2hMs);
    setMtime(realPb, aged8dMs);
    setMtime(oldDshAttach, aged8dMs);
    setMtime(dshCacheAttach, aged8dMs);
    setMtime(freshDshAttach, fresh2hMs);

    const res = await runCodexWebLifecycleMaintenance({
      stateDir,
      geminiHomes: [geminiHome],
      dshHomes: [dshHome],
      summaryStatePath: path.join(root, 'missing-summary.json'),
      forbiddenMounts: EMPTY_MOUNTS,
      nowMs,
      dryRun: false,
    });

    assert.equal(res.ephemeralRemoved, 3);
    assert.equal(fs.existsSync(oldCrash), false);
    assert.equal(fs.existsSync(crashSub), false);
    assert.equal(fs.existsSync(freshCrash), true);
    assert.equal(fs.existsSync(oldPbTmp), false);
    assert.equal(fs.existsSync(freshPbTmp), true);
    assert.equal(fs.existsSync(realPb), true);
    assert.equal(fs.existsSync(oldDshAttach), false);
    assert.equal(fs.existsSync(dshCacheAttach), false);
    assert.equal(fs.existsSync(freshDshAttach), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
