import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCodexWebLifecycleMaintenance } from '../src/lifecycle-maintenance.mjs';
import { SandboxHistory } from '../src/sandbox-history.mjs';

test('lifecycle maintenance compacts thread_history_1.sqlite freelist without altering rows', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-maint-coverage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDir = path.join(dir, 'state');
  const codexHome = path.join(dir, '.codex');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  const nowMs = Date.now();

  // Build a realistic thread_history_1.sqlite with >16 MiB and >15% dead freelist pages.
  const historyDbPath = path.join(codexHome, 'thread_history_1.sqlite');
  const db = new DatabaseSync(historyDbPath);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE thread_items (id INTEGER PRIMARY KEY, body TEXT);');
  const ins = db.prepare('INSERT INTO thread_items(id, body) VALUES (?, ?)');
  const payload = 'A'.repeat(65_536);
  db.exec('BEGIN');
  for (let i = 1; i <= 320; i += 1) ins.run(i, payload);
  db.exec('COMMIT');
  db.exec('DELETE FROM thread_items WHERE id > 20');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();

  const beforeSize = fs.statSync(historyDbPath).size;
  assert.ok(beforeSize > 18 * 1024 * 1024, `expected bloated sqlite >18MB, got ${beforeSize}`);

  const dry = await runCodexWebLifecycleMaintenance({
    stateDir,
    codexHomes: [codexHome],
    dryRun: true,
    nowMs,
  });
  assert.equal(dry.codexHistoryCompacted, 1);
  assert.ok(dry.sqliteBytesSaved >= 16 * 1024 * 1024);

  const applied = await runCodexWebLifecycleMaintenance({
    stateDir,
    codexHomes: [codexHome],
    dryRun: false,
    nowMs,
  });
  assert.equal(applied.codexHistoryCompacted, 1);
  assert.ok(applied.sqliteBytesSaved >= 16 * 1024 * 1024);

  const afterSize = fs.statSync(historyDbPath).size;
  assert.ok(afterSize < beforeSize - 16 * 1024 * 1024, `expected compaction: before=${beforeSize} after=${afterSize}`);
  const verifyDb = new DatabaseSync(historyDbPath, { readOnly: true });
  const remaining = verifyDb.prepare('SELECT COUNT(*) AS cnt FROM thread_items').get().cnt;
  verifyDb.close();
  assert.equal(remaining, 20);
});

test('SandboxHistory.pruneOrphanGroups removes deleted sandbox groups while keeping live ones', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-sb-prune-'));
  try {
    const sh = new SandboxHistory(path.join(tmp, 'sandbox-history.sqlite'));
    sh.save('live-group', 'cyc-1', [{ id: 't1', items: [{ type: 'userMessage', text: 'hello' }] }]);
    sh.save('orphan-group', 'cyc-2', [{ id: 't2', items: [{ type: 'userMessage', text: 'old' }] }]);
    const pruned = sh.pruneOrphanGroups(new Set(['live-group']));
    assert.equal(pruned, 1);
    assert.equal(sh.metadata('live-group').length, 1);
    assert.equal(sh.metadata('orphan-group').length, 0);
    sh.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runCodexWebLifecycleMaintenance prunes aged AGY cweb_chatgpt_* ephemeral MCP dirs only', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-agy-mcp-'));
  try {
    const geminiHome = path.join(tmp, '.gemini');
    const mcpRoot = path.join(geminiHome, 'antigravity-cli', 'mcp');
    const canonical = path.join(mcpRoot, 'cweb_chatgpt');
    const probe = path.join(mcpRoot, 'cweb_probe');
    const fresh = path.join(mcpRoot, 'cweb_chatgpt_abcdef12');
    const aged = path.join(mcpRoot, 'cweb_chatgpt_04c06dc9');
    for (const d of [canonical, probe, fresh, aged]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'instructions.md'), 'test');
    }
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(path.join(aged, 'instructions.md'), oldTime, oldTime);
    fs.utimesSync(aged, oldTime, oldTime);
    fs.utimesSync(path.join(canonical, 'instructions.md'), oldTime, oldTime);
    fs.utimesSync(canonical, oldTime, oldTime);
    fs.utimesSync(path.join(probe, 'instructions.md'), oldTime, oldTime);
    fs.utimesSync(probe, oldTime, oldTime);

    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const report = await runCodexWebLifecycleMaintenance({
      stateDirs: [stateDir],
      codexHomes: [],
      geminiHomes: [geminiHome],
      dshHomes: [],
      dryRun: false,
      summaryGate: false,
    });
    assert.equal(report.agyMcpCacheRemoved, 1);
    assert.equal(fs.existsSync(aged), false);
    assert.equal(fs.existsSync(canonical), true);
    assert.equal(fs.existsSync(probe), true);
    assert.equal(fs.existsSync(fresh), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server.mjs persists geminiMaintenance and checkpoints taskNotifications WAL', () => {
  const srv = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  assert.match(srv, /result\.geminiMaintenance\s*\?\s*\{\s*geminiMaintenance:\s*result\.geminiMaintenance\s*\}/);
  assert.match(srv, /checkpointDb\(taskNotifications\?\.store\?\.db\)/);
  assert.match(srv, /sandboxHistory\.pruneOrphanGroups\(liveGroups\)/);
});
