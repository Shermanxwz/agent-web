import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { companionOrder } from '../../public/companion-identity.js';
import { formatCompanionCooldown, isAwaitingCompanionReply } from '../../public/companion-run.js';

test('wake estimates use the actual email delivery deadline, and web-end hints yield to approvals', () => {
  const tr = (zh, en) => en;
  const now = Date.UTC(2026, 10, 1, 11);
  const wake = new Date(now + 82_750).toISOString();
  assert.match(formatCompanionCooldown(wake, tr, { now }), /Email wake-up in 01:23/);
  assert.match(formatCompanionCooldown(wake, tr, { now: now + 82_749, compact: true }), /00:01/);
  assert.equal(formatCompanionCooldown(wake, tr, { now: now + 82_750 }), 'Waking by email…');
  assert.equal(formatCompanionCooldown(null, tr, { now }), 'Waiting for email wake-up…');
  assert.equal(isAwaitingCompanionReply('gemini', { web_ended: true }), true);
  assert.equal(isAwaitingCompanionReply('gemini', { web_ended: true, approval_hint: true }), false);
});

test('task and independent views share live states, retain the active review and retire it on turn change', { timeout: 30000 }, async t => {
  const child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], {
    env: { ...process.env, CWEB_UI_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } });
  const [line] = await once(child.stdout, 'data');
  const origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  for (const width of [320, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: width < 700, hasTouch: width < 700 });
    await page.route(origin + '/run', route => route.fulfill({ contentType: 'text/html', body:
      '<meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">' +
      ['styles', 'dots', 'jarvis', 'companion-review'].map(name => '<link rel="stylesheet" href="/' + name + '.css">').join('') +
      '<main id=standalone></main><main id=task></main>' }));
    await page.route(origin + '/api/cloud-browser/**', route => route.fulfill({ json: { state: 'empty' } }));
    await page.goto(origin + '/run');
    for (const provider of companionOrder) {
      const results = await page.evaluate(async provider => {
        const { renderCompanionTimelineRun, patchCompanionRunCard } = await import('/companion-run.js');
        const host = document.querySelector('#standalone');
        const task = document.querySelector('#task');
        const tr = (zh, en) => en;
        const now = new Date().toISOString();
        const state = { thread_id: 'main', turn_id: 'first', state: 'queued', updated_at: now };
        function paint(next) {
          Object.assign(state, next);
          const messages = document.createDocumentFragment();
          const anchor = document.createElement('div');
          messages.append(anchor, document.createElement('aside'));
          renderCompanionTimelineRun(host, messages, provider, state.thread_id, { ...state }, { embedded: true, tr, anchor });
          patchCompanionRunCard(task, provider, { ...state, thread_id: 'worker' }, { tr, onStop() {} });
        }
        const review = parent => parent.querySelector('companion-review-card');
        paint({ steps: [] });
        const queued = !review(host) && !review(task);
        paint({ state: 'working', steps: [{ text: 'x'.repeat(200), at: now }] });
        const previous = [review(host), review(task)];
        const stepFits = [host, task].every(el => el.scrollWidth <= el.clientWidth + 1);
        paint({ approval_hint: true, approval_confirmed: true, approval_target: 'a'.repeat(24) });
        const mounted = previous.every(view => view?.isConnected);
        const distinct = previous[0]?.params.threadId === 'main' && previous[1]?.params.threadId === 'worker';
        const card = host.querySelector('.companion-run-card');
        const anchored = card.nextElementSibling?.tagName === 'ASIDE';
        const parity = card.innerText === task.innerText;
        paint({ turn_id: 'next', approval_hint: false, approval_confirmed: false, approval_target: null });
        const retired = previous.every(view => !view.isConnected) && [host, task].every(el => review(el)?.params.turnId === 'next');
        return { queued, stepFits, mounted, distinct, anchored, parity, retired };
      }, provider);
      for (const [key, passed] of Object.entries(results)) assert.equal(passed, true, [provider, width, key].join(' '));
    }
    await page.close();
  }
});
