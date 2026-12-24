import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import { installDshResponsesHistory } from '../src/dsh-responses-history.mjs';

const baseURL = 'https://fixture.invalid/gateway/v1';
const endpoint = baseURL + '/responses';
const malformed = { type: 'function_call', name: 'look up\n', call_id: 'call_a', arguments: '{}' };
const result = { type: 'function_call_output', call_id: 'call_a', output: 'Unknown tool' };
const post = body => ({ method: 'POST', body });

test('only malformed historical call names change, retaining reasoning, pairs and live tools', () => {
  const runtime = { fetch: (_url, init) => init };
  installDshResponsesHistory(baseURL + '/', runtime);
  const fixture = {
    input: [
      { type: 'reasoning', id: 'rs_1' }, malformed, result,
      { type: 'custom_tool_call', name: 'hello\n', input: 'fixture', call_id: 'call_b' },
      { type: 'custom_tool_call_output', call_id: 'call_b', output: 'fixture' },
      { ...malformed, call_id: 'call_c', name: 'legal.A_b-1' },
      { role: 'user', content: 'hello' },
    ],
    tools: [{ type: 'namespace', name: 'fixture', tools: [{ type: 'function', name: 'cweb_invalid_history_call' }] }],
  };
  const init = { ...post(JSON.stringify(fixture)), headers: { 'content-length': '1024', 'x-fixture': 'ok' } };
  const repaired = runtime.fetch(endpoint, init);
  const actual = JSON.parse(repaired.body);
  const name = actual.input[1].name;
  assert.match(name, /^[A-Za-z0-9_.-]+$/);
  assert.notEqual(name, fixture.tools[0].tools[0].name);
  const expected = structuredClone(fixture);
  expected.input[1].name = expected.input[3].name = name;
  assert.deepEqual(actual, expected);
  assert.equal(repaired.headers.has('content-length'), false);
  assert.equal(repaired.headers.get('x-fixture'), 'ok');
  assert.equal(runtime.fetch(endpoint, repaired), repaired, 'idempotent on retries');
});

test('other endpoints, methods, and valid payloads pass through intact', () => {
  const previous = (_url, init) => init;
  const runtime = { fetch: previous };
  const dispose = installDshResponsesHistory(baseURL, runtime);
  const init = post(JSON.stringify({ input: [malformed] }));
  for (const url of [baseURL + '/chat/completions', endpoint + '/compact', 'https://elsewhere.invalid/gateway/v1/responses']) {
    assert.equal(runtime.fetch(url, init), init);
  }
  for (const request of [{ ...init, method: 'PUT' }, post('invalid'), post('{ "input": "hello" }'),
    post(JSON.stringify({ input: [{ ...malformed, name: 'valid' }], tools: [{ name: 'never repair declarations' }] }))]) {
    assert.equal(runtime.fetch(endpoint, request), request);
  }
  dispose();
  assert.equal(runtime.fetch, previous);
});

const binary = ['/usr/local/bin/dsh', '/usr/bin/dsh'].find(existsSync);
test('installed Harness Responses SDK replays the same ordinary message after an upstream 400', {
  skip: !binary && 'Harness unavailable',
}, async t => {
  const { OpenAI } = createRequire(realpathSync(binary))('openai');
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    requests.push(payload);
    const valid = !/[^a-zA-Z0-9_.-]/.test(payload.input[472].name);
    res.writeHead(valid ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(valid ? { id: 'resp_ok', status: 'completed' } : { error: { message: 'Invalid input[472].name' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  const client = () => new OpenAI({ baseURL: url, apiKey: 'test', maxRetries: 0 });
  const input = [...Array.from({ length: 472 }, () => ({ role: 'user', content: 'hello' })),
    malformed, result, { role: 'user', content: 'hello again' }];
  const params = { model: 'fixture', input };
  await assert.rejects(client().responses.create(params), /400/);
  t.after(installDshResponsesHistory(url));
  assert.equal((await client().responses.create(params)).status, 'completed');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], params);
  assert.deepEqual(requests[1].input.slice(473), input.slice(473));
  assert.equal(input[472].name, malformed.name);
});
