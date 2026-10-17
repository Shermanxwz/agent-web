import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RATE_LIMIT_PERIODIC_MS,
  RATE_LIMIT_STATE_NAME,
  RateLimitMonitor,
  mainWindowsOf,
  notifiedWindowsOf,
} from '../src/usage-monitor.mjs';

const bucket = (primary, secondary) => ({
  limitId: 'codex',
  primary: { usedPercent: primary, windowDurationMins: 300, resetsAt: 1_800_000_000 },
  secondary: { usedPercent: secondary, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
});
const answerOf = (primary, secondary) => ({ rateLimits: bucket(primary, secondary), rateLimitsByLimitId: { codex: bucket(primary, secondary) } });
const flush = () => new Promise((resolve) => setImmediate(resolve));

const monitors = [];
afterEach(() => {
  for (const monitor of monitors.splice(0)) monitor.close();
  mock.timers.reset();
});

/**
 * A monitor on mocked timers. `clock` is the gateway clock the monitor reads; `advance` moves it and the timers together.
 * @param {{answer?: (call: number) => unknown, stateFile?: string|null}} [options]
 */
function harness({ answer = () => answerOf(25, 27), stateFile = null } = {}) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let clock = 1_000_000_000;
  const state = { clients: true };
  const reads = [];
  const published = [];
  const warnings = [];
  const monitor = new RateLimitMonitor({
    read: () => {
      reads.push(clock);
      return Promise.resolve(answer(reads.length));
    },
    publish: (snapshot) => published.push(snapshot),
    stateFile,
    hasClients: () => state.clients,
    log: { warn: (message) => warnings.push(message) },
    now: () => clock,
  });
  monitors.push(monitor);
  const advance = async (ms) => {
    for (let left = ms; left > 0; left -= 1000) {
      clock += 1000;
      mock.timers.tick(1000);
      await flush();
    }
  };
  return { monitor, state, reads, published, warnings, advance };
}

test('the main codex bucket gives its windows, with reset times in milliseconds', () => {
  assert.deepEqual(mainWindowsOf(answerOf(25, 27)), [
    { key: 'primary', usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000_000 },
    { key: 'secondary', usedPercent: 27, windowDurationMins: 10080, resetsAt: 1_800_500_000_000 },
  ]);
});

test('other buckets, missing answers and malformed windows give no windows, and usage is clamped', () => {
  assert.deepEqual(mainWindowsOf({ rateLimitsByLimitId: { other: { limitId: 'other', primary: { usedPercent: 10 } } } }), []);
  assert.deepEqual(mainWindowsOf(null), []);
  assert.deepEqual(mainWindowsOf({ rateLimits: { limitId: 'codex', primary: { usedPercent: 'x' } } }), []);
  assert.deepEqual(mainWindowsOf({ rateLimits: { limitId: 'codex', primary: { usedPercent: 140, windowDurationMins: null, resetsAt: null } } }), [
    { key: 'primary', usedPercent: 100, windowDurationMins: null, resetsAt: null },
  ]);
});

test('a notification applies only to the main bucket', () => {
  assert.equal(notifiedWindowsOf({ limitId: 'other', primary: { usedPercent: 5 } }), null);
  assert.equal(notifiedWindowsOf(undefined), null);
  assert.equal(notifiedWindowsOf(bucket(40, 1))[0].usedPercent, 40);
});

test('a ready app server reads the figures and publishes them when they change, not when they repeat', async () => {
  const h = harness();
  h.monitor.ready();
  await h.advance(1000);
  assert.equal(h.reads.length, 1);
  assert.equal(h.published.length, 1);
  assert.equal(h.published[0].stale, false);
  assert.deepEqual(h.published[0].windows.map((window) => window.usedPercent), [25, 27]);
  h.monitor.ready();
  await h.advance(31_000);
  assert.equal(h.reads.length, 2);
  assert.equal(h.published.length, 1);
});

test('a finished turn is read three seconds later, not sooner', async () => {
  const h = harness();
  h.monitor.turnCompleted();
  await h.advance(2000);
  assert.equal(h.reads.length, 0);
  await h.advance(1000);
  assert.equal(h.reads.length, 1);
});

test('a rate-limit notification applies at once and is read again three seconds later', async () => {
  const h = harness({ answer: () => answerOf(60, 27) });
  h.monitor.notified(bucket(60, 27));
  assert.equal(h.published.length, 1);
  assert.equal(h.published[0].windows[0].usedPercent, 60);
  assert.equal(h.reads.length, 0);
  await h.advance(3000);
  assert.equal(h.reads.length, 1);
  assert.equal(h.published.length, 1);
  h.monitor.notified({ limitId: 'other', primary: { usedPercent: 99 } });
  assert.equal(h.published.length, 1);
});

test('automatic reads are at least 30 seconds apart and requests coalesce into one read', async () => {
  const h = harness();
  h.monitor.ready();
  await h.advance(1000);
  assert.equal(h.reads.length, 1);
  h.monitor.turnCompleted();
  h.monitor.notified(bucket(25, 27));
  await h.advance(29_000);
  assert.equal(h.reads.length, 1);
  await h.advance(2000);
  assert.equal(h.reads.length, 2);
  await h.advance(60_000);
  assert.equal(h.reads.length, 2);
});

