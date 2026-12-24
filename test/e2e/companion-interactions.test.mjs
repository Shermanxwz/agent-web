import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

test('companion choices keep their notes, turn identity and delivery lock during live updates', { timeout: 30000 }, async t => {
  const child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], {
    env: { ...process.env, CWEB_UI_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  });
  const [line] = await once(child.stdout, 'data');
  const origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(5000);
  const pending = {
    id: 'choose', thread_id: 'main', turn_id: 'turn-1', status: 'pending',
    kind: 'approval', title: '选择发布目标', url: 'javascript:alert(1)',
    prompt: '请选择 **发布目标**，确认后将继续执行。',
    buttons: [{ id: 'draft', label: '仅存草稿' }, { id: 'next', label: '继续', style: 'primary' }],
  };
  const requests = [];
  const delivery = Promise.withResolvers();
  const received = Promise.withResolvers();
  await page.route('**/api/gemini/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/interact')) {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) return route.fulfill({ status: 409, json: { error: 'Not accepted' } });
      received.resolve();
      await delivery.promise;
      return route.fulfill({ json: { ok: true, interaction: { ...pending, status: 'resolved' } } });
    }
    return route.fulfill({ json: {
      ok: true, enabled: true, configured: true, connected: true, doorbell: { configured: true, warmOnline: true },
      threads: [{ id: 'main', title: '主对话' }], messages: [], interactions: [pending],
    } });
  });
  const emit = interaction => page.evaluate(interaction => {
    window.dispatchEvent(new CustomEvent('cweb:gemini-event', { detail: { type: 'interaction', interaction } }));
  }, interaction);
  await page.goto(origin + '/#gemini');
  const tray = page.locator('#geminiInteractionsTray');
  const card = tray.locator('.companion-interaction-card');
  const note = card.getByRole('textbox');
  const submit = card.getByRole('button', { name: '继续' });
  await card.waitFor();
  await note.fill('  仅限草稿  ');
  await emit(pending);
  assert.equal(await note.inputValue(), '  仅限草稿  ');
  assert.equal(await note.evaluate(input => document.activeElement === input), true);
  assert.equal(await card.locator('a').count(), 0, 'unsafe takeover URLs must not be exposed');
  assert.equal(await tray.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await card.locator('input, button').evaluateAll(controls =>
    controls.every(n => n.getBoundingClientRect().height >= 44)), true);
  await page.setViewportSize({ width: 667, height: 320 });
  await page.waitForFunction(() => {
    const tray = document.querySelector('#geminiInteractionsTray');
    return tray.scrollHeight <= tray.clientHeight && tray.scrollWidth <= tray.clientWidth;
  });
  await submit.click();
  await page.waitForFunction(() => !document.querySelector('#geminiInteractionsTray [data-action-id=next]').disabled);
  assert.equal(await note.inputValue(), '  仅限草稿  ');
  await submit.click();
  await received.promise;
  await emit(pending);
  await emit({ ...pending, id: 'elsewhere', thread_id: 'other' });
  assert.equal(await card.count(), 1);
  assert.equal(await card.getAttribute('aria-busy'), 'true');
  assert.equal(await card.locator('button:disabled').count(), 2);
  await card.locator('button').first().evaluate(btn => btn.click());
  delivery.resolve();
  await tray.waitFor({ state: 'hidden' });
  assert.equal(requests.length, 2, 'one failed attempt, then only one retry');
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(requests[1].thread_id, pending.thread_id);
  assert.equal(requests[1].turn_id, pending.turn_id);
  assert.equal(requests[1].interaction_id, pending.id);
  assert.equal(requests[1].action_id, 'next');
  assert.equal(requests[1].note, '仅限草稿');
  await page.close();
});
