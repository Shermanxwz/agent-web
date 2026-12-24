import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright-core';

test('Gemini sidebar reconciles withdrawals on boot, reconnect and foreground without losing newer work', { timeout: 30_000 }, async t => {
  const child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], {
    env: { ...process.env, CWEB_UI_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  });
  const [chunk] = await once(child.stdout, 'data');
  const origin = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const doorbell = { configured: true, warmOnline: false };
  const topic = activeRun => ({ id: 'main', title: 'Gemini', activeRun });
  const old = { thread_id: 'main', turn_id: 'old', state: 'dispatched',
    cooldown_wake_at: new Date(Date.now() - 3600_000).toISOString(), status_text: '邮件唤醒冷却中，结束后自动投递…' };
  const next = { thread_id: 'main', turn_id: 'next', state: 'working', status_text: 'New work' };
  const stale = { doorbell, threads: [topic(null)], runs: { main: old } };
  for (const width of [393, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, isMobile: width < 500, hasTouch: width < 500 });
    page.setDefaultTimeout(3500);
    let statusRun = null, delay, stateDelay;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/gemini/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/config')) return route.fulfill({ json: { enabled: true, snapshot: stale } });
      if (path.endsWith('/status')) {
        const data = { doorbell, threads: [topic(statusRun)], profile: { name: 'Synced' } };
        if (delay) { delay.started.resolve(); await delay.resume.promise; }
        return route.fulfill({ json: data });
      }
      if (path.endsWith('/state') && stateDelay) {
        stateDelay.started.resolve();
        await stateDelay.resume.promise;
        return route.fulfill({ json: { profile: { name: 'Loaded' }, activeRun: old, messages: [],
          threads: [topic(old), { id: 'removed', activeRun: { ...old, thread_id: 'removed' } }] } });
      }
      return route.fulfill({ json: { ok: true, threads: [topic(null)], activeRun: null, messages: [] } });
    });
    const emit = ev => page.evaluate(detail => window.dispatchEvent(new CustomEvent('cweb:gemini-event', { detail })), ev);
    const foreground = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const label = () => page.textContent('#geminiNavSub');
    const checkIdle = async () => {
      assert.equal(await label(), 'Google');
      assert.ok(await page.locator('#geminiNavDot').evaluate(n => n.classList.contains('is-online') && !n.classList.contains('is-working')));
    };
    await page.goto(origin);
    await page.waitForFunction(() => document.querySelector('#geminiNavLabel').textContent === 'Synced');
    await checkIdle();
    await page.evaluate(snapshot => window.dispatchEvent(new CustomEvent('cweb:gemini-connected', { detail: { snapshot } })), stale);
    await checkIdle();

    // A real delayed wake stays visible, even when a different queued message is withdrawn.
    const waiting = { ...old, turn_id: 'waiting', cooldown_wake_at: new Date(Date.now() + 60_000).toISOString() };
    const withdraw = turnId => emit({ type: 'message_withdrawn', threadId: 'main', messageId: turnId, turnId, run: null });
    await emit({ type: 'status', run: waiting });
    assert.ok(await page.locator('#geminiNavDot.is-working').count());
    assert.match(await label(), /^(等待唤醒|Waking…)$/);
    await withdraw('old');
    assert.ok(await page.locator('#geminiNavDot.is-working').count());
    await withdraw('waiting');
    await checkIdle();

    // A slow status response must neither resurrect a withdrawn turn nor erase its successor.
    for (const run of [waiting, null]) {
      statusRun = run;
      delay = { started: Promise.withResolvers(), resume: Promise.withResolvers() };
      const response = page.waitForResponse(r => r.url().endsWith('/api/gemini/status'));
      await foreground();
      await delay.started.promise;
      if (run) await withdraw('waiting');
      else await emit({ type: 'status', run: next });
      delay.resume.resolve();
      await (await response).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      if (run) await checkIdle();
      else assert.equal(await label(), 'New work');
    }
    delay = null;
    await foreground();
    await page.waitForFunction(() => document.querySelector('#geminiNavSub').textContent === 'Google');
    // A topic list update can arrive while an older conversation is still loading.
    stateDelay = { started: Promise.withResolvers(), resume: Promise.withResolvers() };
    if (width < 500) await page.locator('#menuToggle').click();
    await page.locator('#openGemini').click();
    await page.locator('#geminiWorkspace:not(.hidden)').waitFor();
    await stateDelay.started.promise;
    await emit({ type: 'threads', threads: [topic(null)] });
    stateDelay.resume.resolve();
    await page.waitForFunction(() => document.querySelector('#geminiNavLabel').textContent === 'Loaded');
    await checkIdle();
    assert.equal(await page.locator('#geminiStream .dots-run-card').count(), 0);
    await page.evaluate(() => {
      localStorage.removeItem('cweb_last_workspace');
      history.replaceState(null, '', '/');
    });
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#geminiNavLabel').textContent === 'Synced');
    assert.ok(await page.locator('#geminiWorkspace.hidden').count());
    await checkIdle();
    assert.deepEqual(errors, []);
    await page.close();
  }
});
