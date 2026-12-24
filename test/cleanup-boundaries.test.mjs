import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {loadForbiddenMounts,isSafeLocalPath,runCodexWebLifecycleMaintenance} from '../src/lifecycle-maintenance.mjs';
import {rememberAttachmentWorkspace,loadAttachmentWorkspaces,pruneAttachmentWorkspaces,pruneAttachmentStaging,pruneTrackedAttachmentArtifacts} from '../src/attachment-maintenance.mjs';
function fixture(t){const d=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-cleanup-bounds-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d;}
function upload(ws){const f=path.join(ws,'.cweb-uploads','upload-test1234','file-test1234-original.txt');fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,'original');fs.utimesSync(f,1,1);return f;}

test('attachment GC cannot follow a symlink ancestor into another workspace',t=>{
 const d=fixture(t),real=path.join(d,'real'),file=upload(path.join(real,'project'));fs.symlinkSync(real,path.join(d,'alias'));
 assert.deepEqual(pruneAttachmentWorkspaces([path.join(d,'alias','project')]).removed,[]);assert.equal(fs.readFileSync(file,'utf8'),'original');
 assert.equal(isSafeLocalPath(path.join(d,'alias','missing')),false);
});
test('mount topology failure, bind roots and file mounts prevent deletion',t=>{
 const d=fixture(t),ws=path.join(d,'workspace'),f=upload(ws),mi=path.join(d,'mountinfo');
 fs.writeFileSync(mi,`1 0 0:1 / / rw - ext4 disk rw\n2 1 0:1 /private ${ws} rw - ext4 disk rw\n`);
 assert.deepEqual(pruneAttachmentWorkspaces([ws],{forbiddenMounts:loadForbiddenMounts(mi)}).removed,[]);
 assert.deepEqual(pruneAttachmentWorkspaces([ws],{forbiddenMounts:{prefixes:[],mountPoints:[f]}}).removed,[]);
 assert.deepEqual(pruneAttachmentWorkspaces([ws],{forbiddenMounts:loadForbiddenMounts(path.join(d,'missing'))}).removed,[]);
 assert.ok(fs.existsSync(f));
});
test('staging cleanup never recursively removes an unexpected directory',t=>{
 const d=fixture(t),child=path.join(d,'attachment-staging','upload-valid.tmp','project.txt');fs.mkdirSync(path.dirname(child),{recursive:true});fs.writeFileSync(child,'project');fs.utimesSync(path.dirname(child),1,1);
 assert.deepEqual(pruneAttachmentStaging(d),[]);assert.ok(fs.existsSync(child));
});
test('more than 256 attachment workspaces remain tracked and are reclaimed over bounded sweeps',t=>{
 const d=fixture(t),state=path.join(d,'state');const files=[];
 for(let i=0;i<257;i++){const ws=path.join(d,`ws-${i}`);files.push(upload(ws));rememberAttachmentWorkspace(state,ws);}
 assert.equal(loadAttachmentWorkspaces(state).length,257);
 pruneTrackedAttachmentArtifacts(state);assert.equal(files.filter(f=>fs.existsSync(f)).length,1);
 pruneTrackedAttachmentArtifacts(state);assert.equal(files.filter(f=>fs.existsSync(f)).length,0);
});
test('a corrupt workspace registry is preserved and surfaced rather than silently overwritten',t=>{
 const d=fixture(t),file=path.join(d,'attachment-workspaces.json');fs.writeFileSync(file,'broken');
 assert.throws(()=>rememberAttachmentWorkspace(d,path.join(d,'project')));assert.throws(()=>pruneTrackedAttachmentArtifacts(d));assert.equal(fs.readFileSync(file,'utf8'),'broken');
});
test('a newly added file survives the empty-batch removal race',t=>{
 const d=fixture(t),f=upload(d),batch=path.dirname(f),fresh=path.join(batch,'new.txt');const original=fs.rmdirSync;
 fs.rmdirSync=function(target,...args){if(target===batch)fs.writeFileSync(fresh,'new');return original.call(fs,target,...args);};
 try{pruneAttachmentWorkspaces([d]);}finally{fs.rmdirSync=original;}
 assert.equal(fs.readFileSync(fresh,'utf8'),'new');
});

