import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as flags } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { uploadRef } from '../public/conversation-file-refs.js';
import { ledgerReceiptFile } from './ledger-reference-scan.mjs';
import { createInterface } from 'node:readline';
import { extractTurnAttachmentPaths } from './cold-turn-archive.mjs';
import { isSafeLocalPath, loadForbiddenMounts } from './lifecycle-maintenance.mjs';

const validId = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$/;
const uuid = /-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/i;
const missing = e => e.code === 'ENOENT';
const failure = () => Object.assign(new Error('部分集合记录无法核对，请稍后重试。'), { status: 503, code: 'COLLECTION_STORAGE_INCOMPLETE' });

// Logical bytes of individually owned files and database payloads. Never bill
// an entire SQLite database to a collection or sum a cold turn twice.
export function createUsageCounter() {
  const mounts = loadForbiddenMounts();
  if (mounts.unavailable) throw failure();
  const seen = new Set(), visited = new Set(), deadline = Date.now() + 30_000;
  const totals = { workspaceBytes: 0, workspaceFiles: 0, nativeBytes: 0, indexBytes: 0, indexRows: 0, ledgerBytes: 0, hotTurns: 0,
    coldBytes: 0, coldTurns: 0, engineBytes: 0, attachmentBytes: 0, receiptBytes: 0,
    activityBytes: 0, logBytes: 0, rolloverBytes: 0, rolloverTurns: 0, metadataBytes: 0, files: 0, bytes: 0, truncated: false };
  let scanned = 0;
  const add = (bucket, amount) => {
    if (!Number.isSafeInteger(amount) || amount < 0) throw failure();
    totals[bucket] += amount;
    totals.bytes += amount;
  };
  const safe = file => isSafeLocalPath(file, mounts);
  const stat = async file => {
    if (!safe(file)) throw failure();
    try { return await fs.lstat(file); } catch (e) { if (!missing(e)) throw e; return null; }
  };
  async function walk(root, visit, maxDepth = 64, inventory = null) {
    const info = await stat(root);
    if (!info) return;
    const stack = [[root, info, 0]];
    while (stack.length) {
      if (++scanned > 100_000 || Date.now() > deadline) { totals.truncated = true; return; }
      const [file, st, depth] = stack.pop();
      if (inventory) inventory.set(file, entryIdentity(st));
      if (st.isFile()) { await visit(file, st); continue; }
      if (!st.isDirectory()) continue;
      if (depth >= maxDepth) { totals.truncated = true; continue; }
      const dir = await fs.opendir(file);
      for await (const entry of dir) {
        if (entry.isSymbolicLink() && !inventory) continue;
        const child = path.join(file, entry.name);
        if (mounts.mountPoints.includes(child)) throw failure();
        const sub = await fs.lstat(child).catch(e => { if (!missing(e)) throw e; });
        if (!sub) continue;
        if (sub.dev !== info.dev) throw failure();
        stack.push([child, sub, depth + 1]);
        if (scanned + stack.length > 100_000 || Date.now() > deadline) { totals.truncated = true; return; }
      }
    }
  }
  function count(bucket, st) {
    const identity = st.dev + ':' + st.ino;
    if (seen.has(identity)) return;
    seen.add(identity);
    add(bucket, st.size);
    totals.files++;
    if (bucket === 'workspaceBytes') totals.workspaceFiles++;
  }
  async function tree(bucket, target, inventory = null) {
    const key = path.resolve(target);
    if (visited.has(key)) return;
    visited.add(key);
    await walk(key, (_, st) => count(bucket, st), 64, inventory);
  }
  return { totals, stat, safe, add, count, walk, tree };
}

// Directory mtimes change when expected children are removed. Pin their
// identity, and pin the size and modification time of each individual file.
export function entryIdentity(st) {
  return [st.dev, st.ino, st.birthtimeMs, st.mode, ...(st.isDirectory() ? [] : [st.size, st.mtimeMs])].join(':');
}

export async function inspectWorkspace(counter, dir) {
  const inventory = new Map();
  await counter.tree('workspaceBytes', dir, inventory);
  const hash = createHash('sha256');
  for (const name of [...inventory.keys()].sort()) hash.update(JSON.stringify([name, inventory.get(name)]));
  return { inventory, workspaceRevision: hash.digest('hex') };
}

