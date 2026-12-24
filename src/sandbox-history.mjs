import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { cleanRelayedUserText } from './memorybridge-spool.mjs';

function messageText(item) {
  const text = typeof item.text === 'string' ? item.text : (item.content || [])
    .filter(block => typeof block === 'string' || ['text','input_text','output_text'].includes(block?.type))
    .map(block => typeof block === 'string' ? block : block.text || '').join('\n');
  return item.type === 'userMessage' ? cleanRelayedUserText(text) : text;
}
export function archiveTextTurns(cycleId, turns) {
  const rows = turns.map((turn, index) => {
    const id = `sb-${crypto.createHash('sha256').update(`${cycleId}:${turn.id || turn.turnId || index}`).digest('hex').slice(0,32)}`;
    const items = (turn.items || []).filter(item => ['userMessage','agentMessage'].includes(item?.type))
      .map((item, i) => ({ id: `${id}-${i}`, type: item.type, text: messageText(item),
        ...(item.type === 'agentMessage' && item.phase ? {phase:item.phase} : {}) }))
      .filter(item => item.text);
    return {id, startedAt:turn.startedAt || null, completedAt:turn.completedAt || null,
      status:turn.status === 'inProgress' ? 'interrupted' : turn.status || 'completed', items};
  }).filter(turn => turn.items.length);
  return [...new Map(rows.map(row => [row.id,row])).values()];
}

// Web-owned archive, separate from native engine databases and model context.
// Immutable cycle receipts + SQLite FULL durability precede engine deletion.
export class SandboxHistory {
  constructor(file) { this.file = path.resolve(file); this.database = null; }
  db() {
    if (this.database) return this.database;
    fs.mkdirSync(path.dirname(this.file), {recursive:true,mode:0o700});
    const db = new DatabaseSync(this.file);
    fs.chmodSync(this.file, 0o600);
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS cycles (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, committed_at INTEGER NOT NULL, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, cycle_id TEXT NOT NULL, group_id TEXT NOT NULL, ordinal INTEGER NOT NULL, started_at REAL NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS turns_group ON turns(group_id,started_at,ordinal);
      CREATE INDEX IF NOT EXISTS turns_cycle ON turns(cycle_id,ordinal);`);
    this.database = db; return db;
  }
  save(groupId, cycleId, turns, now = Date.now()) {
    const rows = archiveTextTurns(cycleId, turns), encoded = rows.map(row => JSON.stringify(row));
    if (encoded.reduce((n,text)=>n+text.length,0)>16_000_000) throw new Error('Text archive exceeds cycle budget; originals retained');
    const digest = crypto.createHash('sha256').update(encoded.join('\n')).digest('hex');
    const db = this.db(), prior = db.prepare('SELECT group_id,digest FROM cycles WHERE id=?').get(cycleId);
    if (prior) {
      if (prior.group_id !== groupId || prior.digest !== digest) throw new Error('Sandbox archive receipt conflicts with source; keeping originals');
      return {groupId,cycleId,turns:rows.length,digest};
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const insert = db.prepare('INSERT INTO turns VALUES(?,?,?,?,?,?)');
      rows.forEach((row,index) => {let timestamp=Number(row.startedAt || row.completedAt || now); if(timestamp>1e12)timestamp/=1000;
        insert.run(row.id,cycleId,groupId,index,timestamp,encoded[index]);});
      db.prepare('INSERT INTO cycles VALUES(?,?,?,?)').run(cycleId,groupId,now,digest);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return {groupId,cycleId,turns:rows.length,digest};
  }
  metadata(groupId) {
    if (!groupId || (!this.database && !fs.existsSync(this.file))) return [];
    return this.db().prepare('SELECT id,started_at FROM turns WHERE group_id=? ORDER BY started_at,ordinal,id').all(groupId)
      .map(row => {const store=this;return {id:row.id,startedAt:row.started_at,get source(){return store.turn(groupId,row.id)}};});
  }
  turn(groupId, turnId) {
    if (!groupId || (!this.database && !fs.existsSync(this.file))) return null;
    const row=this.db().prepare('SELECT data FROM turns WHERE group_id=? AND id=?').get(groupId,turnId);
    return row ? JSON.parse(row.data) : null;
  }
  search(groupId, query) {
    if (!groupId || !query || (!this.database && !fs.existsSync(this.file))) return [];
    // Search text archives only. It never feeds archived content to an engine.
    return this.db().prepare('SELECT data FROM turns WHERE group_id=? AND instr(lower(data),lower(?))>0 ORDER BY started_at,ordinal').all(groupId,query).map(row=>JSON.parse(row.data));
  }
  statsForGroup(groupId) {
    if (!groupId || !fs.existsSync(this.file)) return { count: 0, bytes: 0 };
    return this.db().prepare('SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(data AS BLOB))),0) AS bytes FROM turns WHERE group_id=?').get(groupId);
  }
  remove(groupId) {
    if (!groupId || (!this.database && !fs.existsSync(this.file))) return;
    const db=this.db(); db.exec('BEGIN IMMEDIATE');
    try {db.prepare('DELETE FROM turns WHERE group_id=?').run(groupId);db.prepare('DELETE FROM cycles WHERE group_id=?').run(groupId);db.exec('COMMIT');}
    catch(error){db.exec('ROLLBACK');throw error;}
  }
  pruneOrphanGroups(liveGroupIds) {
    if (!liveGroupIds || (!this.database && !fs.existsSync(this.file))) return 0;
    const live = liveGroupIds instanceof Set ? liveGroupIds : new Set(liveGroupIds);
    const db = this.db();
    const groups = db.prepare('SELECT DISTINCT group_id FROM cycles UNION SELECT DISTINCT group_id FROM turns').all()
      .map((row) => String(row.group_id || '')).filter((id) => id && !live.has(id));
    if (groups.length === 0) return 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const delTurns = db.prepare('DELETE FROM turns WHERE group_id=?');
      const delCycles = db.prepare('DELETE FROM cycles WHERE group_id=?');
      for (const gid of groups) { delTurns.run(gid); delCycles.run(gid); }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return groups.length;
  }
  close() {this.database?.close();this.database=null;}
}
