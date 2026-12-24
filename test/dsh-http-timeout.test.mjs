import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { installDshHttpTimeout } from '../src/dsh-http-timeout.mjs';

test('Harness transport extends only the selected endpoint and releases its borrowed dispatcher', () => {
  const calls = [], handler = {};
  const original = {
    dispatch(options, receivedHandler) { calls.push([options, receivedHandler]); return true; },
    compose(interceptor) { return { dispatch: interceptor(this.dispatch.bind(this)) }; },
  };
  let current = original;
  const dispose = installDshHttpTimeout({ binary: 'fixture', baseURL: 'http://localhost:18771/v1/', timeoutMs: 1800000 }, () => ({
    getGlobalDispatcher: () => current, setGlobalDispatcher: value => { current = value; },
  }));
  const target = { origin: 'http://localhost:18771', path: '/v1/chat/completions', headersTimeout: 300000,
    bodyTimeout: 300000, method: 'POST', body: 'unchanged' };
  assert.equal(current.dispatch(target, handler), true);
  assert.deepEqual(calls[0], [{ ...target, headersTimeout: 1800000, bodyTimeout: 1800000 }, handler]);
  assert.equal(target.headersTimeout, 300000, 'do not mutate options retained by the SDK');
  for (const options of [
    { ...target, origin: 'https://example.com' },
    { ...target, path: '/v10/chat/completions' },
    { ...target, path: '/health' },
    { ...target, path: 'https://example.com/v1/chat/completions' },
  ]) {
    current.dispatch(options, handler);
    assert.equal(calls.at(-1)[0], options, 'unrelated traffic is passed through unchanged');
  }
  dispose();
  assert.equal(current, original);
});

test('Harness transport disposal does not undo a later dispatcher owner', () => {
  let current = { compose: () => ({}) };
  const dispose = installDshHttpTimeout({ binary: 'fixture', baseURL: 'https://example.com/v1', timeoutMs: 1000 }, () => ({
    getGlobalDispatcher: () => current, setGlobalDispatcher: value => { current = value; },
  }));
  const replacement = {};
  current = replacement;
  dispose();
  assert.equal(current, replacement);
});

const binary = [process.env.CWEB_DSH_BIN, ...(process.env.PATH || '').split(path.delimiter).map(p => path.join(p, 'dsh'))]
  .find(p => p && existsSync(p));
test('installed Harness OpenAI SDK survives delayed headers and still obeys cancellation', { skip: !binary && 'Harness is not installed' }, async t => {
  const requireDsh = createRequire(realpathSync(binary));
  const { Agent, getGlobalDispatcher, setGlobalDispatcher } = requireDsh('undici');
  const { OpenAI } = requireDsh('openai');
  const original = getGlobalDispatcher();
  const agent = new Agent();
  const dispatched = [];
  setGlobalDispatcher(agent.compose(dispatch => (options, handler) => {
    dispatched.push({ path: options.path, headersTimeout: options.headersTimeout, bodyTimeout: options.bodyTimeout });
    return dispatch(options, handler);
  }));
  const timers = new Set();
  const server = createServer((req, res) => {
    req.resume();
    const timer = setTimeout(() => {
      timers.delete(timer);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: 'fixture', choices: [{ message: { role: 'assistant', content: 'ready' } }] }));
    }, 1200);
    timers.add(timer);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let dispose = () => {};
  t.after(async () => {
    dispose();
    setGlobalDispatcher(original);
    for (const timer of timers) clearTimeout(timer);
    await agent.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  dispose = installDshHttpTimeout({ binary, baseURL: `${origin}/v1`, timeoutMs: 2500 });
  const client = new OpenAI({ baseURL: `${origin}/v1`, apiKey: 'fixture', timeout: 2500, maxRetries: 0 });
  const result = await client.chat.completions.create({ model: 'fixture', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(result.choices[0].message.content, 'ready');
  assert.equal(dispatched[0].headersTimeout, 2500, 'override even the timeout injected by Node fetch');
  assert.equal(dispatched[0].bodyTimeout, 2500);
  const abort = new AbortController();
  const abortTimer = setTimeout(() => abort.abort(), 50);
  try {
    await assert.rejects(client.chat.completions.create({ model: 'fixture', messages: [] }, { signal: abort.signal }), /abort/i);
  } finally { clearTimeout(abortTimer); }
  await assert.rejects(client.chat.completions.create({ model: 'fixture', messages: [] }, { timeout: 50 }), /timed out/i);
  const response = await fetch(`${origin}/health`);
  await response.text();
  assert.notEqual(dispatched.at(-1).headersTimeout, 2500, 'health traffic retains native Node defaults');
});
