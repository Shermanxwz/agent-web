import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchUsageRefresh } from '../public/usage-refresh.js';

const flush = async () => { for (let n = 0; n < 4; n++) await new Promise(resolve => setImmediate(resolve)); };

test('entry and foreground refresh current account usage with throttling, single-flight and visibility guards', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 100000 });
  t.after(() => t.mock.timers.reset());
  const win = new EventTarget(), doc = new EventTarget(); doc.visibilityState = 'visible';
  let enabled = false, reads = 0, finish;
  const loop = watchUsageRefresh(() => { reads++; return new Promise(resolve => { finish = resolve; }); },
    { win, doc, enabled: () => enabled });
  t.after(() => loop.dispose());
  await loop.refresh(); assert.equal(reads, 0);
  enabled = true;
  const first = loop.refresh(); await flush(); assert.equal(loop.refresh(), first);
  win.dispatchEvent(new Event('focus')); win.dispatchEvent(new Event('pageshow')); assert.equal(reads, 1);
  finish(); await first;
  win.dispatchEvent(new Event('focus')); await flush(); assert.equal(reads, 1);
  t.mock.timers.tick(30000); await flush(); assert.equal(reads, 2); finish(); await flush();
  doc.visibilityState = 'hidden'; t.mock.timers.tick(30000); await flush(); assert.equal(reads, 2);
  doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange')); await flush(); assert.equal(reads, 3);
  finish(); await flush(); loop.dispose(); t.mock.timers.tick(60000); await flush(); assert.equal(reads, 3);
});
