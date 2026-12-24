import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneStateArtifacts, collectKnownThreadIds } from '../src/state-maintenance.mjs';

test('state maintenance removes only stale interrupted schema swaps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-maintenance-'));
  const stale = path.join(dir, 'schema-stable.123.abcdef.tmp');
  const staleModelTmp = path.join(dir, 'model-settings.json.12345678-1234-1234-1234-123456789abc.tmp');
  const fresh = path.join(dir, 'schema-experimental.456.abcdef.bak');
  const unrelated = path.join(dir, 'keep-me.log');
  fs.mkdirSync(stale);
  fs.writeFileSync(staleModelTmp, '{}');
  fs.writeFileSync(fresh, 'fresh');
  fs.writeFileSync(unrelated, 'keep');
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  fs.utimesSync(staleModelTmp, old, old);

  const result = pruneStateArtifacts(dir);
  assert.deepEqual(result.removed.sort(), ['model-settings.json.12345678-1234-1234-1234-123456789abc.tmp', 'schema-stable.123.abcdef.tmp']);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(staleModelTmp), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(unrelated), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('maintenance never follows a schema-shaped symlink', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-maintenance-link-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const target=path.join(dir,'protected');fs.mkdirSync(target);
  fs.writeFileSync(path.join(target,'data'),'keep');
  fs.symlinkSync(target,path.join(dir,'schema-stable.123.abcdef.tmp'));
  assert.deepEqual(pruneStateArtifacts(dir,{maxAgeMs:0}).removed,[]);
  assert.equal(fs.readFileSync(path.join(target,'data'),'utf8'),'keep');
});

test('collectKnownThreadIds unions external ledgers, neutral store, Codex sessions, and extras', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-known-ids-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'state');
  const codexHome = path.join(dir, 'codex');
  fs.mkdirSync(path.join(stateDir, 'external-turns'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions', '2026', '12', '08'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'archived_sessions'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'external-turns', 'ledger-tid.json'), '{}');
  fs.writeFileSync(path.join(stateDir, 'neutral-threads.json'), JSON.stringify({ threads: [{ id: 'neutral-tid' }] }));
  fs.writeFileSync(path.join(codexHome, 'sessions', '2026', '12', '08', 'rollout-2026-12-08T00-00-00-01a00000-0000-7000-8000-000000000103.jsonl'), '');
  fs.writeFileSync(path.join(codexHome, 'archived_sessions', 'rollout-2026-12-01T00-00-00-01a00000-0000-7000-8000-000000000101.jsonl'), '');

  const res = collectKnownThreadIds({ stateDirs: [stateDir], codexHomes: [codexHome], extraThreadIds: ['active-tid'] });
  assert.equal(res.complete, true);
  assert.equal(res.ids.has('ledger-tid'), true);
  assert.equal(res.ids.has('neutral-tid'), true);
  assert.equal(res.ids.has('01a00000-0000-7000-8000-000000000103'), true);
  assert.equal(res.ids.has('01a00000-0000-7000-8000-000000000101'), true);
  assert.equal(res.ids.has('active-tid'), true);
});

function stateFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-state-sweep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'state');
  fs.mkdirSync(dir);
  const now = Date.now() + 2 * 3_600_000;
  const write = (name, data = 'temporary') => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  return { root, dir, now, write };
}

const id = '55555555-2222-4222-8222-555555555555';

test('state sweep treats interrupted atomic writes only as files, never directories or hardlinks', t => {
  const { dir, now, write } = stateFixture(t);
  const userFile = write('model-settings.json.' + id + '.tmp/keep.txt');
  const neutral = write('neutral-threads.json.123.deadbeef.tmp');
  fs.linkSync(neutral, path.join(dir, 'another-link'));
  const keep = write('schema-stable.123.123456789abc.tmp', 'not a directory');
  const result = pruneStateArtifacts(dir, { now });
  assert.deepEqual(result.removed, []);
  for (const file of [userFile, neutral, keep]) assert.ok(fs.existsSync(file));
});

test('state sweep reclaims only expired monitor write fragments and supports a read-only preview', t => {
  const { dir, now, write } = stateFixture(t);
  const old = ['gcloud-usage.json.' + id + '.tmp', 'deepseek-balance.json.' + id + '.tmp', 'rate-limits.json.4286.tmp'];
  const keep = ['gcloud-usage.json', 'gcloud-usage.json.abc.tmp', 'deepseek-balance.json', 'rate-limits.json',
    'rate-limits.json.manual.tmp', 'sandbox-sessions.json.' + id + '.tmp', 'unrelated.json.' + id + '.tmp'];
  for (const name of old.concat(keep)) write(name);
  const recent = write('rate-limits.json.222.tmp');
  fs.utimesSync(recent, now / 1000, now / 1000);
  const preview = pruneStateArtifacts(dir, { now, dryRun: true });
  assert.deepEqual(preview.removed.sort(), old.slice().sort());
  assert.ok(old.every(name => fs.existsSync(path.join(dir, name))));
  const result = pruneStateArtifacts(dir, { now });
  assert.deepEqual(result.removed.sort(), old.slice().sort());
  assert.ok(keep.every(name => fs.existsSync(path.join(dir, name))));
  assert.ok(fs.existsSync(recent));
  assert.deepEqual(pruneStateArtifacts(dir, { now }).removed, []);
});

