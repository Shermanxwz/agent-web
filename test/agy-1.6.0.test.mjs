import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ExternalAgentBridge, agyQuotaWindowsFromSummary } from '../src/external-agent-bridge.mjs';
import { parseAgyAcpUsage, supportsAgyTurnFork } from '../src/agy-native.mjs';

const model = 'agy/gemini-4-neon';
const markdown = [
  '### Session', '- Context: 9438 / 1048576 tokens (1%)',
  '- Total tokens: 18767 (input: 11615, cached read: 7098, output: 54, incl. 50 thinking)',
  '', '### Quota', '- **Gemini Models**',
  '  - Weekly Limit Remaining: 10% (resets 2020-01-05 12:00 HKT)',
  '  - Five Hour Limit Remaining: 99% (resets 2020-01-03 12:00 HKT)',
  '- **Claude and GPT models**', '  - Weekly Limit Remaining: 88%', '  - Five Hour Limit Remaining: 100%',
].join('\n');

test('1.6.0 ACP usage separates context from the cumulative counters and preserves unavailable vs exhausted buckets', () => {
  const u = parseAgyAcpUsage(markdown);
  assert.equal(u.used, 9438);
  assert.equal(u.size, 1048576);
  assert.deepEqual(u.total, { inputTokens: 11615, cachedInputTokens: 7098, outputTokens: 54, reasoningOutputTokens: 50, totalTokens: 18767 });
  const w = agyQuotaWindowsFromSummary(u);
  assert.deepEqual(w.map(v => v.remainingPercent), [99, 10, 100, 88]);
  assert.equal(w[1].resetsAt, Date.parse('2020-01-05T04:00:00Z'));
  assert.equal(w[2].resetsAt, null);
  assert.equal(parseAgyAcpUsage('session missing'), null);
  assert.equal(parseAgyAcpUsage('- Context: 0 / 1048576 tokens (0%)\n- Total tokens: 0').total.totalTokens, 0);
  for (const missing of [{}, { remaining_amount: 0 }, { remaining_fraction: '' }, { remaining_fraction: null }, { remaining_fraction: 'NaN' }]) {
    const windows = agyQuotaWindowsFromSummary({ command: { data: { groups: [{ name: 'Gemini', buckets: [
      { window: '5h', ...missing }, { window: 'weekly', remaining_fraction: 0 },
    ] }] } } });
    assert.deepEqual(windows.map(x => [x.key, x.remainingPercent]), [['secondary', 0]]);
  }
});

