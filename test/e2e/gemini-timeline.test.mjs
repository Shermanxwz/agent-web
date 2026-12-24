import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright-core';

test('Gemini keeps queued questions paired through live replies, reconnects and topic switches', { timeout: 30000 }, async (t) => {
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

  const threads = [{ id: 'main', title: 'Gemini' }, { id: 'other', title: '讨论'.repeat(35), pendingInteractions: 1 }];
  const msg = (id, second, thread_id = 'main') => ({
    id, thread_id, turn_id: id.slice(1), role: id.startsWith('q') ? 'user' : 'assistant',
    content: id, created_at: new Date(second * 1000).toISOString(),
  });
  const questions = [msg('q1', 1), msg('q2', 2), msg('q3', 3)];
  const answers = [msg('a1', 4), msg('a2', 5), msg('a3', 6)];
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, timezoneId: 'UTC' });
    page.setDefaultTimeout(5000);
    let delayNext;
    const holdState = () => {
      const waiting = Promise.withResolvers();
      const resume = Promise.withResolvers();
      delayNext = async () => { waiting.resolve(); await resume.promise; };
      return { waiting: waiting.promise, resume: resume.resolve };
    };
    let history = [...questions, answers[0]];
    await page.route('**/api/gemini/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== '/api/gemini/state') return route.fulfill({ json: { ok: true, enabled: true, threads } });
      const tid = url.searchParams.get('thread_id');
      const messages = tid === 'main' ? history : [msg('q9', 9, tid)];
      const delay = delayNext;
      delayNext = null;
      if (delay) await delay();
      await route.fulfill({ json: { ok: true, threads, messages } });
    });
    const ids = () => page.locator('#geminiStream [data-message-id]').evaluateAll(rows => rows.map(row => row.dataset.messageId));
    const emit = detail => page.evaluate(detail => window.dispatchEvent(new CustomEvent('cweb:gemini-event', { detail })), detail);
    await page.goto(origin + '/#gemini');
    await page.locator('#geminiStream [data-message-id="a1"]').waitFor();
    assert.deepEqual(await ids(), ['q1', 'a1', 'q2', 'q3']);
    // A marker unique to the refresh makes consumption of the slow response observable.
    history = [msg('q0', 0), ...history];
    const delayed = holdState();
    await emit({ type: 'snapshot', snapshot: { threads } });
    await delayed.waiting;
    await emit({ type: 'status', run: { thread_id: 'main', turn_id: '2', state: 'working', status_text: 'second' } });
    await emit({ type: 'reply_chunk', message: { ...answers[1], streaming: true, content: 'draft' } });
    assert.deepEqual(await ids(), ['q1', 'a1', 'q2', 'a2', 'q3']);
    await emit({ type: 'reply', final: true, message: answers[2] });
    assert.equal(await page.locator('#geminiStream .dots-run-card').evaluate(card =>
      card.previousElementSibling.querySelector('[data-message-id]').dataset.messageId), 'a2');
    await emit({ type: 'reply', final: true, message: answers[1] });
    const complete = ['q1', 'a1', 'q2', 'a2', 'q3', 'a3'];
    assert.deepEqual(await ids(), complete);
    delayed.resume();
    await page.locator('#geminiStream [data-message-id="q0"]').waitFor();
    assert.deepEqual(await ids(), ['q0', ...complete]);
    assert.doesNotMatch(await page.locator('#geminiStream [data-message-id="a2"]').innerText(), /draft/);
    assert.equal(await page.locator('#geminiStream .dots-run-card').count(), 0);

    const switching = holdState();
    assert.equal(await page.locator('#geminiWorkspace header :is(select, #geminiNewThreadBtn, #geminiDeleteThreadBtn, #geminiSyncBtn, #geminiMenuBtn)').count(), 0);
    assert.equal(await page.locator('[aria-controls="geminiOverflowMenu"]').count(), 1);
    assert.equal(await page.textContent('#geminiScopeLabel'), threads[0].title);
    await page.click('#geminiScopePill.has-other-unread');
    await page.click('#geminiMenuThreadList [data-thread-id="other"] [aria-current]');
    await switching.waiting;
    await emit({ type: 'user_message', message: msg('q10', 10, 'other') });
    assert.deepEqual(await ids(), ['q10']);
    switching.resume();
    await page.locator('#geminiStream [data-message-id="q9"]').waitFor();
    assert.deepEqual(await ids(), ['q9', 'q10']);
    history = [...questions, ...answers];
    assert.equal(await page.textContent('#geminiScopeLabel'), threads[1].title);
    assert.ok(await page.locator('#geminiScopePill').evaluate(el => el.clientWidth > 0 && el.getBoundingClientRect().right <= innerWidth));
    await page.click('#geminiScopePill');
    await page.click('#geminiMenuThreadList [data-thread-id="main"] [aria-current]');
    await page.locator('#geminiStream [data-message-id="a3"]').waitFor();
    assert.deepEqual(await ids(), complete);

    // An existing answer was edited after the next question arrived.
    const at = (hour, minute) => hour * 3600 + minute * 60;
    const draft = { ...msg('a5', at(3, 38)), streaming: true, updated_at: new Date(at(3, 38) * 1000).toISOString() };
    const edited = { ...draft, streaming: false, updated_at: new Date(at(5, 27) * 1000).toISOString() };
    history = [msg('q5', at(2, 11)), draft, msg('q6', at(3, 45))];
    await emit({ type: 'snapshot', snapshot: { threads } });
    const clock = page.locator('#geminiStream [data-message-id="a5"] .dots-time');
    await clock.waitFor();
    assert.match(await clock.innerText(), /^03:38/);
    await emit({ type: 'reply', final: true, message: edited });
    assert.equal(await clock.innerText(), '03:38');
    history[1] = edited;
    await page.reload();
    await clock.waitFor();
    assert.deepEqual(await ids(), ['q5', 'a5', 'q6']);
    assert.deepEqual(await page.locator('#geminiStream .dots-time').allTextContents(), ['02:11', '03:38', '03:45']);
    const target = 'b'.repeat(24);
    const run = { thread_id: 'main', turn_id: '6', state: 'working', status_text: '正在登录主机' };
    await emit({ type: 'status', run: { ...run, approval_hint: true, approval_confirmed: true,
      approval_card: target + '-2', approval_target: target } });
    const warning = page.locator('#geminiStream .dots-run-stall-banner');
    await warning.waitFor();
    assert.match(await warning.innerText(), /已弹出工具授权请求|tool request is open/);
    assert.match(await page.locator('#geminiConnPill').textContent(), /待你确认|Review request/);
    assert.equal(await warning.locator('a').getAttribute('href'), '/companion-approval.html#gemini:' + target);
    const opened = await page.evaluate(() => {
      let url;
      const open = window.open;
      window.open = href => { url = href; };
      try { document.getElementById('geminiConnPill').click(); } finally { window.open = open; }
      return url;
    });
    assert.equal(opened, undefined, 'primary click stays in OWeb');
    const modal = page.locator('dialog.companion-review[open]');
    await modal.waitFor();
    assert.equal(await modal.locator('a.review-action').getAttribute('href'), '/companion-approval.html#gemini:' + target);
    await modal.locator('.review-close').click();
    assert.equal(await modal.count(), 0);
    assert.ok(await warning.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await emit({ type: 'status', run });
    assert.equal(await warning.count(), 0);
    assert.doesNotMatch(await page.locator('#geminiConnPill').textContent(), /待你确认|Review request/);
    await page.close();
  }
});

