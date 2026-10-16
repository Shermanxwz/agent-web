import test from 'node:test';
import assert from 'node:assert/strict';
import { RuntimeClock } from '../public/runtime-clock.js';

const epoch = 1_792_117_555_000;
function clockFixture(offset = 0) {
  let local = 100, wall = epoch + offset;
  const clock = new RuntimeClock({ monotonicNow: () => local, wallNow: () => wall });
  return { clock, tick(ms) { local += ms; wall += ms; }, setWall(value) { wall = value; } };
}

for (const offset of [-86_400_000, -3_600_000, 3_600_000, 86_400_000]) {
  test(`official turn elapsed time survives browser clock skew ${offset} and reopening`, () => {
    for (let reload = 0; reload < 2; reload++) {
      const f = clockFixture(offset), start = epoch - 120_000;
      f.clock.observe(epoch);
      assert.equal(f.clock.now() - start, 120_000);
      f.tick(3_000);
      assert.equal(f.clock.now() - start, 123_000);
      f.setWall(0); f.tick(1_000);
      assert.equal(f.clock.now() - start, 124_000, 'elapsed uses monotonic time, not Date.now');
    }
  });
}

test('HTTP Date accounts for second precision and half the round trip; fresh SSE improves it', () => {
  const f = clockFixture(-3_600_000), requestedAt = 100;
  f.tick(200);
  f.clock.observeResponse({ headers: new Headers({ date: new Date(epoch).toUTCString() }) }, requestedAt);
  assert.equal(f.clock.now(), epoch + 600);
  assert.equal(f.clock.observe(epoch + 201), true);
  assert.equal(f.clock.now(), epoch + 201);
  f.tick(1_000); assert.equal(f.clock.now(), epoch + 1_201);
});

test('a slow HTTP response does not overwrite a fresh SSE anchor; stale anchors can recalibrate', () => {
  const f = clockFixture(); f.clock.observe(epoch);
  f.tick(5_000);
  assert.equal(f.clock.observe(epoch - 60_000, { requestedAt: 100, precisionMs: 1_000 }), false);
  assert.equal(f.clock.now(), epoch + 5_000);
  f.tick(61_000);
  assert.equal(f.clock.observe(epoch + 66_000, { requestedAt: 66_000, precisionMs: 1_000 }), true);
});

test('missing or malformed host timestamps never replace the local fallback', () => {
  const f = clockFixture();
  for (const value of [null, undefined, '', NaN, -1, 0, 'invalid']) assert.equal(f.clock.observe(value), false);
  assert.equal(f.clock.observeResponse({ headers: new Headers() }, 100), false);
  assert.equal(f.clock.observeResponse({ headers: new Headers({ date: 'bad' }) }, 100), false);
  f.tick(1_000); assert.equal(f.clock.now(), epoch + 1_000);
});
