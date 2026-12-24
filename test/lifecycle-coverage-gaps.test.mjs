import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCodexWebLifecycleMaintenance } from '../src/lifecycle-maintenance.mjs';
import { DotsStore } from '../src/companions/dots-store.mjs';
import { MuseStore } from '../src/companions/muse-store.mjs';

test('lifecycle maintenance covers collection logs_2.sqlite, idle runtime.stderr.log, deep dsh attachments and orphan projcache', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-gaps-'));
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const oldDate = new Date(nowMs - 20 * 86_400 * 1000);
  const twoDaysAgo = new Date(nowMs - 2 * 86_400 * 1000);

  const stateDir = path.join(base, 'state');
  const colRoot = path.join(base, 'col-1');
  const colGateway = path.join(colRoot, '.gateway');
  const colCodex = path.join(colRoot, 'home', '.codex');
  const colLogs = path.join(colRoot, 'logs');
  const dshHome = path.join(base, '.dsh');

  for (const d of [stateDir, colGateway, colCodex, colLogs, dshHome]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // 1. Collection logs/logs_2.sqlite (>3d rows pruned) + idle .gateway/runtime.stderr.log (>1 MiB, >24h)
  const colLogDb = path.join(colLogs, 'logs_2.sqlite');
  const db = new DatabaseSync(colLogDb);
  db.exec('CREATE TABLE logs (ts INTEGER, feedback_log_body TEXT)');
  db.prepare('INSERT INTO logs (ts, feedback_log_body) VALUES (?, ?)').run(nowSec - 5 * 86_400, 'old-log-payload');
  db.prepare('INSERT INTO logs (ts, feedback_log_body) VALUES (?, ?)').run(nowSec - 3600, 'fresh-log-payload');
  db.close();

  const stderrLog = path.join(colGateway, 'runtime.stderr.log');
  fs.writeFileSync(stderrLog, Buffer.alloc(1_200_000, 0x61));
  fs.utimesSync(stderrLog, twoDaysAgo, twoDaysAgo);

  // 2. Deep .dsh/attachments/v1/objects/<xx>/<sha256>
  const deepAttachDir = path.join(dshHome, 'attachments', 'v1', 'objects', '0a');
  fs.mkdirSync(deepAttachDir, { recursive: true });
  const oldAttach = path.join(deepAttachDir, '0a'.repeat(32));
  const freshAttach = path.join(deepAttachDir, '0b'.repeat(32));
  fs.writeFileSync(oldAttach, 'old-blob');
  fs.writeFileSync(freshAttach, 'fresh-blob');
  fs.utimesSync(oldAttach, oldDate, oldDate);

  // 3. .dsh/storages/session_projcache/sessions orphan .json vs live/referenced .json + stale .tmp
  const dshLiveSess = path.join(dshHome, 'sessions', 'default', 'session-live-1');
  fs.mkdirSync(dshLiveSess, { recursive: true });
  fs.writeFileSync(path.join(dshLiveSess, 'meta.json'), '{}');
  const projCache = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(projCache, { recursive: true });
  const liveCache = path.join(projCache, 'live-1.json');
  const orphanCache = path.join(projCache, 'dead-orphan-1.json');
  const staleTmp = path.join(projCache, '.dead.json.tmp');
  for (const p of [liveCache, orphanCache, staleTmp]) {
    fs.writeFileSync(p, '{"cached":true}');
    fs.utimesSync(p, oldDate, oldDate);
  }

  const res = await runCodexWebLifecycleMaintenance({
    stateDir,
    additionalStateDirs: [colGateway],
    codexHomes: [colCodex],
    dshHomes: [dshHome],
    summaryStatePath: null,
    nowMs,
  });

  assert.equal(res.sqliteLogsDeleted, 1);
  assert.equal(fs.statSync(stderrLog).size, 0);
  assert.equal(fs.existsSync(oldAttach), false);
  assert.equal(fs.existsSync(freshAttach), true);
  assert.equal(fs.existsSync(orphanCache), false);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(liveCache), true);

  fs.rmSync(base, { recursive: true, force: true });
});

