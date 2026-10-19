import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContextSettings, validateContextSettings } from '../src/context-settings.mjs';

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