// Only real spawn edges qualify. A fork, another thread in the same cwd,
// or a tool output mentioning a parent id is not a child.
async function spawnParent(file, id) {
  const handle = await fs.open(file, flags.O_RDONLY | flags.O_NOFOLLOW);
  try {
    const chunk = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, 0);
    const header = chunk.subarray(0, bytesRead);
    if ((header.includes(10) || bytesRead < chunk.length) && !header.includes('"thread_spawn"')) return '';
    const lines = createInterface({ input: handle.createReadStream({ start: 0, end: 1024 * 1024, autoClose: false }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes('"thread_spawn"')) return '';
      const row = JSON.parse(line);
      const meta = row.type === 'session_meta' && row.payload;
      if (meta?.id !== id) return '';
      return meta.source?.subagent?.thread_spawn?.parent_thread_id || '';
    }
    return '';
  } finally { await handle.close(); }
}

async function scanRollouts(counter, codexHome, roots, excluded) {
  const rows = [], children = new Map();
  for (const sub of ['sessions', 'archived_sessions']) {
    await counter.walk(path.join(codexHome, sub), async (file, st) => {
      const id = uuid.exec(path.basename(file))?.[1];
      if (!id) return;
      const parent = roots.has(id) || excluded.has(id) ? '' : await spawnParent(file, id);
      if (parent) {
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(id);
      }
      rows.push({ id, file, st, parent });
    }, 6);
  }
  const ids = new Set(roots);
  for (const id of ids) for (const child of children.get(id) || []) ids.add(child);
  return { children: [...ids].filter(id => !roots.has(id)), rows: rows.filter(row => ids.has(row.id)), all: rows };
}