test('orphan cleanup requires a receipt newer than the source, not just the same session/day',async t=>{
 const {SummaryGate}=await import('../src/lifecycle-maintenance.mjs');const d=fixture(t),file=path.join(d,'summary.json');
 fs.writeFileSync(file,JSON.stringify({completed:{'2026-11-16:antigravity:sid':{completed_at:'2026-11-16T10:00:00Z'}}}));
 const gate=SummaryGate.load(file);
 assert.equal(gate.allowsTs(Date.parse('2026-11-16T09:00:00Z')/1000,Date.now()/1000,{agent:'antigravity',sessionId:'sid'}),true);
 assert.equal(gate.allowsTs(Date.parse('2026-11-16T11:00:00Z')/1000,Date.now()/1000,{agent:'antigravity',sessionId:'sid'}),false);
 fs.writeFileSync(file,JSON.stringify({completed:{'2026-11-16:antigravity:sid':{}}}));
 assert.equal(SummaryGate.load(file).allowsTs(Date.parse('2026-11-16T09:00:00Z')/1000,Date.now()/1000,{agent:'antigravity',sessionId:'sid'}),false);
});

test('Phase 1 sysgen log truncation preserves parent dir mtime so SummaryGate reclaims summarized orphans',async t=>{
 const d=fixture(t),state=path.join(d,'state'),gh=path.join(d,'gemini'),summaryFile=path.join(d,'summary.json');
 fs.mkdirSync(path.join(state,'external-turns'),{recursive:true});
 const sid='agy-sysgen-old',brainDir=path.join(gh,'antigravity-cli','brain',sid),stepsDir=path.join(brainDir,'.system_generated','steps','1');
 fs.mkdirSync(stepsDir,{recursive:true});
 const outFile=path.join(stepsDir,'output.txt');
 fs.writeFileSync(outFile,'H'.repeat(80_000));
 const oldSec=Math.floor(Date.parse('2026-11-10T06:00:00Z')/1000),oldDate=new Date(oldSec*1000),nowMs=Date.parse('2026-11-17T10:00:00Z');
 fs.utimesSync(outFile,oldDate,oldDate);
 fs.utimesSync(stepsDir,oldDate,oldDate);
 fs.utimesSync(path.dirname(stepsDir),oldDate,oldDate);
 fs.utimesSync(path.join(brainDir,'.system_generated'),oldDate,oldDate);
 fs.utimesSync(brainDir,oldDate,oldDate);
 fs.writeFileSync(summaryFile,JSON.stringify({completed:{'2026-11-10:antigravity:agy-sysgen-old':{completed_at:'2026-11-10T19:05:00Z'}}}));
 const res=await runCodexWebLifecycleMaintenance({stateDir:state,geminiHomes:[gh],summaryStatePath:summaryFile,nowMs});
 assert.equal(res.ephemeralRemoved,1);
 assert.equal(res.orphanBrainRemoved,1);
 assert.equal(fs.existsSync(brainDir),false);
});

