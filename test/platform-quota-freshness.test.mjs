import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExternalAgentBridge, agyQuotaWindowsFromSummary, parseAgyCreditsPayload } from '../src/external-agent-bridge.mjs';

test('failed platform reads retain their true timestamp and recover after success', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-freshness-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agy = path.join(home, '.gemini/antigravity-cli');
  fs.mkdirSync(agy, { recursive: true });
  fs.writeFileSync(path.join(agy, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'test' } }));
  const agyModeFile = path.join(home, 'agy-mode.txt');
  fs.writeFileSync(agyModeFile, 'fail');
  const fakeAgy = path.join(home, 'agy');
  fs.writeFileSync(fakeAgy, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (fs.readFileSync(${JSON.stringify(agyModeFile)}, 'utf8').trim() === 'fail') process.exit(1);
if (args[0] === 'usage' && args[1] === '--json') {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets: [{ window: '5h', remaining_fraction: 0.5 }] }] } } }));
  process.exit(0);
}
if (args[0] === '-p' && args[1] === '/credits') {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 0 } } }));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  const bridge = new ExternalAgentBridge({ env: { HOME: home, PATH: process.env.PATH, CWEB_AGY_BIN: fakeAgy } });
  const at = Date.now() - 60_000;
  const windows = [{ key: 'primary', usedPercent: 25, windowDurationMins: 300, resetsAt: Date.now() + 60000 }];
  bridge._agyQuotaCache = { at, windows };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => { throw new Error('offline'); };
  const stale = await bridge.getPlatformUsageSummary();
  assert.equal(stale.agy.stale, true);
  assert.equal(stale.agy.at, at);
  assert.deepEqual(stale.agy.windows, windows);
  fs.writeFileSync(agyModeFile, 'ok');
  const fresh = await bridge.getPlatformUsageSummary();
  assert.equal(fresh.agy.stale, false);
  assert.equal(fresh.agy.windows[0].remainingPercent, 50);
});

