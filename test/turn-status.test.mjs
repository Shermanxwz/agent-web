import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { turnStatusForDisplay } from '../public/turn-status.js';

test('only explicit native success is displayed as task complete', () => {
  for (const status of ['completed', 'complete', 'done', 'success', 'succeeded']) {
    assert.equal(turnStatusForDisplay({ status }), 'completed');
  }
  for (const status of ['', undefined, 'idle', 'closed', 'notLoaded', 'unrecognized']) {
    assert.equal(turnStatusForDisplay({ status }), 'unknown');
  }
  for (const status of ['failed', 'error']) assert.equal(turnStatusForDisplay({ status }), 'failed');
  assert.equal(turnStatusForDisplay({ status: 'completed', error: { message: 'failure' } }), 'failed');
  assert.equal(turnStatusForDisplay({ status: { type: 'interrupted' } }), 'interrupted');
  assert.equal(turnStatusForDisplay({ status: 'aborted' }), 'aborted');
  assert.equal(turnStatusForDisplay({ status: 'cancelled' }), 'stopped');
});

test('an active flag cannot override explicit terminal status', () => {
  assert.equal(turnStatusForDisplay({ status: 'completed' }, true), 'completed');
  assert.equal(turnStatusForDisplay({ status: 'failed' }, true), 'failed');
  assert.equal(turnStatusForDisplay({ status: 'interrupted' }, true), 'interrupted');
  assert.equal(turnStatusForDisplay({}, true), 'inprogress');
  assert.equal(turnStatusForDisplay({ status: { type: 'inProgress' } }), 'inprogress');
});

test('the live clock also repairs the status label, even before timing is available', () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const state = { currentThread: { id: 'one' }, activeTurnId: null, officialActiveTurnId: 'live', turnTimings: new Map() };
  const updated = [];
  const context = vm.createContext({ state, localWebTurnActive: () => false, finiteMs: () => null,
    timingKey: (thread, turn) => thread + ':' + turn, updateTurnHeaderState: (...args) => updated.push(args), stopLiveTurnClock() {} });
  vm.runInContext(source.split('\n').find(line => line.startsWith('function renderLiveTurnClock(')), context);
  context.renderLiveTurnClock(); assert.deepEqual(updated, [['live', true]]);
  assert.equal(state.activeTurnId, null, 'display does not acquire local steering/stop authority');
});