// Never interpret tool calls, generated text or arbitrary absolute paths as
// permission to delete a local file. Only the upload manager owns originals.
async function nativeAttachments(file, refs) {
  const handle = await fs.open(file, flags.O_RDONLY | flags.O_NOFOLLOW);
  try {
    const lines = createInterface({ input: handle.createReadStream({ autoClose: false }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes('/.cweb-uploads/') && !line.includes('localImage')) continue;
      let payload;
      try { payload = JSON.parse(line).payload; } catch { continue; }
      if (!payload) continue;
      const item = payload.type === 'item_completed' ? payload.item : payload;
      if (item?.type === 'user_message' || item?.type === 'userMessage' ||
          (item?.type === 'message' && item.role === 'user')) {
        for (const image of [...(item.local_images || []), ...(item.localImages || [])]) {
          if (typeof image === 'string' && uploadRef(image)) refs.add(image);
        }
        const turn = { items: [{ ...item, type: 'userMessage', text: item.message || item.text }] };
        for (const ref of extractTurnAttachmentPaths(turn)) refs.add(ref);
      }
    }
  } finally { await handle.close(); }
}

export async function inspectCollectionStorage(col, threadIds, {
  stateDir, codexHome, bridge, neutral, cold, inputs, assets, rolloverLinks, rolloverHistory,
  excluded = new Set(), modelSettings, registeredWorkspaces = new Set(), schedules, notifications,
}) {
  const counter = createUsageCounter();
  const { totals, add, tree } = counter;
  const roots = new Set(threadIds);
  for (const tid of threadIds) {
    const rec = neutral.get(tid);
    if (rec) add('metadataBytes', Buffer.byteLength(JSON.stringify(rec)));
    if (rec?.codexThreadId) roots.add(rec.codexThreadId);
  }
  const native = await scanRollouts(counter, codexHome, roots, excluded);
  const allIds = new Set([...roots, ...native.children]);
  if ([...allIds].some(id => excluded.has(id))) throw failure();
  const indexed = await readNativeIndexes(counter, codexHome, allIds);
  await threadTurnMetadataRows(counter, codexHome, allIds);
  await threadLogRows(counter, codexHome, allIds);
  const scheduleStats = schedules?.scopeStorage(col.id, allIds);
  totals.scheduleCount = scheduleStats?.jobs || 0;
  add('activityBytes', scheduleStats?.bytes || 0);
  add('activityBytes', notifications?.threadBytes(col.id, allIds) || 0);
  const settings = modelSettings.get();
  const records = [col, settings.scopes?.['collection:' + col.id]];
  const sessions = { agy: new Set(), dsh: new Set() };
  const assetsFound = new Set(), uploads = new Set(), images = new Set(), turnIds = new Set(), groups = new Set();
  const addSession = (engine, id) => {
    if (!id || !Object.hasOwn(sessions, engine)) return;
    if (typeof id !== 'string' || !validId.test(id)) throw failure();
    sessions[engine].add(id);
  };
  for (const row of native.rows) {
    counter.count('nativeBytes', row.st);
    await nativeAttachments(row.file, images);
  }
  for (const tid of allIds) {
    if (!validId.test(tid)) throw failure();
    records.push(settings.threads?.[tid]);
    const ledgerFile = bridge.ledgerPath(tid, stateDir);
    await tree('indexBytes', ledgerReceiptFile(ledgerFile, path.join(stateDir, 'lifecycle-references')));
    await tree('receiptBytes', path.join(stateDir, 'cleanup-receipts', path.basename(ledgerFile)));
    const st = await counter.stat(ledgerFile);
    if (st) {
      if (!st.isFile()) throw failure();
      counter.count('ledgerBytes', st);
      const ledger = await bridge.readLedger(tid, stateDir, { readonly: true });
      for (const engine of Object.keys(sessions)) addSession(engine, ledger?.[engine + 'SessionId']);
      totals.hotTurns += ledger?.externalTurns?.length || 0;
      for (const turn of ledger?.externalTurns || []) {
        if (turn.turnId || turn.id) turnIds.add(turn.turnId || turn.id);
        for (const id of [turn.sessionId, turn.engineSessionId, turn.nativeSessionId]) addSession(turn.engine, id);
        for (const file of extractTurnAttachmentPaths(turn)) images.add(file);
      }
    }
    const stats = cold.statsForThread(tid);
    add('coldBytes', stats.gzBytes);
    totals.coldTurns += stats.count;
    const refs = await cold.inspectThread(tid);
    for (const id of refs.turnIds) turnIds.add(id);
    for (const [engine, ids] of Object.entries(refs.sessionRefs)) for (const id of ids) addSession(engine, id);
    for (const file of refs.attachmentPaths) images.add(file);
    const inputFile = inputs.file(tid);
    await tree('receiptBytes', inputFile);
    for (const receipt of await inputs.read(tid)) {
      for (const item of receipt.input || []) if (item.type === 'localImage' && item.path) images.add(item.path);
    }
    const link = rolloverLinks.get(tid);
    if (link) { records.push(link); groups.add(link.historyKey); }
  }
  for (const key of groups) {
    const stats = rolloverHistory.statsForGroup(key);
    add('rolloverBytes', stats.bytes);
    totals.rolloverTurns += stats.count;
  }
  for (const item of records) if (item) add('metadataBytes', Buffer.byteLength(JSON.stringify(item)));
  for (const [engine, ids] of Object.entries(sessions)) {
    for (const id of ids) for (const file of await bridge.engineSessionPaths(engine, id)) await tree('engineBytes', file);
  }
  const external = path.join(stateDir, 'external-images');
  const inlineImages = new Map();
  if (turnIds.size && await counter.stat(external)) {
    for (const entry of await fs.readdir(external)) {
      const tid = [...turnIds].find(id => {
        if (!entry.startsWith(id)) return false;
        // Exact generated image suffixes, including steer legs and legacy names.
        return /^(?:-s\d+-\d+)?[-:](?:\d+|image|img)\.(?:png|jpe?g|gif|webp|avif)$/i.test(entry.slice(id.length));
      });
      if (!tid) continue;
      const file = path.join(external, entry);
      if (!(await counter.stat(file))?.isFile()) throw failure();
      inlineImages.set(file, tid);
      assetsFound.add(file);
      await tree('attachmentBytes', file);
    }
  }
  for (const file of images) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) continue;
    const managed = uploadRef(file);
    if (managed && registeredWorkspaces.has(managed.workspace) && counter.safe(file)) {
      assetsFound.add(file);
      uploads.add(file);
      await tree('attachmentBytes', file);
    }
    if (!counter.safe(assets.registeredRoot)) throw failure();
    for (const ref of await assets.storageFiles(file)) {
      assetsFound.add(file);
      await tree('attachmentBytes', ref);
    }
  }
  const workspace = await inspectWorkspace(counter, col.path);
  // Moved-out chats may be the only remaining reference to a workspace upload.
  // These paths are already counted with the directory. Check peers even when
  // no current member references the upload any more.
  for (const name of workspace.inventory.keys()) {
    if (uploadRef(name)) assetsFound.add(name);
  }
  const snaps = path.join(codexHome, 'shell_snapshots');
  if (await counter.stat(snaps)) {
    for (const name of await fs.readdir(snaps)) {
      if (allIds.has(name.split('.')[0])) await tree('receiptBytes', path.join(snaps, name));
    }
  }
  totals.threadCount = threadIds.length;
  totals.childCount = native.children.length;
  return { ...workspace, inlineImages, totals, native, indexed, allIds, assets: assetsFound, uploads, sessions, groups };
}

