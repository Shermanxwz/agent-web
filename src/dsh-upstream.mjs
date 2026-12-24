// Runs only inside a Harness turn. Observe the transport's published response
// events without wrapping fetch, changing headers or taking a second stream reader.
import { channel } from 'node:diagnostics_channel';
import * as zlib from 'node:zlib';
import { redactProviderData } from './provider-discovery.mjs';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_BYTES = 96 * 1024;
const decoders = { gzip: zlib.gunzipSync, deflate: zlib.inflateSync, br: zlib.brotliDecompressSync, zstd: zlib.zstdDecompressSync };
const publicHeader = /^(?:(?:x-|anthropic-|openai-|x-deepseek-)?(?:request-id|ratelimit-[a-z0-9-]+|processing-ms)|retry-after(?:-ms)?|x-goog-request-id|x-ms-request-id|x-ds-trace-id|x-amz-cf-id|x-groq-id|server-timing)$/i;
const generation = /\/(?:messages|responses|chat\/completions|conversations)\/?$|:(?:streamGenerateContent|generateContent)$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Conversation content, tool arguments and replay signatures already live in
// native session storage. Do not duplicate them in the context-usage cache.
const consumed = new Set([
  'choices', 'candidates', 'usage', 'usageMetadata', 'response', 'message', 'delta', 'type', 'content', 'content_block',
  'output', 'input', 'instructions', 'tools', 'tool_calls', 'tool_choice', 'item', 'arguments', 'text', 'error',
  'sequence_number', 'part', 'encrypted_content', 'reasoning_content', 'thought_signature', 'signature',
  '__proto__', 'prototype', 'constructor',
]);
const extraFields = frame => Object.fromEntries(Object.entries(frame).filter(([key]) => !consumed.has(key)));
function fields(frame) {
  const { choices, candidates, usage, usageMetadata, response, message, delta, error } = frame;
  const result = extraFields(frame);
  if (object(usage) || object(usageMetadata)) result.usage = usage || usageMetadata;
  if (object(error)) result.error = { code: error.code, type: error.type, status: error.status };
  if (object(delta) && delta.stop_reason) result.stop_reason = delta.stop_reason;
  if (Array.isArray(candidates)) {
    result.candidates = candidates.filter(object).map(extraFields);
  }
  if (Array.isArray(choices)) {
    const entries = choices.filter(object).map(extraFields).filter(m => m.finish_reason ||
      Object.keys(m).some(k => k !== 'index' && k !== 'finish_reason' && m[k] != null));
    if (entries.length) result.choices = entries;
  }
  if (object(response)) Object.assign(result, fields(response));
  if (object(message)) Object.assign(result, fields(message));
  return result;
}

export function responseFields(text) {
  const result = {};
  const apply = frame => {
    if (!object(frame)) return;
    const next = fields(frame);
    if (next.usage && result.usage) next.usage = { ...result.usage, ...next.usage };
    Object.assign(result, next);
  };
  if (/^\s*[\[{]/.test(text)) {
    const data = JSON.parse(text);
    if (Array.isArray(data)) data.forEach(apply);
    else apply(data);
  } else {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const payload = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n').trim();
      if (!payload || payload === '[DONE]') continue;
      try { apply(JSON.parse(payload)); } catch { result.incomplete = true; }
    }
  }
  return result;
}

function readMetadata(record) {
  const { status, headers, encoding, chunks } = record;
  const brief = { status, headers };
  if (!chunks) return { ...brief, incomplete: true };
  try {
    let data = Buffer.concat(chunks);
    if (encoding && encoding !== 'identity') {
      if (!Object.hasOwn(decoders, encoding)) return { ...brief, incomplete: true };
      data = decoders[encoding](data, { maxOutputLength: MAX_BYTES });
    }
    const parsed = responseFields(data.toString('utf8'));
    if (Buffer.byteLength(JSON.stringify(parsed)) > MAX_METADATA_BYTES) {
      return { ...brief, incomplete: true, ...(parsed.usage ? { usage: parsed.usage } : {}) };
    }
    return { ...brief, ...('usage' in parsed ? { usage: parsed.usage } : {}),
      ...(parsed.incomplete ? { incomplete: true } : {}),
      ...(Object.keys(parsed).some(k => !['usage', 'incomplete'].includes(k))
        ? { fields: Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'usage' && k !== 'incomplete')) } : {}) };
  } catch { return { ...brief, incomplete: true }; }
}

export function attachDshUpstream(ctx, { baseUrl, credentialRef }, send = params =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.upstream', params }) + '\n')) {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, '') + '/';
  const active = new Map();
  const requests = new WeakMap();
  const listeners = [];
  ctx.on('session/event', (session, event) => {
    const id = session?.id;
    if (!id) return;
    if (event.type === 'step/start') active.set(id, event.seq);
    if (event.type === 'step/end' || event.type === 'turn/end') active.delete(id);
  });
  function listen(name, fn) {
    const bus = channel('undici:request:' + name);
    // Subscribers must never throw into the CLI or alter request outcomes.
    const handler = value => { try { fn(value); } catch {} };
    bus.subscribe(handler);
    listeners.push(() => bus.unsubscribe(handler));
  }
  listen('create', ({ request }) => {
    if (active.size !== 1 || request.method !== 'POST') return;
    const url = new URL(request.path, request.origin);
    if (url.origin !== base.origin || !url.pathname.startsWith(prefix) || !generation.test(url.pathname)) return;
    const [[sessionId, step]] = active;
    requests.set(request, { sessionId, step, chunks: [], bytes: 0, headers: {} });
  });
  listen('headers', ({ request, response }) => {
    const record = requests.get(request);
    if (!record) return;
    record.status = response.statusCode;
    for (let i = 0; i < response.headers.length; i += 2) {
      const name = String(response.headers[i]).toLowerCase();
      const value = String(response.headers[i + 1]);
      if (name === 'content-encoding') record.encoding = value.toLowerCase();
      if (publicHeader.test(name) && value.length < 4096) record.headers[name] = value;
    }
  });
  listen('bodyChunkReceived', ({ request, chunk }) => {
    const r = requests.get(request);
    if (!r?.chunks) return;
    r.bytes += chunk.byteLength;
    if (r.bytes > MAX_BYTES || r.chunks.length >= 65536) r.chunks = null;
    else r.chunks.push(Buffer.from(chunk));
  });
  listen('trailers', ({ request }) => {
    const r = requests.get(request);
    if (!r?.status) return;
    requests.delete(request);
    const report = redactProviderData(readMetadata(r), process.env[credentialRef]);
    if (Buffer.byteLength(JSON.stringify(report)) > MAX_METADATA_BYTES) {
      send({ sessionId: r.sessionId, step: r.step, report: { status: r.status, incomplete: true } });
      return;
    }
    send({ sessionId: r.sessionId, step: r.step, report });
  });
  listen('error', ({ request }) => requests.delete(request));
  ctx.on('dispose', () => { for (const unsubscribe of listeners) unsubscribe(); });
}