test('DotsStore and MuseStore maintenance protect referenced media, report bytes_saved, and expire abandoned pending interactions and zombie runs', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-comp-maint-'));
  const nowMs = Date.now();
  const tenDaysAgoIso = new Date(nowMs - 20 * 86_400 * 1000).toISOString();
  const tenDaysAgoDate = new Date(nowMs - 20 * 86_400 * 1000);

  const dotsDir = path.join(base, 'dots');
  const dots = new DotsStore({ stateDir: dotsDir });
  await dots.init();
  const refMedia = path.join(dots.mediaDir, 'kept_ref.png');
  const unrefMedia = path.join(dots.mediaDir, 'unreferenced_old.png');
  fs.writeFileSync(refMedia, 'kept-bytes');
  fs.writeFileSync(unrefMedia, 'orphan-bytes');
  fs.utimesSync(refMedia, tenDaysAgoDate, tenDaysAgoDate);
  fs.utimesSync(unrefMedia, tenDaysAgoDate, tenDaysAgoDate);
  dots.addUserMessage({ threadId: 'main', text: 'with pic', attachments: [{ stored_name: 'kept_ref.png' }] });
  const dint = dots.createInteraction({ threadId: 'main', title: 'Old confirm' });
  dint.created_at = tenDaysAgoIso;
  dint.updated_at = tenDaysAgoIso;
  dots.state.runs.main.updated_at = tenDaysAgoIso;

  const dm = await dots.runMaintenance({ nowMs });
  assert.equal(dm.pruned_media, 1);
  assert.equal(dm.bytes_saved, Buffer.byteLength('orphan-bytes'));
  assert.equal(dm.expired_interactions, 1);
  assert.equal(dm.stale_runs_cleared, 1);
  assert.equal(fs.existsSync(refMedia), true);
  assert.equal(fs.existsSync(unrefMedia), false);
  assert.equal(dint.status, 'expired');
  assert.equal(dots.state.runs.main, undefined);

  const museDir = path.join(base, 'muse');
  const muse = new MuseStore({ stateDir: museDir });
  await muse.init();
  muse.addUserMessage({ threadId: 'main', text: 'hi' });
  const mint = muse.createInteraction({ threadId: 'main', title: 'Old muse confirm' });
  mint.created_at = tenDaysAgoIso;
  mint.updated_at = tenDaysAgoIso;
  muse.state.runs.main.updated_at = tenDaysAgoIso;

  const mm = await muse.runMaintenance({ nowMs });
  assert.equal(mm.expired_interactions, 1);
  assert.equal(mm.stale_runs_cleared, 1);
  assert.equal(mint.status, 'expired');
  assert.equal(muse.state.runs.main, undefined);

  fs.rmSync(base, { recursive: true, force: true });
});

test('Companions stores unlink exclusive thread media on deleteThread and sweep stale tmp + >30d terminal interactions', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-companions-del-'));
  try {
    const nowMs = Date.now();
    const old40dIso = new Date(nowMs - 40 * 86_400 * 1000).toISOString();
    const old2hDate = new Date(nowMs - 2 * 3600 * 1000);

    const dots = new DotsStore({ stateDir: path.join(base, 'dots') });
    await dots.init();
    const dt = dots.createThread('Temp Dots');
    fs.writeFileSync(path.join(dots.mediaDir, 'ex_d.png'), 'ex');
    fs.writeFileSync(path.join(dots.mediaDir, 'sh_d.png'), 'sh');
    dots.addUserMessage({ threadId: dt.id, text: 't1', attachments: [{ stored_name: 'ex_d.png' }, { stored_name: 'sh_d.png' }] });
    dots.addUserMessage({ threadId: 'main', text: 'm1', attachments: [{ stored_name: 'sh_d.png' }] });
    assert.equal(dots.deleteThread(dt.id), true);
    assert.equal(fs.existsSync(path.join(dots.mediaDir, 'ex_d.png')), false);
    assert.equal(fs.existsSync(path.join(dots.mediaDir, 'sh_d.png')), true);
    const di = dots.createInteraction({ threadId: 'main', title: 'Old' });
    di.status = 'resolved';
    di.updated_at = old40dIso;
    const dTmp = path.join(dots.stateDir, 'state.json.tmp.99.1');
    fs.writeFileSync(dTmp, 'x');
    fs.utimesSync(dTmp, old2hDate, old2hDate);
    const dm = await dots.runMaintenance({ nowMs });
    assert.equal(dm.pruned_interactions, 1);
    assert.equal(dm.stale_tmp_removed, 1);
    assert.equal(fs.existsSync(dTmp), false);

    const muse = new MuseStore({ stateDir: path.join(base, 'muse') });
    await muse.init();
    const mt = muse.createThread('Temp Muse');
    fs.writeFileSync(path.join(muse.mediaDir, 'ex_m.png'), 'exm');
    muse.addUserMessage({ threadId: mt.id, text: 'mt1', attachments: [{ stored_name: 'ex_m.png' }] });
    assert.equal(muse.deleteThread(mt.id), true);
    assert.equal(fs.existsSync(path.join(muse.mediaDir, 'ex_m.png')), false);
    const mi = muse.createInteraction({ threadId: 'main', title: 'OldM' });
    mi.status = 'expired';
    mi.updated_at = old40dIso;
    const mTmp = path.join(muse.stateDir, 'state.json.tmp.88.1');
    fs.writeFileSync(mTmp, 'x');
    fs.utimesSync(mTmp, old2hDate, old2hDate);
    const mm = await muse.runMaintenance({ nowMs });
    assert.equal(mm.pruned_interactions, 1);
    assert.equal(mm.stale_tmp_removed, 1);
    assert.equal(fs.existsSync(mTmp), false);
    await muse.flush();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
