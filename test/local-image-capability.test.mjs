import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
const helper = source.match(/function localImageInputSupported\(\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(helper, 'server contains official schema capability detector');

function supported(userInput, present = true) {
  const registry = { getRequest(method) {
    assert.equal(method, 'turn/start');
    return present ? { rootSchema: { definitions: { UserInput: userInput } } } : null;
  } };
  return vm.runInNewContext(`${helper}; localImageInputSupported()`, { registry });
}

test('local image capability follows exported official UserInput schema', () => {
  assert.equal(supported({ oneOf: [{ properties: { type: { enum: ['localImage'] }, path: { type: 'string' } } }] }), true);
  assert.match(source, /localImageInput:\s*localImageInputSupported\(\)/);
});

test('legacy or incomplete image schemas keep data URL fallback', () => {
  assert.equal(supported(undefined), false);
  assert.equal(supported(undefined, false), false);
  assert.equal(supported({ oneOf: [{ properties: { type: { enum: ['image'] }, url: { type: 'string' } } }] }), false);
  assert.equal(supported({ oneOf: [{ properties: { type: { enum: ['localImage'] } } }] }), false);
  assert.equal(supported({ oneOf: [{ properties: { type: { enum: ['localImage'] }, path: { type: 'integer' } } }] }), false);
});