test('interrupted schema sweeps preflight mounts and links and retain the last backup', t => {
  const { root, dir, now, write } = stateFixture(t);
  const older = write('schema-stable.42.abcdef123456.bak/v1/Type.ts');
  const complete = write('schema-stable.43.abcdef123456.tmp/v2/Request.json');
  const mounted = write('schema-stable.44.abcdef123456.tmp/v2/Remote.json');
  const sibling = write('schema-stable.44.abcdef123456.tmp/Local.ts');
  const linked = write('schema-stable.45.abcdef123456.tmp/Local.ts');
  fs.symlinkSync(root, path.join(path.dirname(linked), 'v2'));
  const foreign = write('schema-stable.46.abcdef123456.tmp/README.md');
  const forbiddenMounts = { prefixes: [], mountPoints: [mounted] };
  const result = pruneStateArtifacts(dir, { now, forbiddenMounts });
  assert.deepEqual(result.removed, ['schema-stable.43.abcdef123456.tmp']);
  assert.equal(fs.existsSync(complete), false);
  for (const file of [older, mounted, sibling, linked, foreign]) assert.ok(fs.existsSync(file));
  write('schema-stable/_cweb-schema-manifest.json', '{}');
  write('schema-stable/ClientRequest.json', '{}');
  assert.deepEqual(pruneStateArtifacts(dir, { now, forbiddenMounts }).removed, ['schema-stable.42.abcdef123456.bak']);
});

test('state sweep skips unsafe ancestors, file mounts and missing mount topology', t => {
  const { root, dir, now, write } = stateFixture(t);
  const file = write('neutral-threads.json.123.deadbeef.tmp');
  const alias = path.join(root, 'alias');
  fs.symlinkSync(dir, alias);
  assert.equal(pruneStateArtifacts(alias, { now }).scanned, false);
  for (const forbiddenMounts of [{ unavailable: true }, { mountPoints: [dir] }, { mountPoints: [file] }]) {
    assert.deepEqual(pruneStateArtifacts(dir, { now, forbiddenMounts }).removed, []);
  }
  assert.ok(fs.existsSync(file));
});

test('a failed unlink is visible, not counted and does not strand another expired write', t => {
  const { dir, now, write } = stateFixture(t);
  const bad = write('neutral-threads.json.123.deadbeef.tmp');
  const ok = write('neutral-threads.json.124.cafebabe.tmp');
  const unlink = fs.unlinkSync;
  const hook = t.mock.method(fs, 'unlinkSync', file => {
    if (file === bad) throw Object.assign(new Error('private path'), { code: 'EACCES' });
    return unlink(file);
  });
  const result = pruneStateArtifacts(dir, { now });
  hook.mock.restore();
  assert.deepEqual(result.removed, [path.basename(ok)]);
  assert.equal(result.fileErrors, 1);
  assert.equal(JSON.stringify(result).includes('private path'), false);
  assert.ok(fs.existsSync(bad));
});

test('incomplete thread inventories cannot authorize removing model preferences', t => {
  const { root, dir, write } = stateFixture(t);
  const ledgers = write('external-turns/here.json');
  const remoteFile = write('sessions/2026/12/01/rollout-01a00000-0000-7000-8000-000000000103.jsonl');
  const alias = path.join(root, 'alias');
  fs.symlinkSync(dir, alias);
  assert.equal(collectKnownThreadIds({ stateDirs: [alias], codexHomes: [alias] }).complete, false);
  const result = collectKnownThreadIds({
    stateDirs: [dir], codexHomes: [dir], forbiddenMounts: { mountPoints: [path.dirname(ledgers), path.dirname(remoteFile)] },
  });
  assert.equal(result.complete, false);
  assert.equal(result.ids.size, 0);
});

test('a malformed neutral store cannot qualify as a complete empty inventory', t => {
  const { dir, write } = stateFixture(t);
  for (const threads of [null, 'not loaded', { live: {} }, [{ id: '  ' }]]) {
    write('neutral-threads.json', JSON.stringify({ threads }));
    assert.equal(collectKnownThreadIds({ stateDirs: [dir] }).complete, false);
  }
});
