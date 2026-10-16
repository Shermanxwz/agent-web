import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { reasoningText, mergeReasoningItem, appendReasoningDelta } from '../public/reasoning-content.js';
import { mergeTurnItems } from '../public/turn-items.js';

test('reasoning accepts official strings and text blocks without exposing opaque data', () => {
  assert.equal(reasoningText({ summary: ['First', { type: 'summary_text', text: 'Second' }], content: [{ type: 'reasoning_text', text: 'Third' }] }), 'First\n\nSecond\n\nThird');
  assert.equal(reasoningText({ summary: ['', ' \n'], content: [], encrypted_content: 'opaque' }), '');
  assert.equal(reasoningText({ summary: [{ encrypted_content: 'opaque' }, null] }), '');
});

test('indexed reasoning deltas append within their own summary and content parts', () => {
  let item = { type: 'reasoning', summary: [], content: [] };
  item = appendReasoningDelta(item, 'First', { summaryIndex: 0 });
  item = appendReasoningDelta(item, ' part', { summaryIndex: 0 });
  item = appendReasoningDelta(item, 'Second', { summaryIndex: 1 });
  item = appendReasoningDelta(item, 'Supported text', { contentIndex: 0 });
  assert.equal(reasoningText(item), 'First part\n\nSecond\n\nSupported text');
});

test('empty completion does not erase received summaries; populated final text replaces deltas', () => {
  const prior = { id: 'r', type: 'reasoning', summary: ['Streamed'], content: [] };
  assert.equal(reasoningText(mergeReasoningItem(prior, { summary: [], content: [] })), 'Streamed');
  assert.equal(reasoningText(mergeReasoningItem(prior, { summary: ['Final'] })), 'Final');
});

test('the real live-retention path keeps reasoning across empty completion and terminal turn merging', () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const state = { liveItemRecords: new Map(), liveTurnItems: new Map() };
  const context = vm.createContext({ state, mergeTurnItems, mergeReasoningItem, appendReasoningDelta,
    SEALED_TERMINAL_TURN_STATUSES: new Set(['completed']), statusKey: value => value });
  for (const name of ['sealedHistorySummaryTurn', 'liveTurnKey', 'rememberLiveTurnItem', 'captureLiveItemDelta', 'forgetLiveTurnItems', 'mergeLiveItemsIntoTurn']) {
    const line = source.split('\n').find(value => value.startsWith(`function ${name}(`));
    assert.ok(line, name); vm.runInContext(line, context);
  }
  vm.runInContext(`
    rememberLiveTurnItem('thread', 'turn', { id:'r', type:'reasoning', summary:[], content:[] });
    captureLiveItemDelta({method:'item/reasoning/summaryTextDelta',params:{itemId:'r',summaryIndex:0,delta:'Retained summary'}});
    rememberLiveTurnItem('thread', 'turn', { id:'r', type:'reasoning', summary:[], content:[] });
    globalThis.merged = mergeLiveItemsIntoTurn('thread', {id:'turn',status:'completed',items:[]});
  `, context);
  assert.equal(reasoningText(context.merged.items[0]), 'Retained summary');
});
