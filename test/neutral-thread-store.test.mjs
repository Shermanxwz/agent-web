import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NeutralThreadStore, neutralThreadStorePath } from '../src/neutral-thread-store.mjs';
import { ModelSettingsStore } from '../src/model-settings.mjs';
import { pruneStateArtifacts, collectKnownThreadIds } from '../src/state-maintenance.mjs';
import { purgeThreadArtifacts, runCodexWebLifecycleMaintenance } from '../src/lifecycle-maintenance.mjs';
import { ColdTurnArchive } from '../src/cold-turn-archive.mjs';
import { measureThreadFootprint } from '../src/thread-rollover.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-neutral-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('NeutralThreadStore CRUD, persistence, permissions, and fail-closed corrupt file guard', (t) => {
  const dir = makeTempDir(t);
  const storePath = neutralThreadStorePath(dir);
  const store = new NeutralThreadStore(storePath);

  const created = store.create({
    cwd: '/work/alpha',
    model: 'agy/gemini-4-argon',
    reasoningEffort: 'high',
    name: 'Alpha Thread',
  });
  assert.ok(created.id);
  assert.equal(created.engine, 'agy');
  assert.equal(created.model, 'agy/gemini-4-argon');
  assert.equal(created.reasoningEffort, 'high');
  assert.equal(created.name, 'Alpha Thread');
  assert.equal(created.archived, false);
  assert.equal(store.has(created.id), true);

  const mode = fs.statSync(storePath).mode & 0o777;
  assert.equal(mode, 0o600);

  store.rename(created.id, 'Alpha Renamed');
  store.touch(created.id, { preview: 'First user prompt', updatedAt: created.updatedAt + 10 });
  store.setArchived(created.id, true);
  store.attachCodexThread(created.id, 'codex-backing-1');

  // Reopen from disk to confirm durable atomic persistence + reverse index rebuild
  const reopened = new NeutralThreadStore(storePath);
  const loaded = reopened.get(created.id);
  assert.equal(loaded.name, 'Alpha Renamed');
  assert.equal(loaded.preview, 'First user prompt');
  assert.equal(loaded.archived, true);
  assert.equal(loaded.codexThreadId, 'codex-backing-1');
  assert.equal(reopened.findByCodexThreadId('codex-backing-1'), created.id);
  assert.equal(reopened.isAttachedCodexThread('codex-backing-1'), true);
  assert.equal(reopened.resolveCodexThreadId(created.id), 'codex-backing-1');

  const removed = reopened.remove(created.id);
  assert.equal(removed?.id, created.id);
  assert.equal(reopened.has(created.id), false);
  assert.equal(reopened.findByCodexThreadId('codex-backing-1'), null);

  // Corrupt file fails closed without wiping disk state
  fs.writeFileSync(storePath, '{corrupt json', 'utf8');
  assert.throws(() => new NeutralThreadStore(storePath), /unreadable|preserving/i);
  assert.equal(fs.readFileSync(storePath, 'utf8'), '{corrupt json');
});