test('the periodic read runs only while a browser is connected', async () => {
  const h = harness();
  h.state.clients = false;
  await h.advance(RATE_LIMIT_PERIODIC_MS);
  assert.equal(h.reads.length, 0);
  h.state.clients = true;
  await h.advance(RATE_LIMIT_PERIODIC_MS);
  assert.equal(h.reads.length, 1);
});

test('a manual refresh reads only when the last attempt is more than 15 seconds old', async () => {
  const h = harness();
  const first = await h.monitor.refresh();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(first.windows.map((window) => window.usedPercent), [25, 27]);
  await h.monitor.refresh();
  assert.equal(h.reads.length, 1);
  await h.advance(16_000);
  await h.monitor.refresh();
  assert.equal(h.reads.length, 2);
});

test('concurrent refreshes await one official read instead of returning an old snapshot', async () => {
  let finish;
  const h = harness({ answer: () => new Promise(resolve => { finish = resolve; }) });
  const first = h.monitor.refresh(); await flush();
  let secondDone = false;
  const second = h.monitor.refresh().then(value => { secondDone = true; return value; });
  await flush(); assert.equal(secondDone, false); assert.equal(h.reads.length, 1);
  finish(answerOf(55, 66));
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b); assert.equal(a.windows[0].usedPercent, 55);
});

test('a newer official notification wins over an older in-flight rate-limit read', async () => {
  let finish;
  const h = harness({ answer: () => new Promise(resolve => { finish = resolve; }) });
  const reading = h.monitor.refresh(); await flush();
  h.monitor.notified(bucket(87, 89)); finish(answerOf(10, 20)); await reading;
  assert.deepEqual(h.monitor.snapshot().windows.map(w => w.usedPercent), [87, 89]);
});

test('a manual refresh waits at most 10 seconds for a read that does not answer', async () => {
  const h = harness({ answer: () => new Promise(() => {}) });
  let done = false;
  const refreshed = h.monitor.refresh().then((snapshot) => {
    done = true;
    return snapshot;
  });
  await h.advance(9000);
  assert.equal(done, false);
  await h.advance(1000);
  assert.equal(done, true);
  assert.deepEqual((await refreshed).windows, []);
});

test('one read is in flight at a time', async () => {
  const pending = [];
  const h = harness({ answer: () => new Promise((resolve) => pending.push(resolve)) });
  h.monitor.ready();
  await h.advance(1000);
  h.monitor.turnCompleted();
  void h.monitor.refresh();
  await h.advance(3000);
  assert.equal(h.reads.length, 1);
  pending[0](answerOf(25, 27));
  await flush();
  await h.advance(30_000);
  assert.equal(h.reads.length, 2);
});

test('a failed read keeps the figures, marks them stale, and a later read clears it', async () => {
  const h = harness({
    answer: (call) => {
      if (call === 2) throw Object.assign(new Error('secret detail'), { code: 'E_BOOM' });
      return answerOf(25, 27);
    },
  });
  h.monitor.ready();
  await h.advance(1000);
  h.monitor.ready();
  await h.advance(31_000);
  assert.equal(h.published.at(-1).stale, true);
  assert.deepEqual(h.published.at(-1).windows.map((window) => window.usedPercent), [25, 27]);
  h.monitor.ready();
  await h.advance(31_000);
  assert.deepEqual(h.published.map((snapshot) => snapshot.stale), [false, true, false]);
  assert.deepEqual(h.warnings, ['rate limits not read: E_BOOM']);
  assert.ok(!h.warnings.join('\n').includes('secret detail'));
});

test('the last figures that changed are saved, and a restart shows them as stale', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-monitor-'));
  const file = path.join(dir, RATE_LIMIT_STATE_NAME);
  const h = harness({ stateFile: file });
  h.monitor.ready();
  await h.advance(1000);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.windows.length, 2);
  assert.equal(typeof saved.at, 'number');
  h.monitor.close();

  const restarted = new RateLimitMonitor({
    read: () => new Promise(() => {}),
    publish: () => {},
    stateFile: file,
    now: () => 0,
  });
  monitors.push(restarted);
  const snapshot = restarted.snapshot();
  assert.equal(snapshot.stale, true);
  assert.equal(snapshot.at, saved.at);
  assert.deepEqual(snapshot.windows.map((window) => window.usedPercent), [25, 27]);
});

test('a saved file that is not valid is ignored with a warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-monitor-'));
  const file = path.join(dir, RATE_LIMIT_STATE_NAME);
  fs.writeFileSync(file, JSON.stringify({ version: 1, windows: [{ key: 'other', usedPercent: 1 }] }));
  const warnings = [];
  const monitor = new RateLimitMonitor({
    read: () => new Promise(() => {}),
    publish: () => {},
    stateFile: file,
    log: { warn: (message) => warnings.push(message) },
  });
  monitors.push(monitor);
  assert.deepEqual(monitor.snapshot().windows, []);
  assert.equal(warnings.length, 1);
});

test('after close nothing is read or published', async () => {
  const h = harness();
  h.monitor.ready();
  h.monitor.close();
  await h.advance(RATE_LIMIT_PERIODIC_MS);
  h.monitor.turnCompleted();
  h.monitor.notified(bucket(60, 27));
  await h.advance(60_000);
  assert.equal(h.reads.length, 0);
  assert.equal(h.published.length, 0);
});