// Isolated CLI process. Only persist command names and public control metadata.
async function fixture(md) {
  const fs = await import('node:fs');
  const readline = await import('node:readline');
  const [cmd, flag] = process.argv.slice(2);
  const dir = process.env.HOME;
  const file = dir + '/signed-in';
  const log = m => fs.appendFileSync(dir + '/calls', JSON.stringify(m) + '\n');
  log({ cmd, flag, limit: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE });
  if (cmd === 'login' && flag === '--status') {
    if (fs.existsSync(file)) console.log('Signed in as test@example.org (Google OAuth).');
    else { console.error("Error: not signed in; run 'agy login' to sign in"); process.exitCode = 1; }
    return;
  }
  if (cmd === 'logout') {
    fs.rmSync(file, { force: true });
    console.error('headless keyring unavailable');
    process.exitCode = 1;
    return;
  }
  if (cmd === 'login' && flag === '--no-browser') {
    process.stdout.write('Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=placeholder');
    setTimeout(() => console.log('&state=private-state\nPaste the authorization code (or full callback URL) and press Enter:'), 10);
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', line => {
      if (line.endsWith('valid-code')) fs.writeFileSync(file, 'ok');
      else { console.error('do-not-log ' + line); process.exitCode = 1; }
      rl.close();
    });
    return;
  }
  if (cmd === 'models') return console.log('gemini-4-neon-high\tGemini 4 Neon (High)');
  if (cmd === 'usage') return console.log(JSON.stringify({ status: 'SUCCESS', command: { data: {
    groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.31 }] }],
  } } }));
  if (cmd !== 'acp') return;
  const send = msg => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
  const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });
  let step = -1;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    const { id, method, params } = JSON.parse(line);
    const reply = result => send({ id, result });
    const sid = params.sessionId;
    const text = params.prompt?.[0]?.text;
    log({ method, sid, text, meta: params._meta });
    if (method === 'initialize') return reply({ agentInfo: { version: process.env.CLI_VERSION },
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, fork: {} } } });
    if (['session/new', 'session/resume', 'session/fork'].includes(method)) {
      const fork = method === 'session/fork';
      if (fork && params._meta?.jetbrains?.air?.fork?.messageId === 'step-999') {
        return send({ id, error: { code: -32602, message: 'invalid message id' } });
      }
      const sessionId = fork ? 'branch' : sid || 'base';
      reply({ sessionId, configOptions: [] });
      if (!process.env.NO_USAGE) setTimeout(() => update(sessionId, {
        sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'usage' }],
      }), fork ? 40 : 0);
      return;
    }
    if (method !== 'session/prompt') return reply({});
    if (text === '/usage') {
      const answer = sid === 'branch' ? md.replace('18767', '9329').replace('9438', '9329') : md;
      for (const part of [answer.slice(0, 17), answer.slice(17)]) {
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } });
      }
      return setTimeout(() => reply({ stopReason: 'end_turn' }), 15);
    }
    step += 2;
    const messageId = 'step-' + step;
    update(sid, { sessionUpdate: 'agent_thought_chunk', messageId, content: { type: 'text', text: 'planning' } });
    update(sid, { sessionUpdate: 'usage_update', size: 1048576, used: 9438, _meta: { antigravity: {
      turnUsage: { inputTokens: 2314, outputTokens: 26, cachedReadTokens: 7098, totalTokens: 9438 },
    } } });
    update(sid, { sessionUpdate: 'agent_message_chunk', ...(step === 1 ? {} : { messageId }), content: { type: 'text', text: 'reply ' + step } });
    setTimeout(() => reply({ stopReason: 'end_turn' }), 25);
  });
}