test('multi-day AGY transcript requires all dialogue days summarized and tolerates post-midnight DB close mtime',async t=>{
 const d=fixture(t),state=path.join(d,'state'),gh=path.join(d,'gemini'),summaryFile=path.join(d,'summary.json');
 fs.mkdirSync(path.join(state,'external-turns'),{recursive:true});
 const sid='agy-multiday-1',brainDir=path.join(gh,'antigravity-cli','brain',sid),logsDir=path.join(brainDir,'.system_generated','logs'),convDir=path.join(gh,'antigravity-cli','conversations');
 fs.mkdirSync(logsDir,{recursive:true});fs.mkdirSync(convDir,{recursive:true});
 const tFile=path.join(logsDir,'transcript_full.jsonl');
 fs.writeFileSync(tFile,[
  JSON.stringify({step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',created_at:'2026-11-13T10:00:00+08:00',content:'day one question'}),
  JSON.stringify({step_index:1,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',created_at:'2026-11-13T10:01:00+08:00',content:'day one answer'}),
  JSON.stringify({step_index:2,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',created_at:'2026-11-14T23:59:00+08:00',content:'day two late question'}),
  JSON.stringify({step_index:3,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',created_at:'2026-11-14T23:59:30+08:00',content:'day two answer'}),
 ].join('\n')+'\n');
 const tDate=new Date('2026-11-14T23:59:35+08:00');
 const dbCloseDate=new Date('2026-11-15T00:00:02+08:00');
 const dbPath=path.join(convDir,`${sid}.db`);
 const db=new DatabaseSync(dbPath);db.exec('CREATE TABLE steps(id INTEGER PRIMARY KEY); INSERT INTO steps VALUES (1);');db.close();
 fs.utimesSync(tFile,tDate,tDate);fs.utimesSync(logsDir,tDate,tDate);fs.utimesSync(path.dirname(logsDir),tDate,tDate);fs.utimesSync(brainDir,tDate,tDate);
 fs.utimesSync(dbPath,dbCloseDate,dbCloseDate);
 const nowMs=Date.parse('2026-11-19T12:00:00+08:00');
 fs.writeFileSync(summaryFile,JSON.stringify({completed:{'2026-11-14:antigravity:agy-multiday-1':{completed_at:'2026-11-15T03:05:00+08:00'}}}));
 const partial=await runCodexWebLifecycleMaintenance({stateDir:state,geminiHomes:[gh],summaryStatePath:summaryFile,nowMs});
 assert.equal(partial.orphanBrainRemoved,0);assert.equal(fs.existsSync(brainDir),true);assert.equal(fs.existsSync(dbPath),true);
 fs.writeFileSync(summaryFile,JSON.stringify({completed:{
  '2026-11-13:antigravity:agy-multiday-1':{completed_at:'2026-11-14T03:05:00+08:00'},
  '2026-11-14:antigravity:agy-multiday-1':{completed_at:'2026-11-15T03:05:00+08:00'},
 }}));
 const done=await runCodexWebLifecycleMaintenance({stateDir:state,geminiHomes:[gh],summaryStatePath:summaryFile,nowMs});
 assert.equal(done.orphanBrainRemoved,1);assert.equal(fs.existsSync(brainDir),false);assert.equal(fs.existsSync(dbPath),false);
});

test('empty 0-file 0-step AGY handshake shell is reclaimed without SummaryGate while 1-step unsummarized DB stays safe',async t=>{
 const d=fixture(t),state=path.join(d,'state'),gh=path.join(d,'gemini');
 fs.mkdirSync(path.join(state,'external-turns'),{recursive:true});
 const brainRoot=path.join(gh,'antigravity-cli','brain'),convDir=path.join(gh,'antigravity-cli','conversations');
 fs.mkdirSync(convDir,{recursive:true});
 const oldDate=new Date(Date.now()-5*86400*1000);
 const emptySid='agy-empty-shell',emptyBrain=path.join(brainRoot,emptySid),emptyDb=path.join(convDir,`${emptySid}.db`);
 fs.mkdirSync(path.join(emptyBrain,'.user_uploaded'),{recursive:true});
 const db0=new DatabaseSync(emptyDb);db0.exec("PRAGMA journal_mode=WAL; CREATE TABLE trajectory_meta(id TEXT); INSERT INTO trajectory_meta VALUES ('x'); CREATE TABLE steps(id INTEGER PRIMARY KEY);");db0.close();
 fs.utimesSync(path.join(emptyBrain,'.user_uploaded'),oldDate,oldDate);fs.utimesSync(emptyBrain,oldDate,oldDate);fs.utimesSync(emptyDb,oldDate,oldDate);
 const activeSid='agy-one-step',activeBrain=path.join(brainRoot,activeSid),activeDb=path.join(convDir,`${activeSid}.db`);
 fs.mkdirSync(activeBrain,{recursive:true});
 const db1=new DatabaseSync(activeDb);db1.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps(id INTEGER PRIMARY KEY); INSERT INTO steps VALUES (1);');db1.close();
 fs.utimesSync(activeBrain,oldDate,oldDate);fs.utimesSync(activeDb,oldDate,oldDate);
 const orphanSid='agy-orphan-sidecars',orphanWal=path.join(convDir,`${orphanSid}.db-wal`),orphanShm=path.join(convDir,`${orphanSid}.db-shm`);
 fs.writeFileSync(orphanWal,'');fs.writeFileSync(orphanShm,Buffer.alloc(32768));
 fs.utimesSync(orphanWal,oldDate,oldDate);fs.utimesSync(orphanShm,oldDate,oldDate);
 const dirtyWalSid='agy-dirty-wal',dirtyWal=path.join(convDir,`${dirtyWalSid}.db-wal`);
 fs.writeFileSync(dirtyWal,'uncheckpointed-wal-bytes');
 fs.utimesSync(dirtyWal,oldDate,oldDate);
 const res=await runCodexWebLifecycleMaintenance({stateDir:state,geminiHomes:[gh],summaryStatePath:path.join(d,'missing-summary.json')});
 assert.ok(res.deferred.includes('orphan_gc:summary_state_unavailable'));
 assert.equal(res.orphanBrainRemoved,2);
 assert.equal(fs.existsSync(emptyBrain),false);assert.equal(fs.existsSync(emptyDb),false);
 assert.equal(fs.existsSync(`${emptyDb}-wal`),false);assert.equal(fs.existsSync(`${emptyDb}-shm`),false);
 assert.equal(fs.existsSync(orphanWal),false);assert.equal(fs.existsSync(orphanShm),false);
 assert.equal(fs.existsSync(activeBrain),true);assert.equal(fs.existsSync(activeDb),true);
 assert.equal(fs.existsSync(`${activeDb}-wal`),false);assert.equal(fs.existsSync(`${activeDb}-shm`),false);
 assert.equal(Math.trunc(fs.lstatSync(activeDb).mtimeMs),oldDate.getTime());
 assert.equal(fs.existsSync(dirtyWal),true);
});

test('empty aged DSH parent directories are pruned while roots and fresh empty dirs stay',async t=>{
 const d=fixture(t),state=path.join(d,'state'),dh=path.join(d,'dsh');
 fs.mkdirSync(path.join(state,'external-turns'),{recursive:true});
 const dshRoot=path.join(dh,'sessions'),oldNs=path.join(dshRoot,'--old-ns--'),freshNs=path.join(dshRoot,'--fresh-ns--'),activeNs=path.join(dshRoot,'--active-ns--');
 const activeDshSess=path.join(activeNs,'sess-1'),activeDshFile=path.join(activeDshSess,'session.v4.jsonl.zstd');
 fs.mkdirSync(oldNs,{recursive:true});fs.mkdirSync(freshNs,{recursive:true});fs.mkdirSync(activeDshSess,{recursive:true});
 fs.writeFileSync(activeDshFile,'zstd-bytes');
 const oldDate=new Date(Date.now()-5*86400*1000);
 fs.utimesSync(oldNs,oldDate,oldDate);
 fs.utimesSync(activeDshFile,oldDate,oldDate);fs.utimesSync(activeDshSess,oldDate,oldDate);fs.utimesSync(activeNs,oldDate,oldDate);
 await runCodexWebLifecycleMaintenance({stateDir:state,dshHomes:[dh],summaryStatePath:path.join(d,'missing-summary.json')});
 assert.equal(fs.existsSync(dshRoot),true);assert.equal(fs.existsSync(oldNs),false);assert.equal(fs.existsSync(freshNs),true);
 assert.equal(fs.existsSync(activeDshFile),true);
});

test('empty or incomplete mount input blocks state sweeps and escaped mount points stay protected', t => {
  const dir = fixture(t);
  const file = path.join(dir, 'mountinfo');
  for (const data of ['', 'partial\n', '1 0 0:1 / / rw - ext4 disk rw\nincomplete\n']) {
    fs.writeFileSync(file, data);
    assert.equal(isSafeLocalPath(dir, loadForbiddenMounts(file)), false);
  }
  const special = path.join(dir, 'one two\tthree\\four');
  const mount = special.replaceAll('\\', '\\134').replaceAll('\t', '\\011').replaceAll(' ', '\\040');
  fs.writeFileSync(file, '1 0 0:1 / / rw - ext4 disk rw\n2 1 0:1 / ' + mount + ' rw - ext4 disk rw\n');
  const mounts = loadForbiddenMounts(file);
  assert.equal(isSafeLocalPath(dir, mounts), true);
  assert.equal(isSafeLocalPath(special, mounts), false);
});
