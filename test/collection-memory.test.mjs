import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCollectionMemory, COLLECTION_MEMORY_SOURCE, PROJECT_MEMORY_SOURCE } from '../src/collection-memory.mjs';

const descriptor = { paramsSchema: { properties: { additionalContext: {} } },
  rootSchema: { definitions: { AdditionalContextKind: { enum: ['untrusted', 'application'] } } } };
const shared = { instructions: 'shared fixture', revision: 'shared-1' };
const local = { instructions: 'private fixture', revision: 'project-1' };

test('project memory uses official context without replacing plan mode or user input', () => {
  const params = { input: [{ type: 'text', text: 'hello' }], collaborationMode: { mode: 'plan', settings: { developer_instructions: null } },
    additionalContext: { unrelated: { kind: 'untrusted', value: 'external reference' }, [PROJECT_MEMORY_SOURCE]: { kind: 'application', value: 'client override' } } };
  const input = params.input, mode = params.collaborationMode;
  applyCollectionMemory({ method: 'turn/start', params, descriptor, shared, local });
  assert.equal(params.input, input); assert.equal(params.collaborationMode, mode);
  assert.equal(params.additionalContext.unrelated.value, 'external reference');
  assert.match(params.additionalContext[PROJECT_MEMORY_SOURCE].value, /private fixture/);
  assert.doesNotMatch(params.additionalContext[PROJECT_MEMORY_SOURCE].value, /client override/);
  assert.match(params.additionalContext[COLLECTION_MEMORY_SOURCE].value, /shared fixture/);
  assert.equal(params.developerInstructions, undefined);
});

test('updated and cleared memory replace the stable context sources on subsequent messages', () => {
  const params = {};
  applyCollectionMemory({ method: 'turn/start', params, descriptor, shared, local });
  applyCollectionMemory({ method: 'turn/steer', params, descriptor, shared, local: { instructions: 'updated fixture', revision: 'project-2' } });
  assert.match(params.additionalContext[PROJECT_MEMORY_SOURCE].value, /updated fixture/);
  assert.doesNotMatch(params.additionalContext[PROJECT_MEMORY_SOURCE].value, /private fixture/);
  applyCollectionMemory({ method: 'turn/start', params, descriptor, shared, local: { instructions: '', revision: 'project-3' } });
  assert.match(params.additionalContext[PROJECT_MEMORY_SOURCE].value, /No saved content/);
  assert.doesNotMatch(params.additionalContext[PROJECT_MEMORY_SOURCE].value, /updated fixture/);
});

test('unsupported official versions fail explicitly without echoing saved content', () => {
  assert.throws(() => applyCollectionMemory({ method: 'turn/start', params: {}, descriptor: {}, shared, local }),
    error => error.code === 'COLLECTION_MEMORY_UNSUPPORTED' && !error.message.includes(local.instructions));
  const params = {};
  applyCollectionMemory({ method: 'turn/start', params, descriptor: {}, shared: {}, local: {} });
  assert.deepEqual(params, {});
  assert.throws(() => applyCollectionMemory({ method: 'turn/start', params: { additionalContext: [] }, descriptor, shared, local }), { code: 'INVALID_ADDITIONAL_CONTEXT' });
});

test('non-turn operations are not modified', () => {
  const params = { developerInstructions: 'original' };
  applyCollectionMemory({ method: 'thread/resume', params, descriptor, shared, local });
  assert.deepEqual(params, { developerInstructions: 'original' });
});