async function harness(t, { version = '1.6.0', auth = true, advertised = true } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-native-'));
  const binary = path.join(dir, 'agy');
  await mkdir(path.join(dir, '.gemini'));
  await writeFile(binary, '#!' + process.execPath + '\n(' + fixture.toString() + ')(' + JSON.stringify(markdown) + ');', { mode: 0o755 });
  if (auth) await writeFile(path.join(dir, 'signed-in'), 'ok');
  const events = [];
  const env = { PATH: process.env.PATH, HOME: dir, CWEB_AGY_BIN: binary, CLI_VERSION: version,
    CWEB_AGY_ACP: '1', CWEB_EXTERNAL_AGENTS: '1', NO_USAGE: advertised ? '' : '1' };
  const policy = { enabled: false, thresholdTokens: 200000 };
  const b = new ExternalAgentBridge({ env, getContextPolicy: () => policy, getStateDir: () => dir,
    publishNotification: e => events.push(structuredClone(e)) });
  t.after(async () => {
    await b.prepareShutdown();
    await rm(dir, { recursive: true, force: true });
  });
  const turn = async text => {
    await b.startExternalTurn({ threadId: 'src', params: { model, cwd: dir, input: [{ type: 'text', text }] },
      codex: { request: async () => ({ thread: { id: 'src', cwd: dir, turns: [] } }) } });
    for (let i = 0; i < 500 && b.activeRuns.size; ++i) await sleep(10);
    assert.equal(b.activeRuns.size, 0);
    const ledger = await b.readLedger('src');
    assert.equal(ledger.externalTurns.at(-1).status, 'completed');
    return ledger;
  };
  const calls = async () => (await readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n').map(row => JSON.parse(row));
  const config = { binary, poolKey: b.runKey('src'), cwd: dir, stateDir: dir, hostGemini: path.join(dir, '.gemini'),
    baseEnv: { ...env, AGY_CLI_AUTO_COMPACT_OVERRIDE: '90000' }, rawModel: 'gemini-4-neon' };
  return { dir, b, policy, events, turn, calls, config, pool: b.agyAcpPool };
}

test('warm /usage is isolated, refreshes UI and is coalesced, active and unadvertised sessions use CLI quota only', async t => {
  const { b, turn, calls, events, pool, config } = await harness(t);
  const ledger = await turn('hello');
  assert.equal(ledger.lastTokenUsage?.total.totalTokens, 18767);
  assert.equal(ledger.estimatedInputTokens, 9438);
  assert.equal(ledger.cumulativeTotalTokens, 18767);
  assert.equal(JSON.stringify(ledger.externalTurns).includes('### Quota'), false);
  const live = events.filter(e => e.method === 'thread/tokenUsage/updated');
  assert.ok(live.some(e => e.params.tokenUsage.last.inputTokens === 9438 && e.params.tokenUsage.modelContextWindow === 1048576));
  assert.equal(live.at(-1).params.agyQuota.windows[0].remainingPercent, 99);
  const account = (await b.getPlatformUsageSummary(undefined, { force: true })).agy;
  assert.equal(account.source, 'official-acp');
  assert.equal(account.windows[0].remainingPercent, 99);
  const pair = await Promise.all([pool.readUsage(config.poolKey), pool.readUsage(config.poolKey)]);
  assert.equal(pair[0].total.totalTokens, 18767);
  assert.equal((await calls()).filter(c => c.text === '/usage').length, 3);
  const entry = pool.entries.get(config.poolKey);
  entry.inReactiveHold = true;
  assert.equal(await pool.readUsage(config.poolKey), null);
  entry.inReactiveHold = false;
  await turn('/usage');
  assert.equal((await calls()).filter(c => c.method === 'session/prompt' && c.text !== '/usage').length, 1);
  entry.availableCommands = [];
  assert.equal((await b.getPlatformUsageSummary(undefined, { force: true })).agy.windows[0].remainingPercent, 31);
  await pool.closeThreadSession(config.poolKey);
  await turn('/usage');
  assert.equal((await calls()).filter(c => c.cmd === 'usage' && c.flag === '--json').length, 2);
});

test('ACP persists thought and response IDs, cuts inside the cold archive and leaves the source unchanged even on -32602', async t => {
  const { b, turn, calls } = await harness(t);
  await turn('one');
  const ledger = await turn('two');
  assert.deepEqual(ledger.externalTurns.map(t => t.agyMessageId), ['step-1', 'step-3']);
  const [one, two] = ledger.externalTurns;
  b.getColdArchive().saveTurns('src', [one]);
  await b.writeLedger('src', { ...ledger, externalTurns: [two], coldTurnCount: 1 });
  const read = async () => (await b.readLedger('src', undefined, { readonly: true, includeCold: true })).externalTurns;
  const before = await read();
  assert.equal(before.length, 2);
  const branch = await b.forkAgyThread({ sourceThreadId: 'src', lastTurnId: one.turnId, newThreadId: 'cut' });
  const dst = await b.readLedger('cut', undefined, { includeCold: true });
  assert.equal(branch.turnCount, 1);
  assert.equal(dst.externalTurns.length, 1);
  assert.equal(dst.externalTurns[0].agyMessageId, 'step-1');
  assert.equal(dst.externalTurns[0].agySessionId, 'branch');
  assert.notEqual(dst.externalTurns[0].turnId, one.turnId);
  assert.equal(dst.lastAgySyncedTurnCount, 1);
  assert.equal(dst.cumulativeTotalTokens, 9329);
  assert.equal(dst.lastTokenUsage.total.totalTokens, 9329);
  assert.equal(JSON.stringify(dst).includes('reply 3'), false);
  assert.deepEqual((await calls()).find(c => c.method === 'session/fork').meta, { jetbrains: { air: { fork: { messageId: 'step-1' } } } });
  await assert.rejects(b.forkAgyThread({ sourceThreadId: 'src', lastTurnId: 'unknown' }), { status: 409 });
  const h = b.agyAcpPool;
  await assert.rejects(h.forkSession({ poolKey: b.runKey('bad'), binary: b.resolveBinaries().agyBin,
    cwd: ledger.cwd, stateDir: b.getStateDir(), hostGemini: b.getGeminiHome(), baseEnv: b.env,
    sourceSessionId: 'base', messageId: 'step-999' }), { status: 409, code: 'AGY_ACP_FORK_UNSUPPORTED' });
  assert.deepEqual(await read(), before);
});

test('legacy CLI cannot silently accept a per-turn request as a full clone', async t => {
  assert.equal(supportsAgyTurnFork('1.5.28'), true);
  assert.equal(supportsAgyTurnFork('1.5.27'), false);
  assert.equal(supportsAgyTurnFork(''), false);
  const { pool, config, calls } = await harness(t, { version: '1.5.27', advertised: false });
  await assert.rejects(pool.forkSession({ ...config, sourceSessionId: 'src', messageId: 'step-1' }), { status: 409 });
  assert.equal((await calls()).some(c => c.method === 'session/fork'), false);
  assert.equal((await pool.forkSession({ ...config, sourceSessionId: 'src' })).sessionId, 'branch');
});

test('early compaction uses actual token counts, changes worker only on transitions and clears inherited overrides on disable', async t => {
  const { pool, config, policy, calls } = await harness(t);
  const first = await pool.ensureTurnSession(config);
  policy.enabled = true;
  config.desiredSessionId = first.agySessionId;
  const second = await pool.ensureTurnSession(config);
  assert.notEqual(second.child.pid, first.child.pid);
  assert.equal((await pool.ensureTurnSession(config)).child.pid, second.child.pid);
  policy.thresholdTokens = 330000;
  await pool.ensureTurnSession(config);
  await pool.forkSession({ ...config, poolKey: 'branch', sourceSessionId: 'base' });
  policy.enabled = false;
  await pool.ensureTurnSession(config);
  assert.deepEqual((await calls()).filter(c => c.cmd === 'acp').map(c => c.limit), [undefined, '200000', '330000', '330000', undefined]);
});

test('keyring-only login, split URL, rejected callback, status, and headless logout never expose secrets', async t => {
  const { b, calls, turn, events } = await harness(t, { auth: false });
  assert.equal((await b.refreshAgyAuthStatus()).authenticated, false);
  const start = await b.startAgyOAuthLogin();
  assert.ok(start.authUrl.endsWith('state=private-state'));
  const failure = await b.submitAgyOAuthCode({ code: '4/secret-code-example' });
  assert.equal(failure.ok, false);
  assert.doesNotMatch(JSON.stringify(failure), /do-not-log|secret-code-example/);
  const expired = await turn('https://antigravity.google/oauth-callback?code=expired-code');
  assert.doesNotMatch(JSON.stringify([expired, events]), /expired-code/);
  const logged = await turn('/login');
  assert.doesNotMatch(JSON.stringify(logged), /private-state/);
  await turn('https://antigravity.google/oauth-callback?code=valid-code');
  assert.equal(b.getExternalAuthStatus().agy.email, 'test@example.org');
  assert.equal(b.isAgyAuthenticated(), true);
  const loggedOut = await turn('/logout');
  assert.equal(b.isAgyAuthenticated(), false);
  assert.doesNotMatch(JSON.stringify([loggedOut, events]), /secret-code-example|do-not-log|valid-code/);
  const log = await calls();
  assert.ok(log.some(c => c.cmd === 'login' && c.flag === '--no-browser'));
  assert.ok(log.some(c => c.cmd === 'logout'));
  assert.equal(log.some(c => c.cmd === 'acp'), false);
});
