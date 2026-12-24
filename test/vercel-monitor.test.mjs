import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVercelMonitor, findVercelProvider, parseVercelCredits } from '../src/vercel-monitor.mjs';

test('findVercelProvider strictly matches enabled HTTPS ai-gateway.vercel.sh providers with keys', () => {
  assert.equal(findVercelProvider([
    { id: 'deepseek', enabled: true, baseUrl: 'https://api.deepseek.com', apiKey: 'sk-1' },
    { id: 'disabled_v', enabled: false, baseUrl: 'https://ai-gateway.vercel.sh/v1', apiKey: 'vck_1' },
    { id: 'http_v', enabled: true, baseUrl: 'http://ai-gateway.vercel.sh/v1', apiKey: 'vck_2' },
    { id: 'evil_v', enabled: true, baseUrl: 'https://ai-gateway.vercel.sh.invalid/v1', apiKey: 'vck_3' },
    { id: 'nokey_v', enabled: true, baseUrl: 'https://ai-gateway.vercel.sh/v1', apiKey: '' },
  ]), null);

  assert.deepEqual(findVercelProvider([
    { id: 'custom', name: 'Vercel', enabled: true, baseUrl: 'https://ai-gateway.vercel.sh/v1/', apiKey: 'vck_live' },
  ]), {
    apiKey: 'vck_live',
    creditsUrl: 'https://ai-gateway.vercel.sh/v1/credits',
    providerId: 'custom',
    name: 'Vercel',
  });

  assert.equal(findVercelProvider([
    { id: 'v2', enabled: true, baseUrl: 'https://ai-gateway.vercel.sh', apiKey: 'vck_live' },
  ]).creditsUrl, 'https://ai-gateway.vercel.sh/v1/credits');
});

test('parseVercelCredits parses Token Pass windows and general balance safely', () => {
  const parsed = parseVercelCredits({
    balance: '4.999196',
    total_used: '0.016176766',
    token_pass: {
      granted: '5',
      remaining: '4.984627234',
      resets_at: '2027-01-19T08:00:00.000Z',
      window: {
        limit: '1',
        used: '0.25',
        started_at: '2026-12-19T12:00:00.000Z',
        resets_at: '2026-12-19T17:00:00.000Z',
      },
    },
  });
  assert.equal(parsed.balance, 4.999196);
  assert.equal(parsed.totalUsed, 0.016176766);
  assert.equal(parsed.tokenPass.granted, 5);
  assert.equal(parsed.tokenPass.remaining, 4.984627234);
  assert.equal(parsed.tokenPass.window.durationMins, 300);
  assert.equal(parsed.tokenPass.window.usedPercent, 25);
  assert.equal(parsed.tokenPass.window.remainingPercent, 75);

  const balanceOnly = parseVercelCredits({ balance: '12.50' });
  assert.equal(balanceOnly.balance, 12.5);
  assert.equal(balanceOnly.tokenPass, null);

  assert.equal(parseVercelCredits({ balance: '-1' }), null);
  assert.equal(parseVercelCredits({}), null);
  assert.equal(parseVercelCredits(null), null);
});

test('createVercelMonitor caches, hides secrets, scopes by keyId, and degrades stale cleanly', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-vercel-mon-'));
  let nowMs = Date.parse('2026-12-19T12:00:00.000Z');
  let active = { apiKey: 'vck_secret_a', creditsUrl: 'https://ai-gateway.vercel.sh/v1/credits', name: 'Vercel' };
  let calls = 0;
  let mode = 'ok';

  const fetchImpl = async (url, init) => {
    calls += 1;
    assert.equal(url, 'https://ai-gateway.vercel.sh/v1/credits');
    assert.equal(init.redirect, 'error');
    if (mode === '401') return { ok: false, status: 401, body: { cancel: async () => {} } };
    if (mode === 'throw') throw new Error('network down');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        balance: active.apiKey === 'vck_secret_a' ? '4.99' : '9.00',
        total_used: '0.01',
        token_pass: {
          granted: '5',
          remaining: '4.99',
          resets_at: '2027-01-19T08:00:00.000Z',
          window: { limit: '1', used: '0.01', started_at: '2026-12-19T12:00:00.000Z', resets_at: '2026-12-19T17:00:00.000Z' },
        },
      }),
    };
  };

  try {
    const mon = createVercelMonitor({ provider: () => active, stateDir, fetchImpl, now: () => nowMs });
    assert.equal(mon.configured, true);

    const first = await mon.refresh();
    assert.equal(first.success, true);
    assert.equal(first.stale, false);
    assert.equal(first.balance, 4.99);
    assert.equal(calls, 1);
    assert.ok(!JSON.stringify(first).includes('vck_secret_a'));
    assert.ok(!('keyId' in first));

    // Cached within freshTtlMs
    nowMs += 30_000;
    const cached = await mon.refresh();
    assert.equal(cached.balance, 4.99);
    assert.equal(calls, 1);

    // Reloaded cache works on restart for same key, but never leaks to a rotated key
    const reloaded = createVercelMonitor({ provider: () => active, stateDir, fetchImpl, now: () => nowMs });
    assert.equal(reloaded.read().balance, 4.99);

    mode = '401';
    const stale = await mon.refresh({ force: true });
    assert.equal(stale.success, true);
    assert.equal(stale.stale, true);
    assert.equal(stale.balance, 4.99);
    assert.match(stale.staleReason, /401/);

    // Rotating API key resets state instead of exposing previous account balance
    active = { ...active, apiKey: 'vck_secret_b' };
    assert.equal(mon.read().success, false);
    mode = 'ok';
    const second = await mon.refresh();
    assert.equal(second.success, true);
    assert.equal(second.balance, 9);

    // Null provider reports unconfigured
    active = null;
    assert.equal(mon.configured, false);
    assert.equal(mon.read(), null);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
