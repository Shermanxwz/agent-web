import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { createCloudBrowserHandler } from '../src/cloud-browser.mjs';

function mockReqRes(method, urlStr, { authed = true, sameOrigin = true } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
  const res = {
    statusCode: 0,
    headers: {},
    chunks: [],
    writeHead(code, hdrs = {}) { this.statusCode = code; this.headers = { ...hdrs }; },
    write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    end(chunk) { if (chunk) this.write(chunk); },
  };
  const json = (r, code, payload) => {
    r.writeHead(code, { 'Content-Type': 'application/json' });
    r.end(JSON.stringify(payload));
  };
  const requireAuth = (r, rs) => {
    if (!authed) { json(rs, 401, { error: 'AUTH_REQUIRED' }); return false; }
    return true;
  };
  const requireOrigin = (r, rs) => {
    if (!sameOrigin) { json(rs, 403, { error: 'FORBIDDEN_ORIGIN' }); return false; }
    return true;
  };
  return { req, res, url: new URL(urlStr, 'https://example.test'), json, requireAuth, requireOrigin };
}

test('cloudBrowserApi disables cleanly when unconfigured', async () => {
  const ctx = mockReqRes('GET', '/api/cloud-browser/config');
  const api = createCloudBrowserHandler({ config: {}, ...ctx });
  assert.equal(api.enabled, false);
  await api(ctx.req, ctx.res, ctx.url);
  assert.equal(ctx.res.statusCode, 200);
  assert.deepEqual(JSON.parse(Buffer.concat(ctx.res.chunks).toString('utf8')), { enabled: false });
  assert.equal(await api.runMaintenance(), null);
});

