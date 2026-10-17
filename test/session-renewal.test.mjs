import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installSessionRenewal } from '../public/session-renewal.js';

test('only visible visits renew; concurrent triggers coalesce and offline is not logout', async () => {
  const win = Object.assign(new EventTarget(), { setInterval: fn => { win.tick = fn; return 1; }, clearInterval: () => {} });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  let calls = 0, expired = 0, resolve;
  const dispose = installSessionRenewal({ win, doc, readSession: () => { calls++; return new Promise(r => { resolve = r; }); }, onExpired: () => expired++ });
  await win.tick(); assert.equal(calls, 0);
  doc.visibilityState = 'visible';
  win.dispatchEvent(new Event('focus'));
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(calls, 1);
  resolve({ authenticated: true, authRequired: true });
  await new Promise(r => setImmediate(r));
  assert.equal(expired, 0);
  dispose(); win.dispatchEvent(new Event('focus')); await win.tick();
  assert.equal(calls, 1);
});

test('expiration is reported once, failed transport is not expiration, and late responses after disposal do nothing', async () => {
  for (const outcome of ['expired', 'offline', 'disposed']) {
    const win = Object.assign(new EventTarget(), { setInterval: fn => { win.tick = fn; return 1; }, clearInterval: () => {} });
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    let expired = 0, resolve;
    const dispose = installSessionRenewal({ win, doc, onExpired: () => expired++,
      readSession: () => outcome === 'offline' ? Promise.reject(Error('offline')) : new Promise(r => { resolve = r; }) });
    const work = win.tick();
    if (outcome === 'disposed') dispose();
    resolve?.({ authenticated: false, authRequired: true });
    await work;
    assert.equal(expired, outcome === 'expired' ? 1 : 0);
    dispose();
  }
});
