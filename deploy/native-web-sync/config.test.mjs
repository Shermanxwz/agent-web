import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync,spawnSync} from 'node:child_process';
import {validateSender,validateReceiver,shellQuote} from './config.mjs';

const root=path.dirname(fileURLToPath(import.meta.url));
const sample=name=>JSON.parse(fs.readFileSync(path.join(root,name+'.example.json'),'utf8'));
test('example configurations validate and choose explicit target allowlists',()=>{
  assert.equal(validateSender(sample('sender')).projects.codex.sourceNativeUser,true);
  assert.equal(validateReceiver(sample('receiver')).projects.claude.unit,'claude-collection-web.service');
});
test('configuration rejects broad, traversal, overlapping and ambiguous targets',()=>{
  for(const bad of ['/','/root','/opt','/var/lib','/opt/project/../other']){
    const c=sample('receiver');c.projects.codex.root=bad;assert.throws(()=>validateReceiver(c),{code:'UNSAFE_CONFIG_PATH'});
  }
  const c=sample('receiver');c.projects.claude.root=c.projects.codex.root+'/child';assert.throws(()=>validateReceiver(c),{code:'OVERLAPPING_CONFIG_PATHS'});
  const d=sample('receiver');d.projects.claude.unit=d.projects.codex.unit;assert.throws(()=>validateReceiver(d),{code:'DUPLICATE_TARGET_UNIT'});
  const e=sample('sender');e.projects.codex.tunnel='other.service; false';assert.throws(()=>validateSender(e),{code:'UNSAFE_CONFIG_UNIT'});
  const f=sample('sender');f.projects.other={};assert.throws(()=>validateSender(f),{code:'INVALID_PROJECTS'});
});
test('remote command quoting preserves spaces, apostrophes and shell syntax as data',()=>{
  const value="a b'\"; $(false)";assert.equal(execFileSync('/bin/sh',['-c','printf %s '+shellQuote(value)],{encoding:'utf8'}),value);
});
test('every deployment module passes a standalone syntax check',()=>{
  for(const name of fs.readdirSync(root).filter(n=>n.endsWith('.mjs')))assert.doesNotThrow(()=>execFileSync(process.execPath,['--check',path.join(root,name)],{stdio:'pipe'}));
});
test('missing administrator config fails before contacting SSH or systemd',()=>{
  for(const name of ['sync.mjs','receiver.mjs']){
    const env={...process.env,NATIVE_WEB_SYNC_CONFIG:'/nonexistent-native-web-sync/sender.json',NATIVE_WEB_SYNC_RECEIVER_CONFIG:'/nonexistent-native-web-sync/receiver.json'};
    const result=spawnSync(process.execPath,[path.join(root,name)],{env,input:'{}',encoding:'utf8'});
    assert.notEqual(result.status,0);assert.match(result.stderr,/ENOENT/);assert.equal(result.stdout,'');
  }
});