test('Gemini web end hint matches the last exact turn and yields to live progress, approvals and finals', { timeout: 40000 }, async t => {
  const { createGeminiCardProbe } = await import('../../src/companions/gemini-approval.mjs');
  const { createServer } = await import('node:net');
  const sock = createServer().listen(0, '127.0.0.1');
  await once(sock, 'listening');
  const port = sock.address().port;
  await new Promise(resolve => sock.close(resolve));
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH,
    args: ['--no-sandbox', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port] });
  t.after(() => browser.close());
  const site = await browser.newPage({ serviceWorkers: 'block' });
  const url = 'https://gemini.google.com/app/local_test';
  const a = 'turn_gemini_test_aabbccdd', b = 'turn_gemini_test_ccddffee';
  const content = '<model-response-content><message-content><div aria-busy="false"><code>'
    + a + '</code> <code>' + b + '</code></div></message-content></model-response-content>';
  const footer = '<remy-goal-status-footer><div class="status-done" data-test-id="status-footer">Done</div></remy-goal-status-footer>';
  await site.route('**/*', r => r.request().url() === url ? r.fulfill({ contentType: 'text/html',
    body: '<!DOCTYPE html><model-response>' + content + footer + '</model-response>' }) : r.abort());
  await site.goto(url);
  const probe = createGeminiCardProbe({ cloudBrowserRawCdpPort: port, cloudBrowserUrl: 'https://viewer.test', cloudBrowserAdminUrl: 'http://localhost' });
  const { approvalSite } = await import('../../src/companions/approval.mjs');
  const target = approvalSite('gemini', url).target;
  const idle = { target, generating: false };
  assert.deepEqual(await probe(''), idle);
  assert.deepEqual(await probe('', a), idle);
  const report = await probe('', b);
  assert.deepEqual(report, { ...idle, web_ended: true });
  await site.locator('.status-done').evaluate(el => { el.hidden = true; });
  assert.deepEqual(await probe('', b), idle);
  await site.locator('.status-done').evaluate(el => { el.hidden = false; });
  await site.locator('message-content div').evaluate(el => el.setAttribute('aria-busy','true'));
  assert.deepEqual(await probe('', b), { target, generating: true });
  await site.setContent('<model-response>' + content + footer + '</model-response><model-response>Done</model-response>');
  assert.deepEqual(await probe('', b), idle);
  const earlier = '<model-response>' + content + footer + '</model-response>';
  await site.setContent(earlier + '<model-response><div aria-busy="true"></div></model-response>');
  assert.deepEqual(await probe('', b), { target, generating: true });
  await site.setContent(earlier + '<model-response><schedule-annotation-v2></schedule-annotation-v2></model-response>');
  assert.deepEqual(await probe('', b), report);
  await site.setContent(earlier + '<model-response>' + content.replace(b, a) + footer + '</model-response>');
  assert.deepEqual(await probe('', b), idle);
  await site.setContent('<model-response>' + content + footer +
    '<remy-confirmation-card-v2><h3>CWeb ChatGPT</h3><button>Allow once</button><button>Deny</button></remy-confirmation-card-v2></model-response>');
  const pending = await probe('', b);
  assert.equal(pending.pending, true);
  assert.equal(pending.web_ended, undefined);
  await site.close();
  const child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], {
    env: { ...process.env, CWEB_UI_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } });
  const [chunk] = await once(child.stdout, 'data');
  const origin = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const at = new Date().toISOString();
  const run = { thread_id: 'main', turn_id: b, state: 'working', status_text: 'Working',
    progress: { started_at: at, last_progress_at: at, phase: 'progress', max_silence_ms: 17000 } };
  const question = { id: 'q', thread_id: 'main', turn_id: b, role: 'user', content: 'Read-only review', turn_status: 'working', created_at: at };
  const draft = { ...question, id: 'a', role: 'assistant', content: 'Early draft', streaming: true, final: false };
  const endedRun = { ...run, web_ended: true, approval_target: report.target };
  for (const width of [320, 390, 1366]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width < 500 });
    let activeRun = run;
    page.setDefaultTimeout(4000);
    await page.route('**/api/gemini/**', r => r.fulfill({ json: {
      ok: true, enabled: true, embedded: true, doorbell: { configured: true },
      threads: [{ id: 'main', activeRun }], activeRun, messages: [question, draft],
    } }));
    await page.goto(origin + '/#gemini');
    const card = page.locator('#geminiStream .dots-run-card');
    await card.waitFor();
    const emit = detail => page.evaluate(detail => window.dispatchEvent(new CustomEvent('cweb:gemini-event', { detail })), detail);
    const draftTime = page.locator('#geminiStream [data-message-id="a"] .dots-time');
    assert.match(await draftTime.innerText(), /实时输出|Streaming/);
    activeRun = endedRun;
    await emit({ type: 'status', run: endedRun });
    assert.match(await card.innerText(), /尚未收到本轮终稿|not received the final reply/);
    assert.doesNotMatch(await card.innerText(), /正在执行|In progress|最长静默|Longest gap/);
    assert.equal(await page.locator('#geminiWorkingDot').isVisible(), false);
    assert.match(await page.locator('#geminiConnPill').textContent(), /未收到终稿|No final reply/);
    assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.match(await draftTime.innerText(), /草稿已保留|Draft saved/);
    assert.equal(await card.locator('.companion-open-site').getAttribute('href'), '/companion-approval.html#gemini:' + report.target);
    assert.match(await card.locator('.companion-stop').innerText(), /停止接收回复|Stop waiting/);
    await page.reload();
    await card.waitFor();
    assert.match(await card.innerText(), /尚未收到本轮终稿|not received the final reply/);
    assert.match(await draftTime.innerText(), /草稿已保留|Draft saved/);
    activeRun = run;
    await emit({ type: 'status', run });
    assert.match(await draftTime.innerText(), /实时输出|Streaming/);
    assert.doesNotMatch(await card.innerText(), /尚未收到本轮终稿|not received the final reply/);
    await emit({ type: 'status', run: endedRun });
    await emit({ type: 'reply', final: true, message: { ...question, id: 'a', role: 'assistant', content: 'Actual answer', turn_status: 'replied' } });
    await card.waitFor({ state: 'detached' });
    const answer = page.locator('#geminiStream [data-message-id="a"]');
    assert.equal(await answer.count(), 1);
    assert.match(await answer.innerText(), /Actual answer/);
    assert.doesNotMatch(await answer.innerText(), /实时输出|Streaming|草稿已保留|Draft saved/);
    await page.close();
  }
});