// Native indexes are owned by app-server. Read only the selected rows, never
// bill the entire shared database (or its WAL) to a single collection.
const indexes = {
  'state_5.sqlite': ['threads', 'thread_dynamic_tools', 'thread_attachments', 'guardian_review_feedback', 'thread_read_receipts'],
  'thread_history_1.sqlite': ['thread_turns', 'thread_items', 'thread_history_projection_state', 'thread_realtime_items'],
};
async function readNativeIndexes(counter, home, ids) {
  const indexed = new Set();
  if (!ids.size) return indexed;
  for (const [name, tables] of Object.entries(indexes)) {
    for (const root of [home, path.join(home, 'sqlite')]) {
      const file = path.join(root, name);
      if (!(await counter.stat(file))?.isFile()) continue;
      const db = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
      try {
        for (const table of tables) {
          const fields = db.prepare('PRAGMA table_info(' + table + ')').all();
          if (!fields.length) continue;
          const field = table === 'threads' ? 'id' : 'thread_id';
          if (!fields.some(f => f.name === field)) throw failure();
          const bytes = fields.map(f => 'coalesce(length(cast("' + f.name.replaceAll('"', '""') + '" as blob)),0)').join('+');
          const query = db.prepare('SELECT count(*) AS n, sum(' + bytes + ') AS size FROM ' + table + ' WHERE ' + field + '=?');
          for (const id of ids) {
            const { n, size } = query.get(id);
            if (!n) continue;
            indexed.add(id);
            counter.totals.indexRows += n;
            counter.add('indexBytes', size);
          }
        }
      } finally { db.close(); }
      break;
    }
  }
  return indexed;
}

// The lifecycle cleaner already manages this diagnostic log. It is separate
// from native history. Never infer ownership from text, timestamp or PID.
async function threadLogRows(counter, home, ids, purge = false) {
  if (!ids.size) return;
  const params = JSON.stringify([...ids]);
  for (const dir of [home, path.join(home, 'sqlite')]) {
    const file = path.join(dir, 'logs_2.sqlite');
    const st = await counter.stat(file);
    if (!st) continue;
    if (!st.isFile() || st.nlink !== 1) throw failure();
    for (const suffix of ['-shm', '-wal', '-journal']) {
      const sidecar = await counter.stat(file + suffix);
      if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1)) throw failure();
    }
    const db = new DatabaseSync(file, { readOnly: !purge, timeout: 2500 });
    try {
      const fields = db.prepare('PRAGMA table_info(logs)').all();
      if (!fields.some(field => field.name === 'thread_id')) continue;
      const match = 'thread_id COLLATE BINARY IN (SELECT value FROM json_each(?))';
      if (purge) {
        db.prepare('DELETE FROM logs WHERE ' + match).run(params);
        if (db.prepare('SELECT 1 FROM logs WHERE ' + match + ' LIMIT 1').get(params)) throw failure();
      } else {
        const size = fields.map(field => 'coalesce(length(cast("' + field.name.replaceAll('"', '""') + '" as blob)),0)').join('+');
        const row = db.prepare('SELECT sum(' + size + ') AS bytes FROM logs WHERE ' + match).get(params);
        counter.add('logBytes', row.bytes || 0);
      }
    } finally { db.close(); }
  }
}

async function threadTurnMetadataRows(counter, home, ids, purge = false) {
  if (!ids.size) return;
  const params = JSON.stringify([...ids]);
  for (const dir of [home, path.join(home, 'sqlite')]) {
    const file = path.join(dir, 'turn_metadata_1.sqlite');
    const st = await counter.stat(file);
    if (!st) continue;
    if (!st.isFile() || st.nlink !== 1) throw failure();
    for (const suffix of ['-shm', '-wal', '-journal']) {
      const sidecar = await counter.stat(file + suffix);
      if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1)) throw failure();
    }
    const db = new DatabaseSync(file, { readOnly: !purge, timeout: 2500 });
    try {
      const turnFields = db.prepare('PRAGMA table_info(turns)').all();
      if (!turnFields.some((field) => field.name === 'rollout')) continue;
      const match = 'rollout COLLATE BINARY IN (SELECT value FROM json_each(?))';
      if (purge) {
        db.exec('PRAGMA foreign_keys = ON');
        db.prepare('DELETE FROM turns WHERE ' + match).run(params);
        if (db.prepare('SELECT 1 FROM turns WHERE ' + match + ' LIMIT 1').get(params)) throw failure();
      } else {
        const turnSize = turnFields.map((f) => 'coalesce(length(cast("' + f.name.replaceAll('"', '""') + '" as blob)),0)').join('+');
        const turnRow = db.prepare('SELECT count(*) AS n, sum(' + turnSize + ') AS bytes FROM turns WHERE ' + match).get(params);
        if (turnRow?.n) {
          counter.totals.indexRows += turnRow.n;
          counter.add('indexBytes', turnRow.bytes || 0);
        }
        const factFields = db.prepare('PRAGMA table_info(facts)').all();
        if (factFields.some((field) => field.name === 'turn')) {
          const factSize = factFields.map((f) => 'coalesce(length(cast("' + f.name.replaceAll('"', '""') + '" as blob)),0)').join('+');
          const factRow = db.prepare('SELECT count(*) AS n, sum(' + factSize + ') AS bytes FROM facts WHERE turn IN (SELECT id FROM turns WHERE ' + match + ')').get(params);
          if (factRow?.n) {
            counter.totals.indexRows += factRow.n;
            counter.add('indexBytes', factRow.bytes || 0);
          }
        }
      }
    } finally { db.close(); }
    break;
  }
}