test('NeutralThreadStore list supports archive partition, cwd, includedThreadIds, search, and cursor pagination', (t) => {
  const dir = makeTempDir(t);
  const store = new NeutralThreadStore(neutralThreadStorePath(dir));

  const t1 = store.create({ id: 'neutral-1', cwd: '/work/a', model: 'agy/gemini-4-argon', name: 'Budget Review', createdAt: 100 });
  const t2 = store.create({ id: 'neutral-2', cwd: '/work/b', model: 'dsh/deepseek-flash', name: 'Release Plan', createdAt: 200 });
  const t3 = store.create({ id: 'neutral-3', cwd: '/work/a', model: 'dsh/deepseek-v4', name: 'Archived Note', createdAt: 300 });
  store.setArchived(t3.id, true);

  const active = store.list({ archived: false, sortKey: 'updated_at', sortDirection: 'desc' });
  assert.deepEqual(active.data.map((r) => r.id), ['neutral-2', 'neutral-1']);

  const archived = store.list({ archived: true });
  assert.deepEqual(archived.data.map((r) => r.id), ['neutral-3']);

  assert.deepEqual(store.list({ cwd: '/work/a' }).data.map((r) => r.id), ['neutral-1']);
  assert.deepEqual(store.list({ cwd: ['/work/a', '/work/b'] }).data.map((r) => r.id), ['neutral-2', 'neutral-1']);
  assert.deepEqual(store.list({ includedThreadIds: [t1.id] }).data.map((r) => r.id), ['neutral-1']);
  assert.deepEqual(store.list({ includedThreadIds: [] }).data, []);

  // Search matches name/preview/id, NOT cwd
  assert.deepEqual(store.list({ searchTerm: 'budget' }).data.map((r) => r.id), ['neutral-1']);
  assert.deepEqual(store.list({ searchTerm: '/work/a' }).data, []);

  // Cursor pagination
  const page1 = store.list({ limit: 1 }, { paginate: true });
  assert.equal(page1.data.length, 1);
  assert.equal(page1.data[0].id, 'neutral-2');
  assert.ok(page1.nextCursor?.startsWith('cweb-neutral:'));

  const page2 = store.list({ limit: 1, cursor: page1.nextCursor }, { paginate: true });
  assert.equal(page2.data.length, 1);
  assert.equal(page2.data[0].id, 'neutral-1');
  assert.equal(page2.nextCursor, null);
});

test('NeutralThreadStore.mergeIntoListResult suppresses backing Codex sub-threads, folds recency, and respects native cursors/scopes', (t) => {
  const dir = makeTempDir(t);
  const store = new NeutralThreadStore(neutralThreadStorePath(dir));

  const n1 = store.create({ id: 'neutral-hybrid', cwd: '/work/app', model: 'agy/gemini-4-argon', name: 'Hybrid Session', createdAt: 100 });
  store.attachCodexThread(n1.id, 'codex-sub-99');

  const nativePage1 = {
    data: [
      { id: 'codex-pure-1', name: 'Pure Codex', cwd: '/work/app', updatedAt: 150, status: { type: 'idle' } },
      { id: 'codex-sub-99', name: '', preview: 'Latest GPT turn', cwd: '/work/app', updatedAt: 500, status: { type: 'active' } },
    ],
    nextCursor: 'native-cursor-2',
  };

  const merged1 = store.mergeIntoListResult(nativePage1, { archived: false, sortKey: 'updated_at', sortDirection: 'desc' });
  assert.deepEqual(merged1.data.map((r) => r.id), ['neutral-hybrid', 'codex-pure-1']);
  assert.equal(merged1.data[0].updatedAt, 500, 'folded newer updatedAt from backing Codex sub-thread');
  assert.equal(merged1.data[0].preview, 'Latest GPT turn', 'folded preview from backing Codex sub-thread');
  assert.equal(merged1.data[0].status?.type, 'active', 'folded active status from backing Codex sub-thread');
  assert.equal(merged1.nextCursor, 'native-cursor-2');

  // On a native page-2 cursor, neutral threads are NOT re-injected, while any leaked backing sub-thread row is still suppressed
  const nativePage2 = {
    data: [
      { id: 'codex-sub-99', name: '', cwd: '/work/app', updatedAt: 500 },
      { id: 'codex-older-2', name: 'Older Codex', cwd: '/work/app', updatedAt: 50 },
    ],
    nextCursor: null,
  };
  const merged2 = store.mergeIntoListResult(nativePage2, { archived: false, cursor: 'native-cursor-2' });
  assert.deepEqual(merged2.data.map((r) => r.id), ['codex-older-2']);

  // Codex-only scope filters pass includeNeutral: false
  const scoped = store.mergeIntoListResult({ data: [{ id: 'codex-pure-1', updatedAt: 150 }], nextCursor: null }, { currentAccountOnly: true }, { includeNeutral: false });
  assert.deepEqual(scoped.data.map((r) => r.id), ['codex-pure-1']);
});

