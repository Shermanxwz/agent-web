import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RollingSessions } from '../src/rolling-sessions.mjs';

function setup({ max = 4096, ttlMs = 7000 } = {}) {
  let time = 100000, sequence = 0, saved = null, fail = false;
  const issued = new Map(), revoked = new Set();
  const legacy = {
    create() { const token = 'fixture-' + ++sequence; issued.set(token, time + 1000); return token; },
    has(token) { return (issued.get(token) || 0) > time && !revoked.has(token); },
    isRevoked(token) { return revoked.has(token); },
    revoke(token) { revoked.add(token); },
  };
  const options = { legacy, ttlMs, fingerprint: 'account-a', max, now: () => time,
    read: async () => saved, write: async value => { if (fail) throw Error('disk full'); saved = JSON.parse(JSON.stringify(value)); } };
  const sessions = new RollingSessions(options);
  return { sessions, options, legacy, advance: ms => { time += ms; }, saved: () => saved, fail: value => { fail = value; } };
}

test('a valid visit extends the same cookie for seven days; inactivity expires it without revival', async () => {
  const h = setup(); await h.sessions.init();
  const token = await h.sessions.create();
  h.advance(6000); assert.equal(h.sessions.has(token), true);
  assert.equal(await h.sessions.renew(token), true);
  h.advance(6000); assert.equal(h.sessions.has(token), true);
  h.advance(1000); assert.equal(h.sessions.has(token), false);
  assert.equal(await h.sessions.renew(token), false);
  assert.equal(JSON.stringify(h.saved()).includes(token), false);
});

test('a persisted lease survives a new verifier secret, but not account rotation', async () => {
  const h = setup(); const token = await h.sessions.create(); h.advance(2000);
  const restarted = new RollingSessions({ ...h.options, legacy: { ...h.legacy, has: () => false } });
  await restarted.init(); assert.equal(restarted.has(token), true);
  const changed = new RollingSessions({ ...h.options, fingerprint: 'account-b', legacy: { ...h.legacy, has: () => false } });
  await changed.init(); assert.equal(changed.has(token), false);
  assert.equal(changed.has(token + '-forged'), false);
});

test('logout wins over concurrent renewal and stays revoked after restart', async () => {
  const h = setup(); const token = await h.sessions.create();
  const renewals = [h.sessions.renew(token), h.sessions.renew(token), h.sessions.revoke(token)];
  await Promise.all(renewals);
  assert.equal(h.sessions.has(token), false);
  assert.equal(await h.sessions.renew(token), false);
  const restarted = new RollingSessions(h.options); await restarted.init();
  assert.equal(restarted.has(token), false);
});

test('only a still-valid legacy cookie may be migrated', async () => {
  const h = setup(), legacy = h.legacy.create();
  assert.equal(await h.sessions.renew(legacy), true);
  const expired = h.legacy.create(); h.advance(1000);
  assert.equal(await h.sessions.renew(expired), false);
  h.advance(1000); assert.equal(h.sessions.has(legacy), true);
});

test('failed persistence issues no cookie, rolls back renewal, and still revokes in memory', async () => {
  const h = setup(); h.fail(true);
  await assert.rejects(h.sessions.create(), /disk full/);
  h.fail(false); const token = await h.sessions.create(); h.advance(6000); h.fail(true);
  await assert.rejects(h.sessions.renew(token), /disk full/);
  h.advance(1000); assert.equal(h.sessions.has(token), false);
  h.fail(false); const another = await h.sessions.create(); h.fail(true);
  await assert.rejects(h.sessions.revoke(another), /disk full/);
  assert.equal(h.sessions.has(another), false);
});

test('state is bounded without forgetting live logout tombstones', async () => {
  const h = setup({ max: 2 });
  const first = await h.sessions.create(); await h.sessions.revoke(first);
  const second = await h.sessions.create(); await h.sessions.revoke(second);
  await assert.rejects(h.sessions.create(), error => error.code === 'SESSION_CAPACITY');
  assert.equal(h.sessions.has(first), false);
  assert.equal(h.sessions.has(second), false);
});
