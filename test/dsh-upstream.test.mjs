import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { attachDshUpstream, responseFields } from '../src/dsh-upstream.mjs';

test('usage keeps vendor extensions across events without copying replay content', () => {
  const events = [
    { type: 'message_start', message: { id: 'm1', content: ['private'], usage: { input_tokens: 7, cache_creation_input_tokens: 2 } } },
    { type: 'content_block_delta', delta: { thinking: 'private', signature: 'private' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4, new_units: 9 } },
  ];
  const result = responseFields(events.map(e => 'event: ' + e.type + '\r\ndata: ' + JSON.stringify(e)).join('\r\n\r\n'));
  assert.deepEqual(result, { id: 'm1', stop_reason: 'end_turn',
    usage: { input_tokens: 7, cache_creation_input_tokens: 2, output_tokens: 4, new_units: 9 } });
  const response = responseFields(JSON.stringify({ type: 'response.completed', response: {
    id: 'r1', output: [{ text: 'private' }], instructions: 'private', tools: [{ text: 'private' }],
    service_tier: 'test', usage: { output_tokens_details: { reasoning_tokens: 3 } },
  } }));
  assert.deepEqual(response, { id: 'r1', service_tier: 'test', usage: { output_tokens_details: { reasoning_tokens: 3 } } });
  const gemini = responseFields(JSON.stringify([{ candidates: [{ content: { parts: ['private'] }, groundingMetadata: { future: 1 } }],
    usageMetadata: { thoughtsTokenCount: 10, totalTokenCount: 18 } }]));
  assert.deepEqual(gemini.candidates, [{ groundingMetadata: { future: 1 } }]);
  assert.equal(gemini.usage.thoughtsTokenCount, 10);
  assert.equal(Object.getPrototypeOf(responseFields('{"__proto__":{"test":true}}')), Object.prototype);
});

test('transport observer reads compressed SSE only within a single current turn and the configured API path', async t => {
  const key = 'sentinel-secret-for-transport';
  const envKey = 'CWEB_TEST_DSH_UPSTREAM';
  process.env[envKey] = key;
  const ctx = new EventEmitter();
  const reports = [];
  const data = 'data: ' + JSON.stringify({
    id: 'upstream', usage: { input_tokens: 2, tokens_cached: 1, custom: { future: [1, 2] } },
    choices: [{ delta: { content: 'body' }, finish_reason: 'stop' }],
    metadata: { secret: 'do-not-copy', vendor: 'echo-' + key },
  }) + '\n\ndata: [DONE]\n\n';
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip',
      'set-cookie': 'global=do-not-copy', 'x-request-id': 'wire-id', 'anthropic-ratelimit-tokens-remaining': '456',
      'x-api-key': key, 'x-ratelimit-remaining-requests': '123', 'x-internal-id': 'do-not-copy' });
    res.end(gzipSync(data));
  });
  t.after(() => {
    ctx.emit('dispose');
    delete process.env[envKey];
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  attachDshUpstream(ctx, { baseUrl: origin + '/v1', credentialRef: envKey }, r => reports.push(r));
  async function call(path = '/v1/chat/completions') {
    const response = await fetch(origin + path, { method: 'POST' });
    assert.equal(await response.text(), data);
  }
  await call();
  ctx.emit('session/event', { id: 's1' }, { type: 'step/start', seq: 4 });
  await call('/v10/chat/completions');
  await call('/v1/models');
  await call();
  ctx.emit('session/event', { id: 's2' }, { type: 'step/start', seq: 1 });
  await call();
  ctx.emit('session/event', { id: 's1' }, { type: 'step/end' });
  ctx.emit('session/event', { id: 's2' }, { type: 'turn/end' });
  await call();
  ctx.emit('dispose');
  ctx.emit('session/event', { id: 's3' }, { type: 'step/start', seq: 1 });
  await call();
  assert.equal(reports.length, 1);
  const [{ sessionId, step, report }] = reports;
  assert.equal(sessionId, 's1');
  assert.equal(step, 4);
  assert.equal(report.status, 200);
  assert.deepEqual(report.usage.custom, { future: [1, 2] });
  assert.deepEqual(report.fields.choices, [{ finish_reason: 'stop' }]);
  assert.deepEqual(report.headers, { 'x-request-id': 'wire-id', 'anthropic-ratelimit-tokens-remaining': '456',
    'x-ratelimit-remaining-requests': '123' });
  for (const privateText of ['do-not-copy', key, 'body']) assert(!JSON.stringify(reports).includes(privateText));
});
