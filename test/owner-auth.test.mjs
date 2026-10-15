import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OWNER_REFRESH_ARGS, OwnerAuth, collectionAuthText, syncCollectionAuth, runOwnerCodex } from '../src/owner-auth.mjs';

const NOW = Date.UTC(2026, 9, 14, 12);
const MINUTE = 60_000;

test('owner renewal uses only official account/read, never a model turn, and always closes the private client', async () => {
  const calls = [];
  const clientFactory = options => ({
    async start() { calls.push(['start', options]); },
    async request(method, params) { calls.push([method, params]); return { account: { type: 'chatgpt' } }; },
    async closeAsync() { calls.push(['close']); },
  });
  assert.equal(await runOwnerCodex({ command: '/fixture/codex', cwd: os.tmpdir(), env: { CODEX_HOME: '/fixture/owner' }, timeoutMs: 1000, clientFactory }), 0);
  assert.deepEqual(calls.map(call => call[0]), ['start', 'account/read', 'close']);
  assert.deepEqual(calls[1][1], { refreshToken: true });
  assert.equal(calls[0][1].env.CODEX_HOME, '/fixture/owner');
  let closed = false;
  await assert.rejects(runOwnerCodex({ timeoutMs: 1000, clientFactory: () => ({
    async start() {}, async request() { throw new Error('offline'); }, async closeAsync() { closed = true; },
  }) }));
  assert.equal(closed, true);
});

