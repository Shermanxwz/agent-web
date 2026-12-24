import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelSettingsStore, modelScopeKey, normalizeModelSettingsStore } from '../src/model-settings.mjs';

test('modelScopeKey separates main workspace from each collection', () => {
  assert.equal(modelScopeKey(''), 'default');
  assert.equal(modelScopeKey(null), 'default');
  assert.equal(modelScopeKey('col-alpha'), 'collection:col-alpha');
  assert.equal(modelScopeKey('  col-beta  '), 'collection:col-beta');
});

test('ModelSettingsStore persists main workspace, collections, and per-thread models independently', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-model-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const filePath = path.join(dir, 'model-settings.json');
  const store = new ModelSettingsStore(filePath);
  assert.deepEqual(store.get(), { scopes: {}, threads: {} });

  store.update({ scopeKey: 'default', model: 'gpt-5.4', effort: 'high' });
  store.update({ scopeKey: 'collection:alpha', model: 'agy/gemini-4-argon', effort: 'max' });
  store.update({ scopeKey: 'collection:beta', model: 'dsh/deepseek-flash', effort: 'medium' });

  // Updating a thread's last-used model without scopeKey must not overwrite workspace/collection defaults
  store.update({ threadId: 'thread-1', model: 'agy/gemini-4-argon', effort: 'high' });
  store.update({ threadId: 'thread-2', model: 'gpt-5.4', effort: 'xhigh' });

  const reloaded = new ModelSettingsStore(filePath);
  const snapshot = reloaded.get();
  assert.equal(snapshot.scopes.default.model, 'gpt-5.4');
  assert.equal(snapshot.scopes.default.effort, 'high');
  assert.equal(snapshot.scopes['collection:alpha'].model, 'agy/gemini-4-argon');
  assert.equal(snapshot.scopes['collection:alpha'].effort, 'max');
  assert.equal(snapshot.scopes['collection:beta'].model, 'dsh/deepseek-flash');
  assert.equal(snapshot.threads['thread-1'].model, 'agy/gemini-4-argon');
  assert.equal(snapshot.threads['thread-2'].model, 'gpt-5.4');
  assert.equal(snapshot.threads['thread-2'].effort, 'xhigh');

  // Clear thread record while keeping scopes untouched
  reloaded.update({ threadId: 'thread-1', model: null });
  assert.equal(reloaded.get().threads['thread-1'], undefined);
  assert.equal(reloaded.get().scopes.default.model, 'gpt-5.4');

  // Reject invalid keys or empty updates
  assert.throws(() => reloaded.update({}), (err) => err.code === 'INVALID_MODEL_SETTINGS');
  assert.throws(() => reloaded.update({ scopeKey: 'invalid scope!', model: 'gpt-5.4' }), (err) => err.code === 'INVALID_MODEL_SCOPE');
});

test('normalizeModelSettingsStore ignores malformed entries and caps size', () => {
  const scopes = {};
  for (let i = 0; i < 140; i += 1) {
    scopes[`collection:c-${i}`] = { model: `gpt-${i}`, effort: 'high', updatedAt: 1000 + i };
  }
  const normalized = normalizeModelSettingsStore({
    scopes: {
      ...scopes,
      badScope: 'not-an-object',
      'collection:empty': { model: '' },
    },
    threads: {
      t1: { model: 'agy/test', effort: 'HIGH', updatedAt: 5000 },
      t2: { model: 123 },
    },
  });
  assert.equal(Object.keys(normalized.scopes).length, 128);
  assert.equal(normalized.scopes['collection:c-139'].model, 'gpt-139');
  assert.equal(normalized.threads.t1.effort, 'high');
  assert.equal(normalized.threads.t2, undefined);
});

test('normalizeModelSettingsStore strips removed cweb/orchestrator fields while keeping official AGY orchestrator models', () => {
  const normalized = normalizeModelSettingsStore({
    scopes: {
      default: {
        model: 'agy/gemini-pro-orchestrator-neon',
        effort: '',
        updatedAt: 5000,
        orchestrator: { plannerModel: 'gpt-6.2-sol', executorModel: 'agy/gemini-4-hydrogen' },
      },
      'collection:legacy': {
        model: 'cweb/orchestrator',
        effort: '',
        updatedAt: 5001,
        orchestrator: { plannerModel: 'agy/gemini-4-neon', executorModel: 'agy/gemini-4-hydrogen' },
      },
    },
    threads: {
      pinnedOrch: {
        model: 'cweb/orchestrator',
        pinned: true,
        pinnedAt: 6000,
        updatedAt: 6001,
        orchestrator: { plannerModel: 'gpt-6.2-sol', executorModel: 'agy/gemini-4-neon' },
      },
    },
  });
  assert.equal(normalized.scopes.default.model, 'agy/gemini-pro-orchestrator-neon');
  assert.equal('orchestrator' in normalized.scopes.default, false);
  assert.equal(normalized.scopes['collection:legacy'], undefined);
  assert.equal(normalized.threads.pinnedOrch.pinned, true);
  assert.equal(normalized.threads.pinnedOrch.model, '');
  assert.equal('orchestrator' in normalized.threads.pinnedOrch, false);
});

test('ModelSettingsStore.prune removes dead scopes and aged deleted threads while keeping live, recent, and pinned entries', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-model-settings-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'model-settings.json');
  const now = Date.parse('2026-12-08T00:00:00Z');
  const oldTs = now - 45 * 86_400 * 1000;
  const freshTs = now - 5 * 86_400 * 1000;
  fs.writeFileSync(filePath, JSON.stringify({
    scopes: {
      default: { model: 'gpt-6.2-sol', effort: 'high', updatedAt: oldTs },
      'collection:live': { model: 'agy/gemini-4-neon', effort: 'xhigh', updatedAt: oldTs },
      'collection:dead': { model: 'agy/gemini-4-argon', effort: 'high', updatedAt: oldTs },
    },
    threads: {
      'stale-deleted': { model: 'gpt-6.2-sol', effort: '', updatedAt: oldTs },
      'stale-pinned': { model: 'gpt-6.2-sol', effort: '', updatedAt: oldTs, pinned: true, pinnedAt: oldTs },
      'stale-live': { model: 'gpt-6.2-sol', effort: '', updatedAt: oldTs },
      'recent-unlisted': { model: 'gpt-6.2-sol', effort: '', updatedAt: freshTs },
    },
  }));
  const store = new ModelSettingsStore(filePath);
  const res = store.prune({
    liveScopeKeys: new Set(['default', 'collection:live']),
    liveThreadIds: new Set(['stale-live']),
    maxStaleThreadAgeMs: 30 * 86_400 * 1000,
    now,
  });
  assert.deepEqual(res, { removedScopes: 1, removedThreads: 1 });
  const after = store.get();
  assert.deepEqual(Object.keys(after.scopes).sort(), ['collection:live', 'default']);
  assert.deepEqual(Object.keys(after.threads).sort(), ['recent-unlisted', 'stale-live', 'stale-pinned']);
});