test('Antigravity reports Gemini and Claude quota groups as separate windows', () => {
  const windows = agyQuotaWindowsFromSummary({ groups: [
    { displayName: 'Gemini Models', description: 'Models within this group: Gemini Flash, Gemini Pro', buckets: [
      { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-11-12T06:13:02Z', remainingFraction: 0.99747807 },
      { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-11-05T21:06:10Z', remainingFraction: 0.99078614 },
    ] },
    { displayName: 'Claude and GPT models', description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS', buckets: [
      { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-11-12T17:03:29Z', remainingFraction: 0.42 },
      { bucketId: '3p-5h', window: '5h', resetTime: '2026-11-05T22:03:29Z', remainingFraction: 0.1 },
    ] },
  ] });
  assert.deepEqual(windows.map((w) => [w.key, w.group, w.groupLabel, w.windowDurationMins, w.remainingPercent]), [
    ['primary', 'gemini', 'Gemini', 300, 99],
    ['secondary', 'gemini', 'Gemini', 10080, 100],
    ['claude-primary', 'claude', 'Claude', 300, 10],
    ['claude-secondary', 'claude', 'Claude', 10080, 42],
  ]);
  assert.equal(windows[2].usedPercent, 90);
  assert.equal(windows[2].resetsAt, Date.parse('2026-11-05T22:03:29Z'));
  assert.equal(windows[2].groupDescription, 'Claude Opus, Claude Sonnet, GPT-OSS');
  assert.deepEqual(agyQuotaWindowsFromSummary({}), []);
  assert.deepEqual(agyQuotaWindowsFromSummary({ groups: [{ displayName: 'Claude', buckets: [{ window: '5h' }] }] }), []);
});

test('Antigravity preserves disabled quota bucket state and reason without masking weekly exhaustion', () => {
  const windows = agyQuotaWindowsFromSummary({
    groups: [
      {
        displayName: 'Claude and GPT models',
        description: 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6',
        buckets: [
          { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-12-03T18:00:00Z', remainingFraction: 0 },
          {
            bucketId: '3p-5h',
            window: '5h',
            resetTime: '2026-11-29T18:00:00Z',
            remainingFraction: 0.5018746,
            disabled: true,
            description: 'You have hit your weekly limit, the 5-hour limit does not currently apply.',
          },
        ],
      },
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', disabled: true },
        ],
      },
    ],
  });
  const claude5h = windows.find((w) => w.key === 'claude-primary');
  const claudeWeekly = windows.find((w) => w.key === 'claude-secondary');
  const gemini5h = windows.find((w) => w.key === 'primary');
  assert.equal(claude5h.disabled, true);
  assert.equal(claude5h.remainingPercent, 50);
  assert.match(claude5h.disabledReason, /weekly limit/i);
  assert.equal(claudeWeekly.disabled, undefined);
  assert.equal(claudeWeekly.remainingPercent, 0);
  assert.equal(gemini5h.disabled, true);
  assert.equal(gemini5h.remainingPercent, null);
  assert.equal(gemini5h.usedPercent, null);
});

test('Antigravity parses official `agy usage --json` snake_case payload and `/credits` payload', () => {
  const windows = agyQuotaWindowsFromSummary({
    status: 'SUCCESS',
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.7189, reset_time: '2026-12-08T07:12:26Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.9899, reset_time: '2026-12-02T22:50:05Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-06T15:46:17Z' },
              { id: '3p-5h', name: 'Five Hour Limit Remaining', description: 'Weekly limit reached', window: '5h', disabled: true, remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
  assert.deepEqual(windows.map((w) => [w.key, w.remainingPercent, w.disabled ?? false]), [
    ['primary', 99, false],
    ['secondary', 72, false],
    ['claude-primary', 100, true],
    ['claude-secondary', 0, false],
  ]);
  assert.equal(windows[0].groupDescription, 'Gemini 4 Neon, Gemini 4 Carbon');
  assert.equal(windows[0].resetsAt, Date.parse('2026-12-02T22:50:05Z'));
  assert.equal(windows[2].disabledReason, 'Weekly limit reached');

  const credits = parseAgyCreditsPayload({
    status: 'SUCCESS',
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: { name: 'credits', data: { remaining_credits: 420, upgrade_uri: 'https://antigravity.google/g1-upgrade' } },
  });
  assert.deepEqual(credits, { remainingCredits: 420, upgradeUrl: 'https://antigravity.google/g1-upgrade' });
  assert.deepEqual(
    parseAgyCreditsPayload({ command: { data: { remaining_credits: 0, upgrade_uri: 'javascript:alert(1)' } } }),
    { remainingCredits: 0, upgradeUrl: null },
  );
});

test('ExternalAgentBridge fetches AGY quota and AI credits via official CLI without calling private v1internal HTTP endpoints', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-official-cli-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agyDir = path.join(dir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'unused-when-using-cli' },
    id_token_email: 'owner@example.com',
  }));
  const modeFile = path.join(dir, 'mode.txt');
  const countFile = path.join(dir, 'count.txt');
  fs.writeFileSync(modeFile, 'fail');
  fs.writeFileSync(countFile, '');
  const fakeAgy = path.join(dir, 'agy');
  fs.writeFileSync(fakeAgy, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
// The two CLI calls run in parallel. An append cannot lose a concurrent increment.
if (args[0] === 'login' && args[1] === '--status') process.exit(2);
fs.appendFileSync(${JSON.stringify(countFile)}, (args[0] === '-p' ? args[1] : args[0]) + '\\n');
if (mode === 'fail') process.exit(1);
if (args[0] === 'usage' && args[1] === '--json') {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.88, reset_time: '2026-12-03T12:00:00Z' },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.73, reset_time: '2026-12-08T12:00:00Z' },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}
if (args[0] === '-p' && args[1] === '/credits' && args[2] === '--output-format' && args[3] === 'json') {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: { name: 'credits', data: { remaining_credits: 125, upgrade_uri: 'https://antigravity.google/g1-upgrade' } },
  }));
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });

  const bridge = new ExternalAgentBridge({
    env: { HOME: dir, PATH: process.env.PATH, CWEB_AGY_BIN: fakeAgy },
  });
  const staleAt = Date.now() - 60_000;
  const oldWindows = [{ key: 'primary', usedPercent: 20, remainingPercent: 80, windowDurationMins: 300, resetsAt: Date.now() + 60_000 }];
  bridge._agyQuotaCache = { at: staleAt, windows: oldWindows };

  // Failed CLI preserves prior cache timestamp & windows and marks stale
  const failed = await bridge.getPlatformUsageSummary();
  assert.equal(failed.agy.stale, true);
  assert.equal(failed.agy.at, staleAt);
  assert.deepEqual(failed.agy.windows, oldWindows);

  // Successful CLI parses official usage + credits and clears stale flag
  fs.writeFileSync(modeFile, 'ok');
  const [freshA, freshB] = await Promise.all([
    bridge.getPlatformUsageSummary(dir, { force: true }),
    bridge.getPlatformUsageSummary(dir, { force: true }),
  ]);
  assert.equal(freshA.agy.stale, false);
  assert.equal(freshA.agy.windows[0].remainingPercent, 88);
  assert.equal(freshA.agy.windows[1].remainingPercent, 73);
  assert.deepEqual(freshA.agy.credits, { remainingCredits: 125, upgradeUrl: 'https://antigravity.google/g1-upgrade' });
  assert.deepEqual(freshB.agy.windows, freshA.agy.windows);
  // Concurrent calls deduplicated: 2 calls from failed attempt + 2 calls (usage + credits) from concurrent force = 4 total
  assert.deepEqual(fs.readFileSync(countFile, 'utf8').trim().split('\n').sort(), ['/credits', '/credits', 'usage', 'usage']);
});
