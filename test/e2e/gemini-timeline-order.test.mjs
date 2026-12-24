import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { chromium } from 'playwright-core';

test('Gemini timeline places a finalized reply below the intervening user message', { timeout: 30000 }, async (t) => {
  const child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], {
    env: { ...process.env, CWEB_UI_FIXTURE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  });
  const [chunk] = await once(child.stdout, 'data');
  const origin = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());

  const page = await browser.newPage({ timezoneId: 'UTC' });
  await page.route('**/api/gemini/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/config')) return route.fulfill({ json: { enabled: true, label: 'Gemini' } });
    const main = { id: 'main', title: 'Main' };
    const messages = [
      { id: 'reply-a', turn_id: 'turn-a', thread_id: 'main', role: 'assistant', content: 'Final reply', created_at: '2026-01-01T03:00:00Z', updated_at: '2026-01-01T05:27:00Z', streaming: false },
      { id: 'user-b', turn_id: 'turn-b', thread_id: 'main', role: 'user', content: 'Intervening message', created_at: '2026-01-01T03:45:00Z' },
    ];
    return route.fulfill({ json: { ok: true, thread: main, threads: [main], messages, interactions: [] } });
  });
  await page.goto(origin);
  await page.locator('#openGemini').click();
  const rows = page.locator('#geminiTimeline article[data-message-id]');
  await rows.filter({ hasText: 'Final reply' }).waitFor();
  assert.deepEqual(await rows.evaluateAll((elements) => elements.map((element) => element.dataset.messageId)), ['user-b', 'reply-a']);
  assert.match(await rows.nth(0).innerText(), /03:45/);
  assert.match(await rows.nth(1).innerText(), /05:27/);
});

test('Gemini mobile timeline places live progress card and finalized reply below mid-turn steering addendum', { timeout: 30000 }, async (t) => {
  const child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], {
    env: { ...process.env, CWEB_UI_FIXTURE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  });
  const [chunk] = await once(child.stdout, 'data');
  const origin = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, timezoneId: 'Asia/Shanghai' });
  const activeRun = {
    thread_id: 'main',
    turn_id: 'turn-main-1',
    state: 'working',
    status_text: '已收到 P0 紧急补充单，正在一并合入分支',
    steered_turn_ids: ['turn-steer-2'],
    steps: [
      { text: '收到排队 / 中途转向指令，将在下一进度点同步', at: '2026-12-14T18:21:20.602Z' },
      { text: '已向智能体同步中途转向指令', at: '2026-12-14T18:27:37.237Z' },
    ],
    started_at: '2026-12-14T18:09:51.259Z',
    updated_at: '2026-12-14T18:27:57.250Z',
  };
  const messages = [
    {
      id: 'msg-task-1',
      thread_id: 'main',
      turn_id: 'turn-main-1',
      role: 'user',
      origin: 'mcp_worker',
      sender: 'Antigravity Coordinator',
      content: 'Main task v1.6.2',
      turn_status: 'working',
      delivery: { status: 'delivered', provider: 'smtp', providerLabel: 'iCloud SMTP' },
      created_at: '2026-12-14T18:09:51.259Z',
    },
    {
      id: 'msg-steer-2',
      thread_id: 'main',
      turn_id: 'turn-steer-2',
      role: 'user',
      origin: 'mcp_worker',
      sender: 'Antigravity Coordinator',
      content: 'P0 紧急补充单',
      turn_status: 'pending',
      queued_while_running: true,
      steered_into_turn_id: 'turn-main-1',
      steering_synced_at: '2026-12-14T18:27:37.237Z',
      delivery: { status: 'delivered', provider: 'hot_standby', providerLabel: 'MCP 热态直连' },
      created_at: '2026-12-14T18:21:20.602Z',
    },
  ];
  await page.route('**/api/gemini/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/config')) return route.fulfill({ json: { enabled: true, label: 'Gemini' } });
    const main = { id: 'main', title: 'Gemini', activeRun };
    return route.fulfill({ json: { ok: true, thread: main, threads: [main], activeRun, messages, interactions: [] } });
  });
  await page.goto(origin + '/#gemini');
  const card = page.locator('#geminiStream .dots-run-card');
  await card.waitFor();

  // Verify the live progress card is placed AFTER the 02:21 mid-turn steering message, NOT above it
  const prevMsgId = await card.evaluate((el) => el.previousElementSibling?.querySelector('[data-message-id]')?.dataset.messageId || '');
  assert.equal(prevMsgId, 'msg-steer-2');
  assert.match(await page.locator('#geminiStream [data-message-id="msg-steer-2"] .dots-delivery-tag').innerText(), /中途转向 · 已同步|Steering · Synced/);

  // Emit final reply for turn-main-1 after absorbing turn-steer-2 -> must appear BELOW msg-steer-2
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cweb:gemini-event', {
    detail: {
      type: 'reply',
      final: true,
      threadId: 'main',
      run: null,
      message: {
        id: 'msg-reply-1',
        thread_id: 'main',
        turn_id: 'turn-main-1',
        role: 'assistant',
        content: '已完成主任务与 4 项 P0 修复并全绿！',
        steered_turn_ids: ['turn-steer-2'],
        streaming: false,
        created_at: '2026-12-14T18:35:00.000Z',
        updated_at: '2026-12-14T18:35:00.000Z',
      },
    },
  })));
  await page.locator('#geminiStream [data-message-id="msg-reply-1"]').waitFor();
  const order = await page.locator('#geminiStream article[data-message-id]').evaluateAll((els) => els.map((e) => e.dataset.messageId));
  assert.deepEqual(order, ['msg-task-1', 'msg-steer-2', 'msg-reply-1']);
});
