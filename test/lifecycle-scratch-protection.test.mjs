import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCodexWebLifecycleMaintenance } from '../src/lifecycle-maintenance.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-gc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const brain = path.join(home, 'antigravity-cli', 'brain');
  const nowMs = Date.now();
  const old = new Date(nowMs - 45 * 86_400_000);
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  function write(rel) {
    const file = path.join(brain, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
    for (let p = file; p !== brain; p = path.dirname(p)) fs.utimesSync(p, old, old);
    return file;
  }
  const run = (opts = {}) => runCodexWebLifecycleMaintenance({
    stateDir, geminiHomes: [home], summaryStatePath: null, nowMs,
    forbiddenMounts: { prefixes: ['/mnt/', '/media/'], mountPoints: [] }, ...opts,
  });
  return { brain, run, write };
}

test('scratch expiry preserves whole checkouts, worktrees and pinned folders only', async t => {
  const { run, write } = fixture(t);
  const pinned = ['clone/.git/HEAD', 'clone/lib/a', 'nested/wt/.git', 'nested/wt/b',
    'pin/.keep', 'pin/sub/data', 'p2/.log-cleanup.keep', 'p2/data',
    'root.lock'].map(p => write('idle/scratch/' + p));
  const trash = write('idle/scratch/free/temp');
  const preview = await run({ dryRun: true });
  assert.equal(preview.agyScratchProtected, 4);
  assert.equal(preview.agyScratchRemoved, 1);
  assert.ok(fs.existsSync(trash));
  const actual = await run();
  assert.equal(actual.agyScratchRemoved, 1);
  assert.equal(actual.agyScratchBytesSaved, preview.agyScratchBytesSaved);
  for (const f of pinned) assert.ok(fs.existsSync(f), path.basename(f));
  assert.equal(fs.existsSync(trash), false);
  assert.equal((await run()).agyScratchRemoved, 0);
});

test('a protected scratch subtree also blocks orphan session deletion including deep pins', async t => {
  const { brain, run, write } = fixture(t);
  const pinned = [write('git/scratch/check/.git/HEAD'), write('keep/scratch/.keep'),
    write('deep/scratch/a/b/c/d/e/f/.log-cleanup.keep')];
  write('free/scratch/download');
  const opts = { orphanUngatedFallbackDays: 7 };
  const preview = await run({ ...opts, dryRun: true });
  assert.equal(preview.orphanBrainRemoved, 1);
  const actual = await run(opts);
  assert.deepEqual(actual.warnings, []);
  assert.equal(actual.agyScratchProtected, 3);
  assert.equal(actual.orphanBrainRemoved, 1);
  assert.ok(!fs.existsSync(path.join(brain, 'free')));
  for (const f of pinned) assert.ok(fs.existsSync(f));
});

test('an active run and a symlink marker stay untouched without following links', async t => {
  const { run, write } = fixture(t);
  const live = write('active/scratch/session.txt');
  const source = write('idle/scratch/pinned/not-disposable');
  const symlink = path.join(path.dirname(source), '.git');
  fs.symlinkSync('missing', symlink);
  const externalBridge = { activeRuns: new Map([['run', { engine: 'agy', sessionId: 'active' }]]) };
  const stats = await run({ externalBridge });
  assert.ok(fs.existsSync(live));
  assert.ok(fs.existsSync(source));
  assert.equal(stats.agyScratchRemoved, 0);
  assert.ok(fs.lstatSync(symlink).isSymbolicLink());
});

test('reference-only orphan GC preserves a worktree as well as its sidecars', async t => {
  const { brain, run, write } = fixture(t);
  const pinned = write('git/scratch/sub/.git');
  const dbDir = path.resolve(brain, '..', 'conversations');
  fs.mkdirSync(dbDir, { recursive: true });
  const db = path.join(dbDir, 'git.db');
  fs.writeFileSync(db, '');
  fs.utimesSync(db, 1, 1);
  write('other/lost');
  const stat = await run({ referencesOnly: true, orphanUngatedFallbackDays: 7 });
  assert.deepEqual(stat.warnings, []);
  assert.equal(stat.agyScratchProtected, 1);
  assert.equal(stat.orphanBrainRemoved, 1);
  assert.ok(fs.existsSync(pinned));
  assert.ok(fs.existsSync(db));
  assert.ok(!fs.existsSync(path.join(brain, 'other')));
});

test('a newly pinned directory and a replaced file survive changes after inventory', async t => {
  const { run, write } = fixture(t);
  const a = write('idle/scratch/first');
  const b = write('idle/scratch/sibling/sub/value');
  const c = write('idle/scratch/sub/replaced');
  const pin = path.join(path.dirname(path.dirname(b)), '.keep');
  const lstat = fs.lstatSync;
  let seen = false;
  t.mock.method(fs, 'lstatSync', (p, options) => {
    if (!seen && [a, b, c].includes(p) && options?.throwIfNoEntry === false) {
      seen = true;
      fs.writeFileSync(pin, '');
      fs.renameSync(c, c + '.old');
      fs.writeFileSync(c, 'new');
    }
    return lstat(p, options);
  });
  const stats = await run();
  assert.equal(seen, true);
  assert.deepEqual(stats.warnings, []);
  assert.equal(stats.agyScratchRemoved, 1);
  assert.ok(!fs.existsSync(a));
  assert.ok(fs.existsSync(b));
  assert.equal(fs.readFileSync(c, 'utf8'), 'new');
});
