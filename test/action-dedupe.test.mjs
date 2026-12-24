import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
const start = source.indexOf('function turnStartDedupeKey('), end = source.indexOf('function officialPlanIdentity(', start);
function harness(answer = async () => ({ turn: { id: 'native' } })) {
  const calls = [], cache = new Map();
  const context = vm.createContext({ taskNotifications: null, createHash, Date, turnStartDedupe: cache,
    scheduleThreadReservations:new Map(),officialInputInFlight:new Map(),scheduleThreadKey:id=>JSON.stringify(['',id]),
    earlyCompactionController: () => ({ isCompacting: () => false, own() {}, snapshot() {}, revision: () => 0 }),
    TURN_START_DEDUPE_TTL_MS: 600000, TURN_START_DEDUPE_MAX: 1024, config: { rpcTimeoutMs: 1000 },
    codex: { async request(...args) { calls.push(args); return answer(...args); } } });
  vm.runInContext(source.slice(source.indexOf('function sendOfficialWithContextPolicy('), source.indexOf('const scopeState =')), context);
  vm.runInContext(source.slice(start, end), context);
  return { calls, cache, request: (method, params, id = 'one-request') => context.requestOfficial(method, params, null, id) };
}
for (const method of ['review/start', 'thread/fork', 'thread/revert']) {
  test(`${method} coalesces in-flight and accepted retries by client request ID`, async () => {
    let resolve; const gate = new Promise(done => { resolve = done; }); const h = harness(() => gate);
    const params = { threadId: 'one', target: { type: 'uncommittedChanges' } };
    const first = h.request(method, params), second = h.request(method, params);
    assert.equal(h.calls.length, 1); resolve({ native: true });
    assert.deepEqual(await first, await second); await h.request(method, params); assert.equal(h.calls.length, 1);
    await assert.rejects(h.request(method, { ...params, target: { type: 'custom', instructions: 'different' } }), error => error.status === 409);
  });
  test(`${method} retains an uncertain upstream result instead of blindly repeating it`, async () => {
    const h = harness(async () => { throw Object.assign(new Error('timeout'), { code: 'CODEX_RPC_TIMEOUT' }); });
    await assert.rejects(h.request(method, { threadId: 'one' }));
    await assert.rejects(h.request(method, { threadId: 'one' })); assert.equal(h.calls.length, 1);
  });
}
