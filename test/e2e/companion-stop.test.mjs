import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright-core';

test('standalone companion stop targets one turn and clears the native approval reminder', { timeout: 45000 }, async (t) => {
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

  for (const provider of ['dots', 'gemini', 'muse']) {
    await t.test(provider, async () => {
      const view = provider === 'muse' ? 'jarvis' : provider;
      const target = '0123456789abcdef01234567';
      for (const width of [1440, 390]) {
        const page = await browser.newPage({
          viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390, serviceWorkers: 'block',
        });
        page.setDefaultTimeout(5000);
        const turnId = 'turn_' + provider + '_' + width;
        const now = Math.floor(Date.now() / 1000) - 30;
        const time = provider === 'muse' ? now : new Date(now * 1000).toISOString();
        const thread = { id: 'main', title: 'Main', is_main: true };
        const turn = { turn_id: turnId, thread_id: thread.id };
        const run = {
          ...turn, run_id: turnId, started_at: time, updated_at: time,
          progress: {
            phase: 'draft', started_at: new Date(now * 1000).toISOString(),
            first_progress_at: new Date((now + 5) * 1000).toISOString(),
            first_body_at: new Date((now + 20) * 1000).toISOString(),
            last_progress_at: new Date((now + 26) * 1000).toISOString(), max_silence_ms: 15000,
          },
          ...(provider === 'muse' ? { status: 'running' } : { state: 'working' }),
          approval_hint: true, approval_confirmed: true, approval_target: target,
        };
        const stops = [];
        const finish = Promise.withResolvers();
        let stopped = false;
        await page.route('**/*', async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.origin !== origin) return route.abort();
          const prefix = '/api/' + provider + '/';
          if (!url.pathname.startsWith(prefix)) return route.continue();
          const endpoint = url.pathname.slice(prefix.length);
          if (endpoint === 'stop') {
            stops.push({ method: req.method(), body: req.postDataJSON() });
            await finish.promise;
            stopped = true;
            return route.fulfill({ json: { ok: true } });
          }
          if (endpoint === 'state') {
            const message = {
              ...turn, role: 'user', id: 'u1', content: '测试停止', created_at: time,
              turn_status: stopped ? 'interrupted' : 'working',
            };
            return route.fulfill({ json: {
              ok: true, account_ok: true, active_thread_id: thread.id, threads: [thread], thread,
              messages: [
                { ...message, id: 'previous', turn_id: 'expired', turn_status: 'expired', content: '历史问题' },
                { ...message, id: 'draft', turn_id: 'expired', role: 'assistant', turn_status: 'expired',
                  content: '旧草稿原文', streaming: false, final: false },
                message,
              ], [provider === 'muse' ? 'active_run' : 'activeRun']: stopped ? null : run,
            } });
          }
          return route.fulfill({ json: { enabled: true, embedded: true, ok: true, threads: [thread] } });
        });
        try {
          await page.goto(origin + '/#' + view);
          const stop = page.locator('.companion-stop');
          const approval = page.locator('a[href^="/companion-approval.html#"]');
          await stop.waitFor();
          const timeline = page.locator(provider === 'muse' ? '#jarvisTimeline' : '#' + view + 'Stream');
          const text = await timeline.innerText();
          assert.match(text, /旧草稿原文/);
          assert.match(text, /已过期 · 保留草稿|Expired · Partial draft/);
          assert.match(text, /首段正文 20 秒|First text 20s/);
          assert.match(text, /最长静默 15 秒|Longest gap 15s/);
          assert.ok(await timeline.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
          await page.evaluate(({ view, time }) => {
            window.dispatchEvent(new CustomEvent('cweb:' + view + '-event', { detail: {
              type: 'reply_chunk', message: { thread_id: 'main', turn_id: 'expired', role: 'assistant',
                id: 'draft', streaming: true, final: false, content: '不该恢复的旧输出', updated_at: time, created_at: time },
            } }));
          }, { view, time });
          assert.doesNotMatch(await timeline.innerText(), /不该恢复的旧输出/);
          assert.equal(await approval.getAttribute('href'), '/companion-approval.html#' + provider + ':' + target);
          assert.equal(await approval.getAttribute('target'), '_blank');
          assert.deepEqual(stops, []);
          const request = page.waitForRequest(origin + '/api/' + provider + '/stop');
          await stop.click();
          await request;
          assert.equal(await stop.isDisabled(), true);
          finish.resolve();
          await stop.waitFor({ state: 'detached' });
          assert.equal(await approval.count(), 0);
          assert.deepEqual(stops, [{ method: 'POST', body: turn }]);
        } finally {
          finish.resolve();
          await page.close();
        }
      }
    });
  }
});
