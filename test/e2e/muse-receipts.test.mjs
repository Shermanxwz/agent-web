import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('Muse shows real receipts after a quiet period, then replaces a live draft with the final reply', { timeout: 30000 }, async (t) => {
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

  for (const width of [390, 1440]) {
    const turnId = 'turn_muse_ui';
    const receivedAt = Math.floor(Date.now() / 1000) - 8 * 60;
    const initialRun = {
      run_id: turnId,
      turn_id: turnId,
      thread_id: 'main',
      status: 'running',
      step_detail: '检索云端数据',
      started_at: receivedAt,
      updated_at: receivedAt,
      steps: [{ text: '已读取索引', at: receivedAt }],
    };
    let freshActiveRun = initialRun;
    let freshMessages = [
      { id: 'u_fresh', turn_id: turnId, thread_id: 'main', role: 'user', content: '跨设备同步验证',
        turn_status: 'working', picked_up_at: receivedAt, created_at: receivedAt },
    ];
    const rPage = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
    await rPage.route('**/api/muse/config', (r) => r.fulfill({ json: { enabled: true, label: 'J.A.R.V.I.S', embedded: true } }));
    await rPage.route('**/api/muse/state**', (r) => r.fulfill({
      json: {
        ok: true,
        account_ok: true,
        active_thread_id: 'main',
        threads: [{ id: 'main', title: 'J.A.R.V.I.S 主会话', is_main: true }],
        messages: freshMessages,
        active_run: freshActiveRun,
      },
    }));
    rPage.setDefaultTimeout(5000);
    await rPage.goto(origin + '/#jarvis');
    await rPage.waitForSelector('#jarvisWorkspace:not(.hidden)');
    await rPage.locator('.jarvis-run-card').waitFor();
    assert.match(await rPage.locator('.jarvis-run-card').innerText(), /最近回传|Last update/);
    assert.match(await rPage.locator('.jarvis-run-card').innerText(), /检索云端数据/);
    assert.doesNotMatch(await rPage.locator('#jarvisTimeline').innerText(), /超时|timed out/i);
    assert.equal(await rPage.locator('#jarvisInput').isEnabled(), true);
    assert.equal(await rPage.locator('#jarvisStopBtn').count(), 0);

    const emitMuse = (detail) => rPage.evaluate((value) => {
      window.dispatchEvent(new CustomEvent('cweb:jarvis-event', { detail: value }));
    }, detail);
    const draft = {
      id: 'a_fresh', turn_id: turnId, thread_id: 'main', role: 'assistant',
      content: '阶段结果已经收到', final: false, created_at: receivedAt + 300,
    };
    const draftRun = { ...initialRun, updated_at: receivedAt + 300, step_detail: '已收到回复草稿' };
    await emitMuse({ type: 'reply_chunk', run_id: turnId, thread_id: 'main', message: draft, run: draftRun });
    await rPage.getByText('阶段结果已经收到', { exact: true }).waitFor();
    assert.match(await rPage.locator('#jarvisTimeline').innerText(), /回复草稿|Draft reply/);

    const final = { ...draft, content: '最终答复已经收到', final: true, updated_at: receivedAt + 400 };
    freshActiveRun = null;
    freshMessages = [freshMessages[0], final];
    await emitMuse({ type: 'done', run_id: turnId, thread_id: 'main', message: final });
    await rPage.getByText('最终答复已经收到', { exact: true }).waitFor();
    assert.equal(await rPage.locator('.jarvis-run-card').count(), 0);
    assert.equal(await rPage.getByText('阶段结果已经收到', { exact: true }).count(), 0);

    await rPage.close();
  }
});
