import test from 'node:test';
import assert from 'node:assert/strict';
import { createThreadActions, reviewTarget } from '../public/thread-actions.js';

function harness(answers) {
  const calls = [], dialogs = [], navigations = [], errors = [];
  let state = { threadId: 'one', navigationGeneration: 1, scope: 'fixture', lang: 'en', active: false, bootId: 'boot' };
  const ctx = {
    snapshot: () => state, writable: () => true, has: () => true, uuid: () => 'fixture-request',
    isActive: status => status?.type === 'active',
    async rpc(method, params, options) { calls.push({ method, params, options });
      return method === 'thread/read' ? { thread: { status: { type: 'idle' } } }
        : method === 'thread/fork' ? { thread: { id: 'fork' } } : method === 'thread/revert' ? { thread: { id: 'one' } } : { turn: { id: 'review-turn' } }; },
    async dialog(options) { dialogs.push(options); const answer = answers.shift(); if (answer === false) return false; return options.onConfirm(answer ?? true); },
    invalidate() {}, async refresh(id) { navigations.push(id); }, async refreshList() {}, reviewStarted() {},
    toast: message => errors.push(message),
  };
  return { ctx, calls, dialogs, navigations, errors, set: patch => { state = { ...state, ...patch }; }, actions: createThreadActions(ctx) };
}

test('native review target encodings are exact and invalid commit IDs are rejected', () => {
  assert.deepEqual(reviewTarget('uncommittedChanges'), { type: 'uncommittedChanges' });
  assert.deepEqual(reviewTarget('baseBranch', ' main '), { type: 'baseBranch', branch: 'main' });
  assert.deepEqual(reviewTarget('commit', 'abcdef123'), { type: 'commit', sha: 'abcdef123', title: null });
  assert.deepEqual(reviewTarget('custom', 'check tests'), { type: 'custom', instructions: 'check tests' });
  assert.throws(() => reviewTarget('commit', 'bad commit')); assert.throws(() => reviewTarget('baseBranch'));
});
test('fork-through uses native lastTurnId and opens only the new branch', async () => {
  const h = harness(['fork', true]); await h.actions.choose({ id: 'turn-2' });
  assert.deepEqual(h.calls.at(-1).params, { threadId: 'one', lastTurnId: 'turn-2' });
  assert.equal(h.calls.at(-1).method, 'thread/fork'); assert.deepEqual(h.navigations, ['fork']);
});
test('revert excludes the selected turn and explicitly warns that files are unchanged', async () => {
  const h = harness(['revert', true]); await h.actions.choose({ id: 'turn-2' });
  assert.deepEqual(h.calls.at(-1).params, { threadId: 'one', beforeTurnId: 'turn-2' });
  assert.match(h.dialogs.at(-1).message, /does NOT undo changes to files/); assert.equal(h.dialogs.at(-1).danger, true);
});
test('review starts inline using the official API, without an artificial user prompt', async () => {
  const h = harness(['review', 'uncommittedChanges', true]); await h.actions.choose();
  assert.equal(h.calls.at(-1).method, 'review/start');
  assert.deepEqual(h.calls.at(-1).params, { threadId: 'one', delivery: 'inline', target: { type: 'uncommittedChanges' } });
});
test('navigation during a dialog never writes to the formerly selected conversation', async () => {
  const h = harness(['fork', true]);
  h.ctx.dialog = async () => { h.set({ threadId: 'two', navigationGeneration: 2 }); return 'fork'; };
  await h.actions.choose(); assert.deepEqual(h.calls, []); assert.match(h.errors[0], /Conversation changed/);
});
test('running or read-only conversations cannot start a fork, revert or review', async () => {
  const h = harness(['fork', true]); h.set({ active: true }); await h.actions.choose(); assert.equal(h.calls.length, 0);
});
test('a navigation while the mutation awaits its response does not redirect the new selection', async () => {
  const h = harness(['fork', true]), rpc = h.ctx.rpc;
  h.ctx.rpc = async (...args) => { const result = await rpc(...args); if (args[0] === 'thread/fork') h.set({ threadId: 'two', navigationGeneration: 2 }); return result; };
  await h.actions.choose(); assert.deepEqual(h.navigations, []);
});

test('an accepted fork stays successful when its follow-up history refresh fails', async () => {
  const h = harness(['fork', true]); h.ctx.refresh = async () => { throw new Error('refresh unavailable'); };
  await h.actions.choose();
  assert.equal(h.calls.filter(call => call.method === 'thread/fork').length, 1);
  assert.deepEqual(h.errors, ['refresh unavailable']);
});

test('copy remains available during generation and in read-only mode without native mutations',async()=>{
  for(const active of [false,true]){
    const h=harness(['copy']),copied=[];h.set({active});h.ctx.writable=()=>false;h.ctx.copy=async turn=>copied.push(turn);
    await h.actions.choose();assert.deepEqual(copied,[null]);assert.deepEqual(h.calls,[]);assert.deepEqual(h.errors,[]);
    assert.deepEqual(h.dialogs[0].choices.map(option=>option.value),['copy']);
  }
});

test('copy runs inside the confirmation gesture and can target one loaded turn',async()=>{
  const h=harness([]),turn={id:'turn-2'};let submitted=false,copied=false;
  h.ctx.copy=async value=>{assert.equal(submitted,true);assert.equal(value,turn);copied=true;};
  h.ctx.dialog=options=>{submitted=true;const promise=options.onConfirm('copy');assert.equal(copied,true);return promise;};
  await h.actions.choose(turn);assert.equal(copied,true);assert.deepEqual(h.calls,[]);
});

test('navigation before copy confirmation never copies the newly selected conversation',async()=>{
  const h=harness([]);let copied=false;h.ctx.copy=async()=>{copied=true;};
  h.ctx.dialog=options=>{h.set({threadId:'two',navigationGeneration:2});return options.onConfirm('copy');};
  await h.actions.choose();assert.equal(copied,false);assert.match(h.errors[0],/Conversation changed/);assert.deepEqual(h.calls,[]);
});