test('cloudBrowserApi enforces auth/origin and proxies status and maintenance', async () => {
  const calls = [];
  const fakeFetch = async (target, init) => {
    calls.push({ target, method: init.method, auth: init.headers.Authorization });
    if (target.endsWith('/internal/status')) {
      return new Response(JSON.stringify({ ok: true, running: true, activeViewers: 1, activeCdp: 0, idleRemainingSec: 1700 }), { status: 200 });
    }
    if (target.endsWith('/internal/maintenance')) {
      return new Response(JSON.stringify({ ok: true, cache_removed: 12, downloads_removed: 2, bytes_saved: 8192 }), { status: 200 });
    }
    if (target.endsWith('/internal/sleep')) {
      return new Response(JSON.stringify({ ok: true, running: false, stopped: true }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const unauth = mockReqRes('GET', '/api/cloud-browser/config', { authed: false });
  const h1 = createCloudBrowserHandler({
    config: { cloudBrowserUrl: 'https://browser.example.com', cloudBrowserAdminUrl: 'http://127.0.0.1:18926', cloudBrowserAdminToken: 'tok_1' },
    fetchImpl: fakeFetch,
    ...unauth,
  });
  await h1(unauth.req, unauth.res, unauth.url);
  assert.equal(unauth.res.statusCode, 401);

  const okCtx = mockReqRes('GET', '/api/cloud-browser/config');
  const h2 = createCloudBrowserHandler({
    config: { cloudBrowserUrl: 'https://browser.example.com/', cloudBrowserAdminUrl: 'http://127.0.0.1:18926', cloudBrowserAdminToken: 'tok_1' },
    fetchImpl: fakeFetch,
    ...okCtx,
  });
  await h2(okCtx.req, okCtx.res, okCtx.url);
  assert.equal(okCtx.res.statusCode, 200);
  const body = JSON.parse(Buffer.concat(okCtx.res.chunks).toString('utf8'));
  assert.equal(body.enabled, true);
  assert.equal(body.url, 'https://browser.example.com');
  assert.equal(body.running, true);
  assert.equal(calls[0].auth, 'Bearer tok_1');

  const badOrigin = mockReqRes('POST', '/api/cloud-browser/sleep', { sameOrigin: false });
  const h3 = createCloudBrowserHandler({
    config: { cloudBrowserUrl: 'https://browser.example.com', cloudBrowserAdminUrl: 'http://127.0.0.1:18926', cloudBrowserAdminToken: 'tok_1' },
    fetchImpl: fakeFetch,
    ...badOrigin,
  });
  await h3(badOrigin.req, badOrigin.res, badOrigin.url);
  assert.equal(badOrigin.res.statusCode, 403);

  const maint = await h2.runMaintenance();
  assert.equal(maint.cache_removed, 12);
  assert.equal(maint.downloads_removed, 2);
  assert.equal(maint.bytes_saved, 8192);
});

function monitorHarness(t, wake, config = {}, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hub = {};
  const events = new EventEmitter();
  const calls = [];
  for (const name of ['dots', 'muse', 'gemini']) {
    hub[name + 'Store'] = { state: { runs: {} } };
    hub[name] = { enabled: true, subscribe(fn) {
      events.on(name, fn);
      fn({ type: 'connected' });
      return () => events.off(name, fn);
    } };
  }
  const api = createCloudBrowserHandler({
    ...mockReqRes('GET', '/api/cloud-browser/config'),
    ...options,
    config: { cloudBrowserUrl: 'https://browser.example', cloudBrowserAdminUrl: 'http://127.0.0.1:18926',
      cloudBrowserAdminToken: 'test', ...config },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/internal/status')) return Response.json({ running: true });
      calls.push([url, init.method]);
      return wake ? wake() : Response.json({ running: true });
    },
  });
  t.after(() => api.stopMonitoring());
  return {
    hub, api, calls, events,
    update(name, run, id = 'main') {
      const runs = hub[name + 'Store'].state.runs;
      if (run) runs[id] = run;
      else delete runs[id];
      events.emit(name, { type: 'status' });
    },
    async holders() {
      const { req, res, url } = mockReqRes('GET', '/api/cloud-browser/config');
      await api(req, res, url);
      return JSON.parse(Buffer.concat(res.chunks)).keptAwakeBy;
    },
    async tick(ms) {
      await setImmediate();
      t.mock.timers.tick(ms);
      await setImmediate();
    },
  };
}

test('one browser heartbeat across all active companions, including manual review and internal threads', async t => {
  const h = monitorHarness(t);
  h.api.monitorCompanions(h.hub);
  h.update('gemini', { state: 'dispatched', cooldown_wake_at: 'later' });
  h.update('muse', { status: 'waiting_hook' });
  h.update('dots', { state: 'waiting_subscription' });
  h.update('dots', { state: 'queued' });
  await h.tick(60000);
  assert.equal(h.calls.length, 0);
  h.update('dots', { state: 'dispatched' });
  h.update('gemini', { state: 'working' });
  h.update('muse', { status: 'running' });
  h.update('gemini', { state: 'thinking' }, 'cweb_scheduled');
  assert.deepEqual(await h.holders(), ['dots', 'muse', 'gemini']);
  assert.equal(h.calls.length, 1);
  h.update('dots', { state: 'done' });
  h.update('muse', { status: 'waiting_input' });
  h.update('gemini', { state: 'waiting_human' });
  await h.tick(30000);
  assert.deepEqual(await h.holders(), ['muse', 'gemini']);
  assert.equal(h.calls.length, 2);
  h.update('muse', { status: 'completed' });
  h.update('gemini', null);
  await h.tick(30000);
  assert.equal(h.calls.length, 3);
  h.hub.geminiStore.state.messages = [{ role: 'user', thread_id: 'cweb_scheduled', turn_id: 'resume', turn_status: 'working' }];
  h.update('gemini', { state: 'dispatched', thread_id: 'cweb_scheduled', turn_id: 'resume' }, 'cweb_scheduled');
  assert.deepEqual(await h.holders(), ['gemini']);
  h.update('gemini', { state: 'error' }, 'cweb_scheduled');
  assert.deepEqual(await h.holders(), []);
  await h.tick(1800000);
  assert.equal(h.calls.length, 3);
  assert.ok(h.calls.every(([url, method]) => method === 'POST' && url === 'http://127.0.0.1:18926/internal/wake'));
});

test('browser monitor restores active tasks, serializes wake, retries failures and stops on shutdown', async t => {
  const pending = Promise.withResolvers();
  const h = monitorHarness(t, () => h.calls.length === 1 ? pending.promise : Response.json({ running: true }));
  h.update('gemini', { state: 'working' });
  h.api.monitorCompanions(h.hub);
  h.update('dots', { state: 'thinking' });
  await h.tick(30000);
  assert.equal(h.calls.length, 1);
  pending.resolve(new Response('', { status: 503 }));
  await h.tick(10000);
  assert.equal(h.calls.length, 2);
  h.api.stopMonitoring();
  assert.equal(h.events.eventNames().length, 0);
  await h.tick(60000);
  assert.equal(h.calls.length, 2);
});

test('browser monitor never resurrects a stopped task after a slow wake and skips unconfigured hosts', async t => {
  const pending = Promise.withResolvers();
  const h = monitorHarness(t, () => pending.promise);
  h.api.monitorCompanions(h.hub);
  h.update('muse', { status: 'waiting_input' });
  h.update('muse', null);
  pending.resolve(Response.json({ running: true }));
  await h.tick(60000);
  assert.equal(h.calls.length, 1);
  const disabled = createCloudBrowserHandler({ config: {} });
  h.api.stopMonitoring();
  disabled.monitorCompanions(h.hub);
  assert.equal(h.events.eventNames().length, 0);
});

function dispatched(h) {
  const iso = '2026-01-01T00:00:00.000Z';
  const run = { state: 'dispatched', thread_id: 'main', turn_id: 'turn', updated_at: iso };
  const msg = { role: 'user', thread_id: 'main', turn_id: 'turn', turn_status: 'pending', updated_at: iso,
    task_id: 'cweb-sched-example', delivery: { status: 'delivered' } };
  const state = h.hub.dotsStore.state;
  state.messages = [msg];
  state.interactions = [];
  state.runs.main = run;
  return { run, msg, state };
}

test('a failed scheduled Dots dispatch releases only its wake request and can still receive late progress', async t => {
  let closed = false;
  const h = monitorHarness(t, null, {}, { expiredDotsDispatch: () => closed });
  const { state, run } = dispatched(h);
  const before = structuredClone(state);
  h.api.monitorCompanions(h.hub);
  await h.tick(30000);
  assert.deepEqual(await h.holders(), ['dots']);
  assert.equal(h.calls.length, 2);
  closed = true;
  await h.tick(30000);
  assert.deepEqual(await h.holders(), []);
  await h.tick(3600000);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(state, before);
  h.update('dots', { ...run, state: 'working' });
  assert.deepEqual(await h.holders(), ['dots']);
  assert.equal(h.calls.length, 3);
});

test('a failed dispatch cannot release a sibling, manual review, queued prompt or unrelated message', async t => {
  const h = monitorHarness(t, null, {}, { expiredDotsDispatch: () => true });
  h.api.monitorCompanions(h.hub);
  for (const change of [
    ({ run }) => { run.approval_hint = true; },
    ({ run }) => { run.status_text = 'Native approval'; },
    ({ run }) => { run.state = 'waiting_human'; },
    ({ run }) => { run.state = 'thinking'; },
    ({ run }) => { run.updated_at = 'invalid'; },
    ({ msg }) => { msg.progress = { last_progress_at: msg.updated_at }; },
    ({ msg }) => { msg.picked_up_at = msg.updated_at; },
    ({ msg }) => { msg.turn_status = 'working'; },
    ({ msg }) => { msg.task_id = 'manual'; },
    ({ msg }) => { msg.task_id = 1; },
    ({ msg }) => { msg.delivery.status = 'pending'; },
    ({ state }) => { state.interactions = [{ status: 'pending' }]; },
    ({ msg, state }) => { state.messages.push({ ...msg, turn_id: 'queued' }); },
    ({ state }) => { state.parkedRuns = { other: { state: 'working' } }; },
  ]) {
    const ctx = dispatched(h);
    change(ctx);
    h.events.emit('dots', { type: 'status' });
    assert.deepEqual(await h.holders(), ['dots'], String(change));
  }
});

test('on restart, only the exact dispatch can release the heartbeat and a scheduler outage retains it', async t => {
  let down = true;
  const calls = [];
  const h = monitorHarness(t, null, {}, { expiredDotsDispatch(receipt) {
    if (down) throw new Error('unavailable');
    calls.push(receipt);
    return true;
  } });
  const { run, msg } = dispatched(h);
  msg.updated_at = '2026-01-01T00:00:05.000Z';
  h.api.monitorCompanions(h.hub);
  assert.deepEqual(await h.holders(), ['dots']);
  down = false;
  h.update('dots', run);
  assert.deepEqual(await h.holders(), []);
  assert.deepEqual(calls, [{ id: 'example', thread: 'dots:main', turn: 'turn', updatedAt: Date.parse(msg.updated_at) }]);
  h.api.stopMonitoring();
  calls.length = 0;
  h.api.monitorCompanions(h.hub);
  assert.deepEqual(await h.holders(), []);
  assert.equal(h.calls.length, 1);
});