function jwt(expMs) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ exp: Math.floor(expMs / 1000) })}.signature`;
}

function ownerLogin({ access = jwt(NOW + 60 * MINUTE), refresh = 'refresh-1' } = {}) {
  return `${JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: { id_token: 'id-1', access_token: access, refresh_token: refresh, account_id: 'acct-1' },
    last_refresh: '2026-10-01T00:00:00Z',
  }, null, 2)}\n`;
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-auth-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceHome = path.join(root, 'owner');
  const targetDir = path.join(root, 'collection', 'home', '.codex');
  fs.mkdirSync(sourceHome, { recursive: true });
  fs.mkdirSync(targetDir, { recursive: true });
  return { sourceHome, source: path.join(sourceHome, 'auth.json'), target: path.join(targetDir, 'auth.json') };
}

function accessOf(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).tokens.access_token;
}

test('collection copy blanks only the refresh token of a ChatGPT login', () => {
  const owner = JSON.parse(ownerLogin());
  const copy = JSON.parse(collectionAuthText(ownerLogin()));
  assert.equal(copy.tokens.refresh_token, '');
  assert.deepEqual({ ...copy.tokens, refresh_token: 'refresh-1' }, owner.tokens);
  const { tokens: copyTokens, ...copyRest } = copy;
  const { tokens: ownerTokens, ...ownerRest } = owner;
  assert.deepEqual(copyRest, ownerRest);
});

test('API-key login is copied unchanged and an unparsable owner file yields no copy', () => {
  const key = '{"OPENAI_API_KEY":"sk-test"}\n';
  assert.equal(collectionAuthText(key), key);
  assert.equal(collectionAuthText('{'), null);
  assert.equal(collectionAuthText(''), null);
});

test('sync writes a 0600 copy atomically, skips unchanged, replaces stale and removes when the owner login is missing', async (t) => {
  const { source, target, sourceHome } = setup(t);
  fs.writeFileSync(source, ownerLogin());
  assert.equal(await syncCollectionAuth(source, target), true);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).tokens.refresh_token, '');
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['auth.json'], 'no temporary file is left behind');
  assert.equal(await syncCollectionAuth(source, target), false, 'an unchanged copy is not rewritten');

  const renewed = jwt(NOW + 9 * 24 * 60 * MINUTE);
  const replacement = path.join(sourceHome, 'auth.json.new');
  fs.writeFileSync(replacement, ownerLogin({ access: renewed }));
  fs.renameSync(replacement, source);
  assert.equal(await syncCollectionAuth(source, target), true);
  assert.equal(accessOf(target), renewed);

  fs.rmSync(source);
  await syncCollectionAuth(source, target);
  assert.equal(fs.existsSync(target), false);
});

test('an API-key owner login is copied as is', async (t) => {
  const { source, target } = setup(t);
  fs.writeFileSync(source, '{"OPENAI_API_KEY":"sk-test"}\n');
  await syncCollectionAuth(source, target);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"OPENAI_API_KEY":"sk-test"}\n');
});

test('owner refresh starts only near expiry, is throttled, shares one run and uses the exact owner argv', async (t) => {
  const { source, sourceHome } = setup(t);
  const calls = [];
  let clock = NOW;
  const runner = async (call) => {
    calls.push(call);
    fs.writeFileSync(source, ownerLogin({ access: jwt(clock + 10 * 24 * 60 * MINUTE) }));
    return 0;
  };
  const auth = new OwnerAuth({ sourceCodexHome: sourceHome, codexBin: '/opt/codex/bin/codex', runner, now: () => clock });

  fs.writeFileSync(source, ownerLogin({ access: jwt(NOW + 11 * MINUTE) }));
  assert.equal(await auth.ensureFresh(), false, 'a token outside the 10 minute window is left alone');
  assert.equal(calls.length, 0);

  fs.writeFileSync(source, ownerLogin({ access: jwt(NOW + 9 * MINUTE) }));
  assert.equal(await auth.ensureFresh(), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['app-server', '--listen', 'stdio://']);
  assert.deepEqual(OWNER_REFRESH_ARGS, ['app-server', '--listen', 'stdio://']);
  assert.equal(calls[0].command, '/opt/codex/bin/codex');
  assert.equal(calls[0].cwd, os.tmpdir());
  assert.equal(calls[0].env.CODEX_HOME, path.resolve(sourceHome));
  assert.equal(calls[0].timeoutMs, 120_000);
  assert.equal(await auth.ensureFresh(), false, 'a renewed token needs no second run');

  fs.writeFileSync(source, ownerLogin({ access: jwt(NOW - MINUTE) }));
  clock += MINUTE;
  assert.equal(await auth.ensureFresh(), false, 'a run within five minutes is throttled');
  assert.equal(calls.length, 1);

  clock += 5 * MINUTE;
  const [first, second] = await Promise.all([auth.ensureFresh(), auth.ensureFresh()]);
  assert.equal(first, true);
  assert.equal(second, true);
  assert.equal(calls.length, 2, 'concurrent callers share one owner run');
});

test('an owner refresh that exits non-zero or leaves the token unchanged is not a success', async (t) => {
  const { source, target, sourceHome } = setup(t);
  fs.writeFileSync(source, ownerLogin({ access: jwt(NOW - MINUTE) }));
  const exitFailure = new OwnerAuth({ sourceCodexHome: sourceHome, now: () => NOW, runner: async () => 3 });
  assert.equal(await exitFailure.ensureFresh(), false);
  const noChange = new OwnerAuth({ sourceCodexHome: sourceHome, now: () => NOW, runner: async () => 0 });
  assert.equal(await noChange.ensureFresh(), false);
  assert.equal(fs.existsSync(target), false);
});

test('attach writes the copy, follows owner changes while attached and release stops the timers', async (t) => {
  const { source, target, sourceHome } = setup(t);
  fs.writeFileSync(source, ownerLogin({ access: jwt(NOW + 60 * MINUTE) }));
  const auth = new OwnerAuth({ sourceCodexHome: sourceHome, now: () => NOW, runner: async () => 1, watchMs: 20, checkMs: 60_000 });
  t.after(() => auth.close());
  const release = await auth.attach(target);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).tokens.refresh_token, '');
  assert.notEqual(auth.timer, null);

  const renewed = jwt(NOW + 90 * MINUTE);
  fs.writeFileSync(source, ownerLogin({ access: renewed }));
  // The watch compares size and modification time; the renewed login has the same size, so its time is moved on
  // explicitly, and a loaded machine gets up to 10 s to notice.
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(source, later, later);
  for (let attempt = 0; attempt < 500 && accessOf(target) !== renewed; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(accessOf(target), renewed);

  release();
  assert.equal(auth.timer, null);
  assert.equal(auth.targets.size, 0);
});
