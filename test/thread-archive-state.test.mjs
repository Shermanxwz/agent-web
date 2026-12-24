import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { CodexRpcError } from '../src/codex-client.mjs';
import { isArchivedThreadRejection, nativeThreadArchived } from '../src/thread-archive-state.mjs';

const message = 'session thread-1 is archived. Run `codex unarchive thread-1` to unarchive it first.';
const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = source.indexOf('function isUncertainSendError('), end = source.indexOf('\n', start);
const { isUncertainSendError } = vm.runInNewContext(`${source.slice(start,end)}; ({isUncertainSendError})`);

test('native archive rejection is a definite conflict, not a transport failure', () => {
  assert.equal(isArchivedThreadRejection(new CodexRpcError(message, { code: -32600 })), true);
  assert.equal(isArchivedThreadRejection(new CodexRpcError('upstream unavailable', { code: -32001 })), false);
  assert.equal(isArchivedThreadRejection(new Error(message)), false, 'untrusted tool output is not an official RPC rejection');
  assert.equal(isUncertainSendError({ code: 'THREAD_ARCHIVED', status: 409, message }), false);
  assert.equal(isUncertainSendError({ code: 'CODEX_RPC_ERROR', status: 502, body: { rpc: { message } } }), false, 'old gateway replies must also release the confirming state');
  for (const error of [{ code: 'CODEX_RPC_TIMEOUT', status: 504 }, { code: 'CODEX_WEBSOCKET_DISCONNECTED', status: 503 }, { code: 'CODEX_RPC_ERROR', status: 502, message: 'upstream unavailable' }]) assert.equal(isUncertainSendError(error), true, 'unknown acceptance must not permit automatic resend');
});

test('archive state follows the official field or canonical native path, never a guessed idle status', () => {
  const archived = '/home/tester/.codex/archived_sessions/rollout-date-thread.jsonl';
  assert.equal(nativeThreadArchived({ path: archived }), true);
  assert.equal(nativeThreadArchived({ path: archived.replaceAll('/', '\\') }), true);
  assert.equal(nativeThreadArchived({ path: '/home/tester/.codex/sessions/2026/11/13/rollout-date-thread.jsonl' }), false);
  assert.equal(nativeThreadArchived({ archived: false, path: archived }), false, 'explicit native state takes precedence');
  assert.equal(nativeThreadArchived({ archived: true }), true);
  for (const thread of [{ status: 'idle' }, { status: 'notLoaded' }, { path: '/project/archived_sessions/notes.txt' }, {}]) assert.equal(nativeThreadArchived(thread), null);
});

test('an archived selected conversation cannot be reinserted into recent sessions', async () => {
  const snippet = source.slice(source.indexOf('const refreshThreadsBeforePinAndPreserve='), source.indexOf('const selectThreadBeforeThreadListPaging='));
  for (const archivedView of [false, true]) {
    const state = { currentThread: { id: 'archived', archived: true }, archivedView, threads: [] };
    const context = vm.createContext({ state, refreshThreads: async () => true, sortThreadsWithPinned: value => value, renderThreads() {}, sameThread: (a,b) => a===b });
    vm.runInContext(snippet, context); await context.refreshThreads();
    assert.equal(state.threads.length, archivedView ? 1 : 0);
  }
});
