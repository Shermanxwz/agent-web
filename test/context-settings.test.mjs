import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContextSettings, EarlyCompactionGate, validateContextSettings } from '../src/context-settings.mjs';

test('native/manual compaction disarms even before the first policy read and rearms only on fresh lower context',()=>{
  const gate=new EarlyCompactionGate(),policy={enabled:true,thresholdTokens:200000};
  gate.observe(250000);gate.nativeCompaction();
  assert.equal(gate.used,null);gate.observe(240000);assert.equal(gate.reserve(policy),false);
  gate.observe(10000);assert.equal(gate.reserve(policy),false);
  gate.observe(210000);assert.equal(gate.reserve(policy),true);
});

test('context policy validates tokens, persists atomically and is visible to another instance', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'web-context-policy-'));
  try {
    const file=path.join(dir,'settings.json'), one=new ContextSettings(file), two=new ContextSettings(file);
    assert.deepEqual(one.get(),{enabled:false,thresholdTokens:200000});
    one.set({enabled:true,thresholdTokens:200000});assert.deepEqual(two.get(),{enabled:true,thresholdTokens:200000});
    for(const thresholdTokens of [null,'200000',NaN,Infinity,999,2000.5,-1,100000001]) assert.throws(()=>one.set({enabled:true,thresholdTokens}));
    for(const value of [{enabled:'yes',thresholdTokens:200000},{enabled:true,thresholdTokens:200000,secret:'no'},null]) assert.throws(()=>validateContextSettings(value));
    assert.equal(two.get().enabled,true);assert.equal(fs.statSync(file).mode&0o777,0o600);
    one.set({enabled:false,thresholdTokens:250000});assert.deepEqual(two.get(),{enabled:false,thresholdTokens:250000});
    fs.writeFileSync(file,'invalid');assert.throws(()=>one.get());
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('early compaction is off by default, ignores unknown usage and defers running work',()=>{
  const gate=new EarlyCompactionGate(), policy={enabled:true,thresholdTokens:200000};
  assert.equal(gate.reserve(policy),false);
  for(const value of [null,undefined,'250000',NaN]){gate.observe(value);assert.equal(gate.reserve(policy),false);}
  gate.observe(199999);assert.equal(gate.reserve(policy),false);
  gate.observe(200000);assert.equal(gate.reserve({...policy,enabled:false}),false);
  gate.busy=true;assert.equal(gate.reserve(policy),false);
  gate.busy=false;assert.equal(gate.reserve(policy),true);
  assert.equal(gate.reserve(policy),false);
});
test('a failed or completed attempt cannot loop above threshold; fresh lower context rearms',()=>{
  const gate=new EarlyCompactionGate(), policy={enabled:true,thresholdTokens:200000};
  gate.observe(230000);assert.equal(gate.reserve(policy),true);gate.finish();
  gate.observe(240000);assert.equal(gate.reserve(policy),false);
  gate.observe(12000);assert.equal(gate.reserve(policy),false);
  gate.observe(200000);assert.equal(gate.reserve(policy),true);gate.finish();
  assert.equal(gate.reserve({...policy,thresholdTokens:180000}),true);
});