export async function verifyNativeRemoval(plan, codexHome) {
  const counter = createUsageCounter();
  const remains = await readNativeIndexes(counter, codexHome, plan.allIds);
  if (remains.size) throw failure();
  for (const row of plan.native.rows) {
    const current = await counter.stat(row.file);
    if (!current) continue;
    // Migrated subagent rollouts may have no native index at all. Only
    // unlink a verified, unchanged spawn child, never a root or foreign fork.
    if (!row.parent || plan.indexed.has(row.id) || !plan.allIds.has(row.parent)
      || !current.isFile() || current.nlink !== 1
      || ['dev', 'ino', 'mtimeMs', 'size'].some(k => current[k] !== row.st[k])
      || await spawnParent(row.file, row.id) !== row.parent) throw failure();
    await fs.unlink(row.file);
  }
  await threadTurnMetadataRows(counter, codexHome, plan.allIds, true);
  await threadLogRows(counter, codexHome, plan.allIds, true);
}

// Shared originals must survive a fork or a move out of the collection. Run
// this more expensive cross-check only on explicit, confirmed deletion.
export async function exclusiveCollectionAssets(plan, { stateDir, bridge, cold, inputs }) {
  const owned = new Set(plan.assets);
  const deadline = Date.now() + 45_000;
  if (!owned.size) return owned;
  const counter = createUsageCounter();
  const lookForPeers = async file => {
    if (!owned.size || !file.endsWith('.json') && !file.endsWith('.jsonl')) return;
    const handle = await fs.open(file, flags.O_RDONLY | flags.O_NOFOLLOW);
    try {
      const input = handle.createReadStream({ autoClose: false, encoding: 'utf8', highWaterMark: 256 * 1024 });
      const keys = [...owned].map(f => [f, JSON.stringify(f).slice(1,-1)]);
      for (const [image, turnId] of plan.inlineImages || []) {
        if (owned.has(image)) keys.push([image, JSON.stringify(turnId)]);
      }
      const overlap = keys.reduce((max, [, key]) => Math.max(max, key.length), 0);
      let tail = '';
      for await (const chunk of input) {
        if (Date.now() > deadline) throw failure();
        const text = tail + chunk;
        for (const [file, key] of keys) if (text.includes(key)) owned.delete(file);
        if (!owned.size) break;
        tail = text.slice(-overlap);
      }
    } finally { await handle.close(); }
  };
  const ignored = new Set();
  for (const tid of plan.allIds) {
    ignored.add(bridge.ledgerPath(tid, stateDir));
    ignored.add(inputs.file(tid));
  }
  for (const root of [bridge.ledgerDir(stateDir), inputs.root]) {
    await counter.walk(root, async file => { if (!ignored.has(file)) await lookForPeers(file); }, 1);
  }
  for (const { id, file } of plan.native.all) if (!plan.allIds.has(id)) await lookForPeers(file);
  for (const id of cold.threadIds()) {
    if (!owned.size) break;
    if (!plan.allIds.has(id)) {
      if (Date.now() > deadline) throw failure();
      const refs = await cold.inspectThread(id);
      for (const file of refs.attachmentPaths) owned.delete(file);
      for (const [image, turnId] of plan.inlineImages || []) {
        if (refs.turnIds.includes(turnId)) owned.delete(image);
      }
    }
  }
  if (counter.totals.truncated) throw failure();
  return owned;
}
