import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { positionTurnItem } from '../public/turn-items.js';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function harness() {
  const nodes = [], state = { currentThread: { id: 'thread' }, liveTurnItems: new Map() };
  const block = { querySelectorAll: selector => nodes.filter(n => !n.removed && (selector.includes(':not(') ? !n.dataset.optimisticUser : n.dataset.optimisticUser)) };
  const timeline = { classList: { contains: () => false }, querySelector: () => block };
  const context = vm.createContext({ state, positionTurnItem, liveTurnKey: (a,b) => `${a}:${b}`, CSS: { escape: s => s }, $: () => timeline, attachmentPromptText: (text, files) => text + (files.length ? '\n\nSaved attachments:\n' + files.map(f => '- ' + f.remotePath).join('\n') : ''),
    renderUser: item => { const classes = new Set(), node = { dataset: { itemId: item.id }, classList: { add(value) { classes.add(value); }, contains(value) { return classes.has(value); } },
      get nextElementSibling() { return nodes[nodes.indexOf(this)+1] || null; }, get previousElementSibling() { return nodes[nodes.indexOf(this)-1] || null; },
      remove() { this.removed = true; }, replaceWith(other) { const old = nodes.indexOf(other); if(old>=0)nodes.splice(old,1); nodes.splice(nodes.indexOf(this),1,other); this.removed = true; } }; nodes.push(node); return node; },
    appendToTimelineBlock() {}, scrollBottom() {}, userContent: item => ({ text: item.content?.filter(v => v.type === 'text').map(v => v.text).join('\n') || '' }), itemKey: item => String(item.id) });
  vm.runInContext(app.split('\n').find(s => s.startsWith('function optimisticUser(')), context);
  vm.runInContext(app.split('\n').find(s => s.startsWith('function timelineNodeItemId(')), context);
  const placementStart = app.indexOf('function optimisticUserPlacement('), placementEnd = app.indexOf('\n}\n', placementStart)+2;
  vm.runInContext(app.slice(placementStart, placementEnd), context);
  const start = app.indexOf('function removeDuplicateOptimisticUser('), end = app.indexOf('\n}\n', start) + 2;
  vm.runInContext(app.slice(start, end), context);
  return { context, nodes, state,
    optimistic(text, files = [], clientId = '', mode = 'prompt') { state.pendingSubmission = { clientUserMessageId: clientId }; return context.optimisticUser(text, files, mode); },
    acknowledge(text, id = 'official', clientId = '', threadId = 'thread') {
      if (!nodes.some(n => n.dataset.itemId === id)) nodes.push({ dataset: { itemId: id } });
      context.removeDuplicateOptimisticUser({ params: { item: { type: 'userMessage', id, clientUserMessageId: clientId, content: [{ type: 'text', text }] } } }, threadId, 'turn');
    } };
}

for (const files of [[], [{ remotePath: '/uploads/image.png', dataUrl: 'data:image/png;base64,AA==' }], [{ remotePath: '/uploads/one.txt' }, { remotePath: '/uploads/two.pdf' }]]) {
  test(`official confirmation leaves one bubble (${files.length ? files.map(f => f.remotePath).join(', ') : 'text'})`, () => {
    const h = harness(), local = h.optimistic('message', files, 'client-one');
    h.acknowledge(local.dataset.optimisticText);
    assert.equal(local.removed, true); assert.equal(h.nodes.filter(n => !n.removed).length, 1);
  });
}

test('long and attachment-only messages match the full submitted payload', () => {
  for (const text of ['', 'a'.repeat(30_000)]) {
    const h = harness(), local = h.optimistic(text, [{ remotePath: '/uploads/image.png' }]);
    h.acknowledge(local.dataset.optimisticText); assert.equal(local.removed, true);
  }
});

test('started/completed replay never consumes the next intentional identical message', () => {
  const h = harness(), first = h.optimistic('same', [], 'first'), second = h.optimistic('same', [], 'second');
  h.acknowledge('same', 'official-one');
  assert.equal(first.removed, true); assert.equal(second.removed, undefined);
  h.acknowledge('same', 'official-one'); assert.equal(second.removed, undefined);
  h.acknowledge('same', 'official-two'); assert.equal(second.removed, true);
  assert.equal(h.nodes.filter(n => !n.removed).length, 2, 'two intentional sends keep two official messages');
});

test('native client IDs take priority over text, and foreign thread events cannot reconcile', () => {
  const h = harness(), first = h.optimistic('same', [], 'first'), second = h.optimistic('same', [], 'second');
  h.acknowledge('same', 'official-foreign', 'first', 'other'); assert.equal(first.removed, undefined);
  h.acknowledge('same', 'official-two', 'second'); assert.equal(second.removed, true); assert.equal(first.removed, undefined);
  h.acknowledge('same', 'official-unknown', 'third'); assert.equal(first.removed, undefined);
});

test('a late official echo replaces its optimistic slot instead of moving the prompt after the answer', () => {
  const h = harness(); h.optimistic('thanks', [], 'input');
  h.nodes.push({ dataset: { itemId: 'answer' } });
  h.acknowledge('thanks', 'official-input', 'input');
  assert.deepEqual(h.nodes.filter(node => !node.removed).map(node => node.dataset.itemId), ['official-input', 'answer']);
});

test('a steering echo stays between the preceding and following assistant messages, including retained items', () => {
  const h = harness(); h.nodes.push({ dataset: { itemId: 'earlier-answer' } }); h.optimistic('direction', [], 'input', 'steer');
  h.nodes.push({ dataset: { itemId: 'next-answer' } });
  h.state.liveTurnItems.set('thread:turn', new Map(['earlier-answer','next-answer','official-input'].map(id => [id,{id}])));
  h.acknowledge('direction', 'official-input', 'input');
  const expected = ['earlier-answer','official-input','next-answer'];
  assert.deepEqual(h.nodes.filter(node=>!node.removed).map(node=>node.dataset.itemId),expected);
  assert.deepEqual([...h.state.liveTurnItems.get('thread:turn').keys()],expected);
});
