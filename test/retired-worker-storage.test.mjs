import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = app.indexOf('function retireWorkerIntegrationStorage(');
const end = app.indexOf('\nretireWorkerIntegrationStorage();', start);
assert.ok(start >= 0 && end > start);

function migrate(entries) {
  const values = new Map(entries);
  const storage = {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
  const context = vm.createContext({ localStorage: storage });
  vm.runInContext(app.slice(start, end), context);
  context.retireWorkerIntegrationStorage();
  return { values, context };
}

test('retired modes and task references are removed across collection scopes without touching other settings', () => {
  const retired = ['cweb_worker_mode_by_thread_v1', 'cweb_official_worker_model_by_thread_v1', 'cweb_official_worker_reasoning_by_thread_v1', 'cweb_worker_mcp_mode_by_thread_v1', 'cweb_worker_task_ids_v1'];
  const scopes = ['', 'cweb:managed:collection-a:_:','cweb:managed:collection-b:project:'];
  const retained = [['cweb_lang', 'zh'], ['cweb_plan_mode_by_thread_v1', '{"main":true}'], ['cweb:managed:collection-a:_:cweb_managed_model_settings_v1', '{"model":"main"}'], ['other:cweb_worker_mode_by_thread_v1', 'unrelated']];
  const { values, context } = migrate([...retained, ...scopes.flatMap(scope => retired.map(key => [scope + key, '{"main":true}']))]);
  assert.deepEqual([...values], retained);
  context.retireWorkerIntegrationStorage();
  assert.deepEqual([...values], retained);
});

test('only native dismissals migrate and merge independently for each collection', () => {
  const oldKey = 'cweb_worker_dismissed_tasks_v1', newKey = 'cweb_native_agent_dismissals_v1';
  const nativeA = JSON.stringify(['main-a', 'native', 'spawn-a']);
  const nativeB = JSON.stringify(['main-b', 'native', 'spawn-b']);
  const prior = JSON.stringify(['main-a', 'native', 'older']);
  const thirdParty = JSON.stringify(['main-a', 'third-party', 'removed-task']);
  const scopeA = 'cweb:managed:a:_:', scopeB = 'cweb:managed:b:project:';
  const { values } = migrate([
    [scopeA + oldKey, JSON.stringify([nativeA, thirdParty, 'invalid', nativeA])],
    [scopeA + newKey, JSON.stringify([prior])],
    [scopeB + oldKey, JSON.stringify([nativeB])],
    [oldKey, '{invalid'],
  ]);
  assert.deepEqual(JSON.parse(values.get(scopeA + newKey)), [prior, nativeA]);
  assert.deepEqual(JSON.parse(values.get(scopeB + newKey)), [nativeB]);
  assert.equal(values.has(oldKey), false);
  assert.equal(values.has(scopeA + oldKey), false);
  assert.equal(values.has(scopeB + oldKey), false);
});

test('unavailable browser storage does not block startup or discard native dismissal data', () => {
  const { context } = migrate([]);
  assert.doesNotThrow(() => context.retireWorkerIntegrationStorage({ get length() { throw new Error('storage disabled'); } }));
  let removed = false;
  assert.doesNotThrow(() => context.retireWorkerIntegrationStorage({
    length: 1, key: () => 'cweb_worker_dismissed_tasks_v1',
    getItem: () => JSON.stringify([JSON.stringify(['main', 'native', 'spawn'])]),
    setItem() { throw new Error('storage quota'); },
    removeItem() { removed = true; },
  }));
  assert.equal(removed, false, 'a failed native migration retains its source for retry');
});
