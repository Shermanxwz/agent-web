import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function load(name, context) {
  const source = app.split('\n').find(line => line.startsWith(`function ${name}(`));
  assert.ok(source, `missing application function: ${name}`);
  vm.runInContext(source, context);
}

test('unknown turn duration stays absent, while an explicit zero remains zero', () => {
  const context = vm.createContext({ humanDuration: value => `${value / 1000}s` });
  load('finiteMs', context); load('displayDuration', context);
  for (const value of [null, undefined, '', '  ', false, true, NaN, Infinity, -1, 'not a duration']) {
    assert.equal(context.finiteMs(value), null);
    assert.equal(context.displayDuration(value), '');
  }
  for (const value of [0, '0']) {
    assert.equal(context.finiteMs(value), 0);
    assert.equal(context.displayDuration(value), '0s');
  }
  assert.equal(context.displayDuration(42000), '42s');
});

for (const name of ['appendLive', 'appendLiveLegacy']) {
  test(`${name}: terminal turn.id settles even after outer boundaries clear the local ID`, () => {
    const closed = [], state = { activeTurnId: null };
    const context = vm.createContext({ state, belongsHere: () => true,
      closeAutomaticWorkGroups: id => closed.push(id), updateStatus() {}, setTimeout() {}, refreshThreads() {}, queueTerminalThreadRefresh() {} });
    load(name, context);
    context[name]({ method: 'turn/completed', params: { threadId: 'one', turn: { id: 'external', status: 'completed' } } });
    assert.deepEqual(closed, ['external']);
    assert.equal(state.activeTurnId, null);
  });

  test(`${name}: an older completion never clears a newer local turn`, () => {
    const closed = [], state = { activeTurnId: 'newer' };
    const context = vm.createContext({ state, belongsHere: () => true,
      closeAutomaticWorkGroups: id => closed.push(id), updateStatus() {}, setTimeout() {}, refreshThreads() {}, queueTerminalThreadRefresh() {} });
    load(name, context);
    context[name]({ method: 'turn/completed', params: { threadId: 'one', turn: { id: 'older', status: 'completed' } } });
    assert.deepEqual(closed, ['older']);
    assert.equal(state.activeTurnId, 'newer');
    context[name]({ method: 'turn/completed', params: { threadId: 'one', turnId: 'newer' } });
    assert.equal(state.activeTurnId, null);
    assert.deepEqual(closed, ['older', 'newer']);
  });
}