test('Lifecycle cleanup covers neutral-threads temp files, backing Codex shell snapshots, Phase 4 protection, and Phase 4b archived neutral expiry', async (t) => {
  const root = makeTempDir(t);
  const stateDir = path.join(root, 'state');
  const codexHome = path.join(root, 'codex');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'shell_snapshots'), { recursive: true });

  // 1. pruneStateArtifacts cleans aged crashed neutral-threads.json.*.tmp only
  const storePath = neutralThreadStorePath(stateDir);
  const store = new NeutralThreadStore(storePath);
  store.create({ id: 'neutral-seed', cwd: root, model: 'agy/gemini-4-argon' });
  const staleTmp = path.join(stateDir, 'neutral-threads.json.99999.deadbeef.tmp');
  const freshTmp = path.join(stateDir, 'neutral-threads.json.99998.cafebabe.tmp');
  fs.writeFileSync(staleTmp, '{}');
  fs.writeFileSync(freshTmp, '{}');
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(staleTmp, twoHoursAgo, twoHoursAgo);
  const pruned = pruneStateArtifacts(stateDir);
  assert.equal(pruned.removed.includes(path.basename(staleTmp)), true);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(freshTmp), true);
  assert.equal(fs.existsSync(storePath), true);
  store.remove('neutral-seed');

  // 2. purgeThreadArtifacts cleans both neutral threadId and lazily-attached codexThreadId shell_snapshots
  const snapNeutral = path.join(codexHome, 'shell_snapshots', 'neutral-del.sh');
  const snapAttached = path.join(codexHome, 'shell_snapshots', 'codex-attached-del.sh');
  fs.writeFileSync(snapNeutral, '# neutral');
  fs.writeFileSync(snapAttached, '# attached');
  const purgeRes = await purgeThreadArtifacts({
    threadId: 'neutral-del',
    extraThreadIds: ['codex-attached-del'],
    codexHomes: [codexHome],
  });
  assert.equal(purgeRes.shellSnapshotsRemoved, 2);
  assert.equal(fs.existsSync(snapNeutral), false);
  assert.equal(fs.existsSync(snapAttached), false);

  // 3. Phase 4 backing-Codex protection + Phase 4b archived neutral expiry with strict SummaryGate parity
  const nowMs = Date.UTC(2026, 10, 29, 0, 0, 0);
  const nowSec = nowMs / 1000;
  const oldTs = nowSec - 40 * 86_400; // 2026-10-20
  const recentTs = nowSec - 5 * 86_400;

  // (a) Archived hybrid neutral thread whose Codex IS summarized, but AGY is NOT -> MUST BE PROTECTED (neither Phase 4 nor Phase 4b may delete!)
  store.create({ id: 'neutral-unsummarized-agy', cwd: root, model: 'agy/gemini-4-argon', createdAt: oldTs });
  store.attachCodexThread('neutral-unsummarized-agy', 'codex-backing-protected');
  store.setArchived('neutral-unsummarized-agy', true);
  fs.writeFileSync(path.join(stateDir, 'external-turns', 'neutral-unsummarized-agy.json'), JSON.stringify({
    threadId: 'neutral-unsummarized-agy',
    agySessionId: 'agy-unsummarized',
    externalTurns: [{ id: 't1', engine: 'agy', status: 'completed', items: [] }],
  }));

  // (b) Archived hybrid neutral thread whose BOTH Codex AND AGY are summarized -> Phase 4b deletes via official thread/delete + purges both snapshots!
  store.create({ id: 'neutral-summarized-hybrid', cwd: root, model: 'agy/gemini-4-argon', createdAt: oldTs });
  store.attachCodexThread('neutral-summarized-hybrid', 'codex-backing-ready');
  store.setArchived('neutral-summarized-hybrid', true);
  fs.writeFileSync(path.join(stateDir, 'external-turns', 'neutral-summarized-hybrid.json'), JSON.stringify({
    threadId: 'neutral-summarized-hybrid',
    agySessionId: 'agy-summarized',
    externalTurns: [{ id: 't2', engine: 'agy', status: 'completed', items: [] }],
  }));
  const snapHybridMain = path.join(codexHome, 'shell_snapshots', 'neutral-summarized-hybrid.sh');
  const snapHybridBack = path.join(codexHome, 'shell_snapshots', 'codex-backing-ready.sh');
  fs.writeFileSync(snapHybridMain, '# main');
  fs.writeFileSync(snapHybridBack, '# back');

  // (c) Aged 0-turn archived neutral draft -> expired cleanly
  store.create({ id: 'neutral-empty-aged', cwd: root, model: 'agy/gemini-4-argon', createdAt: oldTs });
  store.setArchived('neutral-empty-aged', true);

  // (d) Fresh archived neutral thread -> preserved
  store.create({ id: 'neutral-recent-archived', cwd: root, model: 'agy/gemini-4-argon', createdAt: recentTs });
  store.setArchived('neutral-recent-archived', true);

  // (e) Archived tiered thread with cold-archived Day-1 dsh turn unsummarized -> MUST BE PROTECTED even though Day-2 hot agy turn IS summarized under canonical 'antigravity'
  const day1Ts = oldTs - 86_400; // 2026-10-19
  store.create({ id: 'neutral-cold-dsh-unsummarized', cwd: root, model: 'agy/gemini-4-argon', createdAt: day1Ts });
  store.update('neutral-cold-dsh-unsummarized', { updatedAt: oldTs, archived: true });
  const cold = new ColdTurnArchive(stateDir);
  cold.saveTurns('neutral-cold-dsh-unsummarized', [{
    id: 'cold-m1', engine: 'dsh', model: 'dsh/deepseek-flash', sessionId: 'dsh-cold-unsummarized',
    startedAt: day1Ts, completedAt: day1Ts + 10, status: 'completed', items: [],
  }]);
  cold.close();
  fs.writeFileSync(path.join(stateDir, 'external-turns', 'neutral-cold-dsh-unsummarized.json'), JSON.stringify({
    threadId: 'neutral-cold-dsh-unsummarized',
    agySessionId: 'agy-summarized',
    externalTurns: [{ id: 'hot-a2', engine: 'agy', sessionId: 'agy-summarized', startedAt: oldTs, completedAt: oldTs + 5, status: 'completed', items: [] }],
  }));

  // 4. measureThreadFootprint includes lazily-attached codexThreadId rollout bytes
  const rolloutDir = path.join(codexHome, 'sessions', '2026', '10', '20');
  fs.mkdirSync(rolloutDir, { recursive: true });
  const fakeRollout = path.join(rolloutDir, 'rollout-2026-10-20T00-00-00-codex-backing-ready.jsonl');
  fs.writeFileSync(fakeRollout, '{"id":"codex-backing-ready"}\n'.repeat(20));
  const fpWithoutAttach = measureThreadFootprint({ threadId: 'neutral-summarized-hybrid', stateDir, codexHomes: [codexHome] });
  const fpWithAttach = measureThreadFootprint({ threadId: 'neutral-summarized-hybrid', codexThreadId: 'codex-backing-ready', stateDir, codexHomes: [codexHome] });
  assert.equal(fpWithoutAttach.rolloutBytes, 0);
  assert.ok(fpWithAttach.rolloutBytes > 500, 'footprint accounts for lazily-attached Codex rollout');

  const summaryPath = path.join(root, 'summary-state.json');
  const doneAt = new Date((oldTs + 3600) * 1000).toISOString();
  fs.writeFileSync(summaryPath, JSON.stringify({
    completed: {
      '2026-10-20:codex:codex-backing-protected': { completed_at: doneAt },
      '2026-10-20:codex:codex-backing-ready': { completed_at: doneAt },
      // Use canonical MemoryBridge agent key 'antigravity'
      '2026-10-20:antigravity:agy-summarized': { completed_at: doneAt },
    },
  }));

  const deletedCodexIds = [];
  const deletedLedgers = [];
  const mockCodex = {
    request: async (method, params) => {
      if (method === 'thread/list' && params?.archived) {
        return {
          data: [
            { id: 'codex-backing-protected', updatedAt: oldTs, status: { type: 'idle' }, cwd: root },
            { id: 'codex-backing-ready', updatedAt: oldTs, status: { type: 'idle' }, cwd: root },
          ],
        };
      }
      if (method === 'thread/delete') {
        deletedCodexIds.push(params.threadId);
        return { ok: true };
      }
      return {};
    },
  };
  const mockBridge = {
    deleteLedger: async (tid) => { deletedLedgers.push(tid); return { attachmentPaths: [], cwd: root }; },
    finishLedgerDeletion: async (tid, sdir) => { fs.rmSync(path.join(sdir, 'external-turns', `${tid}.json`), { force: true }); },
  };

  const stats = await runCodexWebLifecycleMaintenance({
    stateDir,
    codexHomes: [codexHome],
    codexClient: mockCodex,
    externalBridge: mockBridge,
    neutralThreadStore: store,
    summaryStatePath: summaryPath,
    nowMs,
    archivedSessionRetentionDays: 30,
  });

  // Protected hybrid thread & its backing Codex thread were NEVER touched!
  assert.equal(store.has('neutral-unsummarized-agy'), true);
  assert.equal(deletedCodexIds.includes('codex-backing-protected'), false);
  // Summarized hybrid thread was cleanly deleted via official Codex thread/delete + ledger + both snapshots!
  assert.deepEqual(deletedCodexIds, ['codex-backing-ready']);
  assert.equal(store.has('neutral-summarized-hybrid'), false);
  assert.equal(fs.existsSync(snapHybridMain), false);
  assert.equal(fs.existsSync(snapHybridBack), false);
  assert.equal(deletedLedgers.includes('neutral-summarized-hybrid'), true);
  // Aged empty archived draft was expired, fresh archived & cold-unsummarized kept!
  assert.equal(store.has('neutral-empty-aged'), false);
  assert.equal(store.has('neutral-recent-archived'), true);
  assert.equal(store.has('neutral-cold-dsh-unsummarized'), true, 'cold-archived unsummarized dsh turn blocks premature neutral thread expiry');
  assert.equal(stats.expiredArchivedNeutralThreadsRemoved, 2);
  assert.equal(stats.expiredArchivedThreadsRemoved, 2);
});

test('preference maintenance protects on-disk neutral threads and backing IDs without ledgers', t => {
  const dir = makeTempDir(t);
  const store = new NeutralThreadStore(neutralThreadStorePath(dir));
  store.create({ id: 'neutral-safe', cwd: dir, model: 'agy/gemini-4-argon' });
  store.attachCodexThread('neutral-safe', 'linked-codex');
  const settings = new ModelSettingsStore(path.join(dir, 'model-settings.json'));
  for (const threadId of ['neutral-safe', 'linked-codex', 'obsolete']) {
    settings.update({ threadId, model: 'gpt-5.4' });
  }
  const known = collectKnownThreadIds({ stateDirs: [dir] });
  assert.ok(known.complete);
  const result = settings.prune({ liveThreadIds: known.ids, now: Date.now() + 31 * 86_400_000 });
  assert.equal(result.removedThreads, 1);
  assert.deepEqual(Object.keys(settings.get().threads).sort(), ['linked-codex', 'neutral-safe']);
});
