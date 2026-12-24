import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { LocalCollections } from '../src/local-collections.mjs';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { createUsageCounter, inspectCollectionStorage, exclusiveCollectionAssets, verifyNativeRemoval } from '../src/collection-storage.mjs';
import { SubmittedInputs } from '../src/submitted-inputs.mjs';
import { HistoryAssets } from '../src/history-assets.mjs';
import { RolloverLinkStore } from '../src/thread-rollover.mjs';
import { SandboxHistory } from '../src/sandbox-history.mjs';
import { PushStore } from '../src/push-store.mjs';
import { Schedules } from '../src/schedules.mjs';
import { purgePendingSpoolForSessions } from '../src/sandbox-sessions.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oweb-usage-'));
  const stateDir = path.join(dir, 'state'), codexHome = path.join(dir, '.codex');
  fs.mkdirSync(codexHome);
  const bridge = new ExternalAgentBridge({ getStateDir: () => stateDir, env: { HOME: dir } });
  const cold = bridge.getColdArchive(stateDir);
  const inputs = new SubmittedInputs(path.join(stateDir, 'inputs'));
  const assets = new HistoryAssets(path.join(stateDir, 'assets'));
  const rolloverLinks = new RolloverLinkStore(path.join(stateDir, 'links.json'));
  const rolloverHistory = new SandboxHistory(path.join(stateDir, 'history.sqlite'));
  const notifications = new PushStore(stateDir);
  t.after(() => {
    notifications.close();
    rolloverHistory.close();
    bridge.closeColdArchives();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const deps = { stateDir, codexHome, bridge, cold, inputs, assets, rolloverLinks, rolloverHistory,
    notifications, registeredWorkspaces: new Set([dir]), modelSettings: {get: () => ({})}, neutral: {get: () => null} };
  const col = { id: 'c-demo', path: path.join(dir, 'projects', 'c-demo'), memory: { instructions: '仅用于测试' } };
  fs.mkdirSync(col.path, { recursive: true });
  return { deps, col, dir };
}

test('a zero-file collection measures neutral/native aliases, owned index rows, history and calls exactly once', async t => {
  const { deps, col } = fixture(t);
  const id = randomUUID(), alias = randomUUID();
  deps.neutral.get = tid => tid === id ? { id, codexThreadId: alias } : null;
  const db = new DatabaseSync(path.join(deps.codexHome, 'thread_history_1.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE thread_items(thread_id TEXT, item_json TEXT)');
  for (const tid of [alias, 'outside']) db.prepare('INSERT INTO thread_items VALUES (?,?)').run(tid, '工具调用');
  const file = path.join(deps.codexHome, 'archived_sessions', 'rollout-test-' + alias + '.jsonl');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({type:'session_meta',payload:{id:alias}}) + '\n');
  deps.rolloverLinks.link(id, {historyKey:'group'});
  deps.rolloverHistory.save('group','old',[{id:'turn',items:[{ type:'agentMessage',text:'保存的文本' }]}]);
  const logs = new DatabaseSync(path.join(deps.codexHome, 'logs_2.sqlite'));
  t.after(() => logs.close());
  logs.exec('CREATE TABLE logs(thread_id TEXT, feedback_log_body TEXT)');
  for (const tid of [alias, alias + '-other', null]) logs.prepare('INSERT INTO logs VALUES (?,?)').run(tid, '诊断' + alias);
  deps.notifications.watch('', id, 'local');
  deps.notifications.watch('', 'other', 'external');
  const plan = await inspectCollectionStorage(col, [id], deps);
  assert.equal(plan.totals.workspaceBytes, 0);
  assert.equal(plan.totals.nativeBytes, fs.statSync(file).size);
  assert.equal(plan.totals.indexBytes, Buffer.byteLength(alias + '工具调用'));
  assert.equal(plan.totals.logBytes, Buffer.byteLength(alias + '诊断' + alias));
  assert.equal(plan.totals.rolloverTurns, 1);
  assert.equal(plan.totals.threadCount, 1);
  assert.ok(plan.totals.activityBytes > 0);
  deps.notifications.removeThreads(col.id, plan.allIds);
  assert.equal(deps.notifications.threadBytes(col.id, plan.allIds), 0);
  assert.ok(deps.notifications.threadBytes('', new Set(['other'])) > 0);
  await assert.rejects(verifyNativeRemoval(plan, deps.codexHome), {code:'COLLECTION_STORAGE_INCOMPLETE'});
  assert.ok(fs.existsSync(file));
  db.prepare('DELETE FROM thread_items WHERE thread_id=?').run(alias);
  fs.unlinkSync(file);
  assert.equal(logs.prepare('SELECT count(*) AS n FROM logs').get().n, 3);
  await verifyNativeRemoval(plan, deps.codexHome);
  assert.deepEqual(logs.prepare('SELECT thread_id FROM logs ORDER BY rowid').all().map(row => row.thread_id), [alias + '-other', null]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM thread_items').get().n, 1);
});

test('cold-only history protects another thread’s engine session and upload until its last reference disappears', async t => {
  const {deps, col, dir} = fixture(t);
  const { cold, bridge, stateDir } = deps;
  const image = path.join(dir, '.cweb-uploads/upload-12345678/file-12345678-one.png');
  const db = path.join(dir, '.gemini/antigravity-cli/conversations/shared-session.db');
  for (const f of [db, image]) {
    fs.mkdirSync(path.dirname(f), {recursive:true});
    fs.writeFileSync(f, '12345');
  }
  for (const id of ['a','b']) cold.saveTurns(id, [{ turnId:'t-'+id, engine:'agy', sessionId:'shared-session',
    items:[{type:'userMessage',content:[{type:'localImage',path:image}]}] }]);
  const plan = await inspectCollectionStorage(col, ['a','b'], deps);
  assert.equal(plan.totals.coldTurns, 2);
  assert.equal(plan.totals.engineBytes, 5);
  assert.equal(plan.totals.attachmentBytes, 5);
  assert.deepEqual([...(await exclusiveCollectionAssets(plan,deps))], [image]);
  const one = await inspectCollectionStorage(col, ['a'], deps);
  assert.equal((await exclusiveCollectionAssets(one,deps)).size, 0);
  await bridge.deleteLedger('a', stateDir);
  assert.equal(cold.countForThread('a'), 0);
  assert.equal(cold.countForThread('b'), 1);
  assert.ok(fs.existsSync(db));
  await bridge.deleteLedger('b', stateDir);
  assert.equal(fs.existsSync(db), false);
});

test('a failed purge keeps membership for retry and blocks a simultaneous move, aliases and outside files stay safe', async t => {
  const {deps, dir} = fixture(t);
  const store = new LocalCollections({stateDir:deps.stateDir, defaultRoot:path.join(dir, 'collections')});
  await store.init();
  const col = await store.create({ name:'test' });
  const outside = path.join(dir, 'outside');
  fs.writeFileSync(outside, 'keep');
  fs.symlinkSync(outside, path.join(col.path, 'link'));
  const file = path.join(col.path, 'item');
  fs.writeFileSync(file, 'once');
  fs.linkSync(file, path.join(col.path, 'second'));
  const counter = createUsageCounter();
  await counter.tree('workspaceBytes', col.path);
  assert.equal(counter.totals.workspaceBytes, 4);
  await store.attachThread(col.id,'member');
  await assert.rejects(store.delete(col.id, 'test', { deleteThread: async () => {
    await assert.rejects(store.attachThread(col.id,'race'), {code:'COLLECTION_BUSY'});
    throw new Error('simulated disk failure');
  }}), /simulated/);
  const reopened = new LocalCollections({stateDir:deps.stateDir, defaultRoot:path.join(dir, 'collections')});
  await reopened.init();
  assert.deepEqual(reopened.getSync(col.id).threadIds, ['member']);
  await reopened.delete(col.id,'test',{ deleteThread: async () => {} });
  assert.equal(fs.readFileSync(outside,'utf8'), 'keep');
  assert.equal(fs.existsSync(col.path), false);
});

test('collection deletion purges AGY sidecars/summary index, turn_metadata, cross-scope schedules, and AGY pending spool without touching peers', async (t) => {
  const { deps, col, dir } = fixture(t);
  const { cold, bridge, stateDir, codexHome } = deps;
  const schedules = new Schedules(path.join(stateDir, 'schedules.sqlite'));
  t.after(() => schedules.close());
  deps.schedules = schedules;

  const colThread = randomUUID();
  const peerThread = randomUUID();
  const agyColSid = 'agy-col-session-1';
  const agyPeerSid = 'agy-peer-session-2';
  const cliDir = path.join(dir, '.gemini', 'antigravity-cli');
  const colDb = path.join(cliDir, 'conversations', `${agyColSid}.db`);
  const colAnn = path.join(cliDir, 'annotations', `${agyColSid}.pbtxt`);
  const colImp = path.join(cliDir, 'implicit', `${agyColSid}.pb`);
  const peerAnn = path.join(cliDir, 'annotations', `${agyPeerSid}.pbtxt`);
  for (const f of [colDb, colAnn, colImp, peerAnn]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '123456');
  }

  // AGY conversation_summaries.db with FTS5 and parents
  const sumDb = new DatabaseSync(path.join(cliDir, 'conversation_summaries.db'));
  t.after(() => sumDb.close());
  sumDb.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '');
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title);
    CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;
  `);
  for (const sid of [agyColSid, agyPeerSid]) {
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(sid, `Title ${sid}`);
    sumDb.prepare('INSERT INTO conversations_fts(conversation_id, title) VALUES (?, ?)').run(sid, `Body ${sid}`);
    sumDb.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(sid, 'root-parent');
  }

  // lifecycle-agy-compact-state.json
  const compactFile = path.join(stateDir, 'lifecycle-agy-compact-state.json');
  fs.writeFileSync(compactFile, JSON.stringify({
    [colDb]: { size: 6, mtimeMs: 1, compactedAt: 2 },
    [path.join(cliDir, 'conversations', `${agyPeerSid}.db`)]: { size: 6, mtimeMs: 1, compactedAt: 2 },
  }));

  // Codex turn_metadata_1.sqlite
  const tmDb = new DatabaseSync(path.join(codexHome, 'turn_metadata_1.sqlite'));
  t.after(() => tmDb.close());
  tmDb.exec(`
    CREATE TABLE turns (id INTEGER PRIMARY KEY, rollout TEXT NOT NULL, turn_id TEXT NOT NULL, position INTEGER NOT NULL, final_agent_ordinal INTEGER, UNIQUE(rollout, turn_id));
    CREATE TABLE facts (turn INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, fact_index INTEGER NOT NULL, item_id TEXT, payload BLOB, PRIMARY KEY(turn, ordinal, fact_index));
  `);
  const t1 = tmDb.prepare('INSERT INTO turns(rollout, turn_id, position) VALUES (?, ?, 0)').run(colThread, 'turn-1').lastInsertRowid;
  tmDb.prepare('INSERT INTO facts(turn, ordinal, fact_index, item_id, payload) VALUES (?, 0, 0, ?, ?)').run(t1, 'i1', Buffer.from('secret-fact'));
  const t2 = tmDb.prepare('INSERT INTO turns(rollout, turn_id, position) VALUES (?, ?, 0)').run(peerThread, 'turn-2').lastInsertRowid;
  tmDb.prepare('INSERT INTO facts(turn, ordinal, fact_index, item_id, payload) VALUES (?, 0, 0, ?, ?)').run(t2, 'i2', Buffer.from('keep-fact'));

  // Cross-scope schedule (scope = '') targeting colThread, plus unrelated schedule targeting peerThread
  const colJob = schedules.save('', '', {
    name: 'Global job bound to collection thread',
    prompt: 'ping',
    model: 'gpt-5',
    zone: 'Asia/Shanghai',
    kind: 'cron',
    cron: '0 9 * * *',
    targetThreadId: colThread,
    targetThreadTitle: 'Collection Chat',
  });
  const peerJob = schedules.save('', '', {
    name: 'Global job bound to peer thread',
    prompt: 'ping',
    model: 'gpt-5',
    zone: 'Asia/Shanghai',
    kind: 'cron',
    cron: '0 10 * * *',
    targetThreadId: peerThread,
    targetThreadTitle: 'Peer Chat',
  });

  // Cold turns referencing agyColSid & agyPeerSid
  cold.saveTurns(colThread, [{ turnId: 't-col', engine: 'agy', sessionId: agyColSid, items: [] }]);
  cold.saveTurns(peerThread, [{ turnId: 't-peer', engine: 'agy', sessionId: agyPeerSid, items: [] }]);

  // MemoryBridge pending spool items keyed by agyColSid, agyPeerSid, and distilled long-term memory
  const spoolDir = path.join(dir, 'mb-spool');
  const pendingDir = path.join(spoolDir, 'pending');
  fs.mkdirSync(pendingDir, { recursive: true });
  const colSpool = path.join(pendingDir, 'col.json');
  const peerSpool = path.join(pendingDir, 'peer.json');
  const distilledSpool = path.join(pendingDir, 'distilled.json');
  fs.writeFileSync(colSpool, JSON.stringify({ role: 'user', session_id: agyColSid, content: 'raw' }));
  fs.writeFileSync(peerSpool, JSON.stringify({ role: 'user', session_id: agyPeerSid, content: 'keep' }));
  fs.writeFileSync(distilledSpool, JSON.stringify({ role: 'assistant', session_id: agyColSid, metadata: { mode: 'sandbox_distilled' }, content: 'long-term' }));

  const plan = await inspectCollectionStorage(col, [colThread], deps);
  assert.equal(plan.totals.engineBytes, 18); // db + pbtxt + pb
  assert.ok(plan.totals.indexBytes > 0, 'turn_metadata_1.sqlite rows should be measured');
  assert.equal(plan.totals.scheduleCount, 1);

  await bridge.deleteLedger(colThread, stateDir, null, plan);
  assert.equal(fs.existsSync(colDb), false);
  assert.equal(fs.existsSync(colAnn), false);
  assert.equal(fs.existsSync(colImp), false);
  assert.equal(fs.existsSync(peerAnn), true);

  assert.equal(sumDb.prepare('SELECT count(*) AS n FROM conversation_summaries WHERE conversation_id=?').get(agyColSid).n, 0);
  assert.equal(sumDb.prepare('SELECT count(*) AS n FROM conversations_fts WHERE conversation_id=?').get(agyColSid).n, 0);
  assert.equal(sumDb.prepare('SELECT count(*) AS n FROM conversation_parents WHERE conversation_id=?').get(agyColSid).n, 0);
  assert.equal(sumDb.prepare('SELECT count(*) AS n FROM conversation_summaries WHERE conversation_id=?').get(agyPeerSid).n, 1);

  const compactAfter = JSON.parse(fs.readFileSync(compactFile, 'utf8'));
  assert.equal(Object.hasOwn(compactAfter, colDb), false);
  assert.equal(Object.hasOwn(compactAfter, path.join(cliDir, 'conversations', `${agyPeerSid}.db`)), true);

  assert.ok(plan.purgedSessionIds?.has(agyColSid));
  const spoolRemoved = purgePendingSpoolForSessions([...plan.allIds, ...(plan.purgedSessionIds || [])], { spoolDir });
  assert.equal(spoolRemoved, 1);
  assert.equal(fs.existsSync(colSpool), false);
  assert.equal(fs.existsSync(peerSpool), true);
  assert.equal(fs.existsSync(distilledSpool), true);

  await verifyNativeRemoval(plan, codexHome);
  assert.equal(tmDb.prepare('SELECT count(*) AS n FROM turns WHERE rollout=?').get(colThread).n, 0);
  assert.equal(tmDb.prepare('SELECT count(*) AS n FROM facts WHERE turn=?').get(t1).n, 0);
  assert.equal(tmDb.prepare('SELECT count(*) AS n FROM turns WHERE rollout=?').get(peerThread).n, 1);
  assert.equal(tmDb.prepare('SELECT count(*) AS n FROM facts WHERE turn=?').get(t2).n, 1);

  schedules.removeScope(col.id, plan.allIds);
  assert.equal(schedules.scopeStorage(col.id, plan.allIds).jobs, 0);
  assert.equal(schedules.list('').some((j) => j.id === colJob.id), false);
  assert.equal(schedules.list('').some((j) => j.id === peerJob.id), true);
});
