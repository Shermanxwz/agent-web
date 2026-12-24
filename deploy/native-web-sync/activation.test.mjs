import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {digest,fail,manifest} from './lib.mjs';
const source=fs.readFileSync(new URL('./receiver.mjs',import.meta.url),'utf8');
const start=source.indexOf('async function activate(){'),end=source.indexOf('\nasync function ready()',start);
function fixture(options={}){
  const state=fs.mkdtempSync(path.join(os.tmpdir(),'native-sync-activation-')),root=path.join(state,'live'),staged=path.join(state,'next');
  fs.mkdirSync(root);fs.mkdirSync(staged);
  function tree(dir,files){for(const[f,value]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(dir,f)),{recursive:true});fs.writeFileSync(path.join(dir,f),value)}fs.writeFileSync(path.join(dir,'SOURCE_MANIFEST.sha256'),Object.entries(files).map(([f,value])=>digest(value)+'  '+f+'\n').join(''))}
  tree(root,{'app.js':'old','retired.js':'retired'});fs.writeFileSync(path.join(root,'.env'),'owner secret');
  const previous=path.join(state,'releases','codex-'+manifest(root).hash);fs.mkdirSync(previous,{recursive:true});tree(previous,{'app.js':'old','retired.js':'retired'});
  tree(staged,{'app.js':'new','added.js':'new file'});const hash=manifest(staged).hash,release=path.join(state,'releases','codex-'+hash);fs.mkdirSync(path.dirname(release),{recursive:true});fs.renameSync(staged,release);
  const calls=[],input={app:'codex',expected:manifest(root).hash,release:hash},context=vm.createContext({fs,path,manifest,fail,state,input,config:{root,unit:'fixture.service'},code:()=>({hash:manifest(root).hash}),environment:()=>({env:{CWEB_PORT:'1'}}),idle:async()=>({idle:options.idle!==false}),sleep:async()=>{},run:(_bin,args)=>{calls.push(args);return''},ready:async()=>{if(options.failReady){options.failReady=false;throw Error('fixture start failed')}}});
  vm.runInContext(source.slice(start,end),context);return{state,root,release,input,calls,activate:()=>context.activate()};
}
test('a busy native task leaves code and services untouched',async t=>{
  const f=fixture({idle:false});t.after(()=>fs.rmSync(f.state,{recursive:true,force:true}));const result=await f.activate();assert.equal(result.pending,true);assert.equal(fs.readFileSync(path.join(f.root,'app.js'),'utf8'),'old');assert.equal(f.calls.length,0);
});
test('unrelated remote edits fail closed before deployment',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.state,{recursive:true,force:true}));f.input.expected='f'.repeat(64);await assert.rejects(f.activate(),{code:'REMOTE_SOURCE_DRIFT'});assert.equal(f.calls.length,0);
});
test('a validated update adds and retires managed code but preserves owner configuration',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.state,{recursive:true,force:true}));const v=await f.activate();assert.equal(v.activated,true);assert.equal(fs.readFileSync(path.join(f.root,'app.js'),'utf8'),'new');assert.equal(fs.readFileSync(path.join(f.root,'.env'),'utf8'),'owner secret');assert.equal(fs.existsSync(path.join(f.root,'retired.js')),false);assert.equal(fs.readFileSync(path.join(f.state,'releases','codex-'+v.rollbackRelease,'retired.js'),'utf8'),'retired');assert.ok(f.calls.some(args=>args[0]==='stop'));assert.ok(f.calls.some(args=>args[0]==='start'));
});
test('a failing upgraded backend restores old code from the verified release and preserves owner settings',async t=>{
  const f=fixture({failReady:true});t.after(()=>fs.rmSync(f.state,{recursive:true,force:true}));await assert.rejects(f.activate(),{code:'UPDATE_ROLLED_BACK'});assert.equal(fs.readFileSync(path.join(f.root,'app.js'),'utf8'),'old');assert.equal(fs.readFileSync(path.join(f.root,'retired.js'),'utf8'),'retired');assert.equal(fs.existsSync(path.join(f.root,'added.js')),false);assert.equal(fs.readFileSync(path.join(f.root,'.env'),'utf8'),'owner secret');assert.equal(f.calls.filter(args=>args[0]==='start').length,2);manifest(f.root);
});
test('first runtime dependency installation also rolls back safely when no previous node_modules existed',async t=>{
  const f=fixture({failReady:true});t.after(()=>fs.rmSync(f.state,{recursive:true,force:true}));fs.mkdirSync(path.join(f.release,'node_modules'));fs.writeFileSync(path.join(f.release,'node_modules','fixture'),'dependency');await assert.rejects(f.activate(),{code:'UPDATE_ROLLED_BACK'});assert.equal(fs.existsSync(path.join(f.root,'node_modules')),false);manifest(f.root);
});

test('missing rollback release blocks activation without stopping the live service',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.state,{recursive:true,force:true}));
  fs.rmSync(path.join(f.state,'releases','codex-'+f.input.expected),{recursive:true});
  await assert.rejects(f.activate(),{code:'ROLLBACK_RELEASE_MISSING'});
  assert.equal(f.calls.some(args=>args[0]==='stop'),false);
  assert.equal(fs.existsSync(path.join(f.state,'backups')),false);
  assert.equal(fs.readFileSync(path.join(f.root,'app.js'),'utf8'),'old');
});
