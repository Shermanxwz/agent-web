import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { chromium } from 'playwright-core';

test('OpenAI Dots sidebar card below Muse, onboarding, live progress/interactions/replies, and mobile layout work cleanly', { timeout: 60000 }, async (t) => {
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

  let subscriptions = { activeCount: 0, events: [], items: [] };
  let threadSeq = 0;
  let threads = [{ id: 'main', title: '主对话' }];
  const messagesByThread = { main: [] };
  let activeRun = null;
  let interactions = [];
  const interactedCalls = [];
  const deletedThreadIds = [];
  const renamedThreads = [];

  function serializeThreads() {
    return threads.map((t) => ({
      ...t,
      messageCount: (messagesByThread[t.id] || []).length,
      pendingInteractions: interactions.filter((i) => i.status === 'pending' && i.thread_id === t.id).length,
    }));
  }

  async function installMocks(page) {
    await page.route('**/api/muse/**', (route) => {
      const url = route.request().url();
      if (url.includes('/config')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: true, label: 'J.A.R.V.I.S' }) });
      if (url.includes('/status')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, connected: true, running: false }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, messages: [], threads: [{ id: 'main', title: '主会话' }] }) });
    });
    await page.route('**/api/cloud-browser/**', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ enabled: true, url: 'https://browser.example.com', running: true }),
    }));
    await page.route('**/api/dots/**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/dots/config') {
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ enabled: true, label: 'Dots', cloudBrowserUrl: 'https://browser.example.com' }),
        });
      }
      if (url.pathname === '/api/dots/status') {
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            profile: { name: 'Dots', subtitle: 'OpenAI 云端智能体', handle: '' },
            publicMcpUrl: 'https://api.example.com/dots/mcp',
            subscriptions,
            threads: serializeThreads(),
            pendingInteractions: interactions.filter((i) => i.status === 'pending'),
          }),
        });
      }
      if (url.pathname === '/api/dots/state') {
        const tid = url.searchParams.get('thread_id') || 'main';
        const thread = threads.find((t) => t.id === tid) || threads[0];
        if (thread) {
          thread.unreadCount = 0;
          thread.unreadProactiveCount = 0;
        }
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            profile: { name: 'Dots', subtitle: 'OpenAI 云端智能体', handle: '' },
            publicMcpUrl: 'https://api.example.com/dots/mcp',
            thread,
            threads: serializeThreads(),
            messages: messagesByThread[thread.id] || [],
            activeRun: activeRun?.thread_id === thread.id ? activeRun : null,
            interactions,
            subscriptions,
          }),
        });
      }
      if (url.pathname === '/api/dots/threads' && req.method() === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        threadSeq += 1;
        const thread = { id: `th_new_${threadSeq}`, title: body.title || '新话题' };
        threads.push(thread);
        messagesByThread[thread.id] = [];
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, thread, threads: serializeThreads() }),
        });
      }
      const threadMatch = /^\/api\/dots\/threads\/([^/]+)$/.exec(url.pathname);
      if (threadMatch && req.method() === 'PATCH') {
        const tid = decodeURIComponent(threadMatch[1]);
        const body = JSON.parse(req.postData() || '{}');
        const target = threads.find((t) => t.id === tid);
        if (target && body.title) {
          target.title = body.title;
          renamedThreads.push({ id: tid, title: body.title });
        }
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, thread: target, threads: serializeThreads() }),
        });
      }
      if (threadMatch && req.method() === 'DELETE') {
        const tid = decodeURIComponent(threadMatch[1]);
        deletedThreadIds.push(tid);
        threads = threads.filter((t) => t.id !== tid);
        delete messagesByThread[tid];
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, threads: serializeThreads() }),
        });
      }
      if (url.pathname === '/api/dots/send') {
        const body = JSON.parse(req.postData() || '{}');
        const tid = body.thread_id || 'main';
        const list = messagesByThread[tid] || (messagesByThread[tid] = []);
        const msg = {
          id: `u_${tid}_${list.length + 1}`,
          thread_id: tid,
          turn_id: `t_${tid}_${list.length + 1}`,
          role: 'user',
          content: body.text,
          delivery: { status: subscriptions.activeCount > 0 ? 'delivered' : 'no_subscription', deliveredCount: subscriptions.activeCount },
          created_at: new Date().toISOString(),
        };
        list.push(msg);
        activeRun = { thread_id: tid, turn_id: msg.turn_id, state: 'dispatched', status_text: '已送达 Dots，等待回应…', steps: [{ text: 'MCP Event 已签发' }] };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: msg, run: activeRun }) });
      }
      if (url.pathname === '/api/dots/interact') {
        const body = JSON.parse(req.postData() || '{}');
        interactedCalls.push(body);
        const item = interactions.find((i) => i.id === body.interaction_id);
        if (item) {
          item.status = 'resolved';
          item.resolution = { action_id: body.action_id, label: body.label, note: body.note || '' };
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, interaction: item }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
  }

  // 1. Desktop test (1440x900)
  const dCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const dPage = await dCtx.newPage();
  const dErrors = [];
  dPage.on('pageerror', (e) => dErrors.push(String(e)));
  await installMocks(dPage);
  await dPage.goto(origin, { waitUntil: 'networkidle' });

  await dPage.waitForSelector('#openJarvis:not([hidden])');
  await dPage.locator('#openDots[data-bound="false"]').waitFor();

  // Configured Dots exposes setup before the first subscription.
  await dPage.locator('#openDots').click();
  await dPage.waitForSelector('#dotsWorkspace:not(.hidden)');
  assert.equal(await dPage.locator('#dotsMobileMenu').isVisible(), false, 'Desktop hides mobile menu button');
  assert.equal(await dPage.locator('#dotsExpandSidebar').isVisible(), false, 'Desktop hides collapsed expand button');
  assert.equal(await dPage.locator('#dotsSetupCard').isVisible(), true);

  // Simulate live MCP Events subscription arriving -> setup banner auto-hides & pill turns green
  subscriptions = { activeCount: 2, events: ['message.created', 'interaction.responded'], items: [] };
  await dPage.evaluate((subs) => {
    window.dispatchEvent(new CustomEvent('cweb:dots-event', { detail: { type: 'subscription', subscriptions: subs } }));
  }, subscriptions);
  assert.equal(await dPage.locator('#dotsSetupCard').isVisible(), false);
  assert.equal(await dPage.locator('#dotsConnPill').evaluate((el) => el.classList.contains('is-live')), true);

  await dPage.locator('#openDots[data-bound="true"]').waitFor();
  // Verify Dots sits cleanly side-by-side next to Muse in the sidebar companion dock
  const order = await dPage.evaluate(() => {
    const j = document.getElementById('openJarvis').getBoundingClientRect();
    const d = document.getElementById('openDots').getBoundingClientRect();
    return { jarvisTop: Math.round(j.top), jarvisLeft: Math.round(j.left), dotsTop: Math.round(d.top), dotsLeft: Math.round(d.left), avatarSrc: document.getElementById('dotsSidebarAvatar')?.getAttribute('src') };
  });
  assert.ok(Math.abs(order.dotsTop - order.jarvisTop) <= 3 && order.dotsLeft > order.jarvisLeft + 40, `Dots should appear side-by-side next to Muse: ${JSON.stringify(order)}`);
  assert.equal(order.avatarSrc, '/platform-icons/dots-avatar.png?v=3');

  // Send message -> receives live progress, approval card, click approval, then final Markdown reply + follow-up chip
  await dPage.fill('#dotsInput', '帮我核查今日任务');
  await dPage.click('#dotsSendBtn');
  await dPage.locator('.dots-msg.user .dots-delivery-tag.ok').waitFor();
  assert.match(await dPage.locator('.dots-msg.user').textContent(), /已推送至 Dots/);

  const intItem = {
    id: 'int_1',
    thread_id: 'main',
    kind: 'approval',
    title: '批准执行清理？',
    prompt: '准备整理今日任务日志',
    buttons: [{ id: 'approve', label: '批准执行', style: 'primary' }],
    status: 'pending',
  };
  interactions = [intItem];
  await dPage.evaluate((item) => {
    window.dispatchEvent(new CustomEvent('cweb:dots-event', { detail: { type: 'interaction', threadId: 'main', interaction: item } }));
  }, intItem);
  await dPage.waitForSelector('#dotsInteractionsTray .companion-interaction-card');
  await dPage.fill('#dotsInteractionsTray .companion-interaction-note', '同意');
  await dPage.click('#dotsInteractionsTray .companion-interaction-button.primary');
  await dPage.waitForFunction(() => document.getElementById('dotsInteractionsTray')?.hidden === true);
  assert.equal(interactedCalls.length, 1);
  assert.equal(interactedCalls[0].action_id, 'approve');
  assert.equal(interactedCalls[0].note, '同意');

  const replyMsg = {
    id: 'a_1',
    thread_id: 'main',
    turn_id: 't_1',
    role: 'assistant',
    content: '已完成！查看 **结果** `ok`。',
    links: [{ title: 'Cloud Browser', url: 'https://browser.example.com' }],
    followups: [{ label: '继续下一步', prompt: '执行下一步' }],
    streaming: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  messagesByThread.main.push(replyMsg);
  await dPage.evaluate((msg) => {
    window.dispatchEvent(new CustomEvent('cweb:dots-event', { detail: { type: 'reply', threadId: 'main', message: msg, final: true } }));
  }, replyMsg);
  await dPage.waitForSelector('.dots-msg.assistant');
  assert.match(await dPage.locator('.dots-msg.assistant').textContent(), /已完成/);
  assert.equal(await dPage.locator('.dots-followup-chip').textContent(), '继续下一步');

  assert.equal(await dPage.locator('#dotsWorkspace header :is(select, #dotsNewThreadBtn, #dotsDeleteThreadBtn, #dotsSyncBtn, #dotsMenuBtn)').count(), 0);
  assert.equal(await dPage.locator('[aria-controls="dotsOverflowMenu"]').count(), 1);
  await dPage.click('#dotsScopePill');
  await dPage.waitForSelector('#dotsOverflowMenu:not([hidden])');
  assert.equal(await dPage.locator('#dotsMenuDeleteThread').isVisible(), false);

  // An empty topic can be discarded in one click.
  await dPage.click('#dotsMenuNewThread');
  await dPage.waitForSelector('#dotsScopePill[data-thread-id="th_new_1"]');
  await dPage.click('#dotsScopePill');
  await dPage.click('#dotsMenuDeleteThread');
  await dPage.waitForSelector('#dotsScopePill[data-thread-id="main"]');
  assert.deepEqual(deletedThreadIds, ['th_new_1']);
  assert.match(await dPage.locator('#toastRegion').textContent(), /已删除话题/);

  // The trigger follows renames. Non-empty topics retain inline confirmation.
  await dPage.click('#dotsScopePill');
  await dPage.click('#dotsMenuNewThread');
  await dPage.waitForSelector('#dotsScopePill[data-thread-id="th_new_2"]');
  await dPage.click('#dotsScopePill');
  await dPage.click('#dotsMenuRenameThread');
  await dPage.waitForSelector('#dotsRenameForm:not([hidden])');
  await dPage.fill('#dotsRenameInput', '调试专用');
  await dPage.click('#dotsRenameSave');
  await dPage.waitForFunction(() => document.getElementById('dotsScopeLabel').textContent === '调试专用');
  assert.deepEqual(renamedThreads, [{ id: 'th_new_2', title: '调试专用' }]);

  await dPage.fill('#dotsInput', '非空话题测试');
  await dPage.click('#dotsSendBtn');
  await dPage.waitForSelector('.dots-msg.user');
  await dPage.click('#dotsScopePill');
  await dPage.click('#dotsMenuDeleteThread');
  assert.equal(await dPage.locator('#dotsMenuDeleteThread.is-armed').isVisible(), true);
  assert.deepEqual(deletedThreadIds, ['th_new_1']);
  await dPage.click('#dotsMenuDeleteThread');
  await dPage.waitForSelector('#dotsScopePill[data-thread-id="main"]');
  assert.deepEqual(deletedThreadIds, ['th_new_1', 'th_new_2']);

  // Create a third empty topic, switch to main, delete from the topic list.
  await dPage.click('#dotsScopePill');
  await dPage.click('#dotsMenuNewThread');
  await dPage.waitForSelector('#dotsScopePill[data-thread-id="th_new_3"]');
  await dPage.click('#dotsScopePill');
  await dPage.click('#dotsMenuThreadList [data-thread-id="main"] [aria-current]');
  await dPage.waitForSelector('#dotsScopePill[data-thread-id="main"]');
  await dPage.click('#dotsScopePill');
  await dPage.click('#dotsMenuThreadList .topic-remove');
  await dPage.waitForFunction(() => document.querySelectorAll('#dotsMenuThreadList .topic-remove').length === 0);
  assert.deepEqual(deletedThreadIds, ['th_new_1', 'th_new_2', 'th_new_3']);
  await dPage.click('#dotsScopePill');

  // Switch cleanly to Muse -> Dots hides immediately
  await dPage.click('#openJarvis');
  assert.equal(await dPage.locator('#dotsWorkspace').evaluate((el) => el.classList.contains('hidden')), true);
  assert.equal(await dPage.locator('#jarvisWorkspace').evaluate((el) => !el.classList.contains('hidden')), true);
  assert.deepEqual(dErrors, []);
  await dCtx.close();

  // 2. Mobile test (390x844, hasTouch: true) — no auto-keyboard, zero horizontal overflow, create & delete topic on mobile
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const mPage = await mCtx.newPage();
  const mErrors = [];
  mPage.on('pageerror', (e) => mErrors.push(String(e)));
  await installMocks(mPage);
  await mPage.goto(`${origin}/#dots`, { waitUntil: 'networkidle' });
  await mPage.waitForSelector('#dotsWorkspace:not(.hidden)');
  const mobileCheck = await mPage.evaluate(() => ({
    focusedInput: document.activeElement === document.getElementById('dotsInput'),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }));
  assert.equal(mobileCheck.focusedInput, false, 'Mobile opening Dots must not auto-pop keyboard');
  assert.equal(mobileCheck.overflowX, false, 'No mobile horizontal overflow');

  // Mobile / narrow-viewport Enter sends just like main chat (#prompt), Shift+Enter inserts newline
  await mPage.fill('#dotsInput', '手机端回车发送测试');
  await mPage.press('#dotsInput', 'Shift+Enter');
  await mPage.type('#dotsInput', '第二行');
  assert.equal(await mPage.inputValue('#dotsInput'), '手机端回车发送测试\n第二行');
  await mPage.press('#dotsInput', 'Enter');
  await mPage.waitForFunction(() => document.getElementById('dotsStream')?.textContent?.includes('手机端回车发送测试'));
  assert.equal(await mPage.inputValue('#dotsInput'), '', 'Enter must send and clear #dotsInput on mobile viewports too');

  await mPage.tap('#dotsScopePill');
  await mPage.waitForSelector('#dotsOverflowMenu:not([hidden])');
  await mPage.tap('#dotsMenuNewThread');
  await mPage.waitForSelector('#dotsScopePill[data-thread-id="th_new_4"]');
  await mPage.tap('#dotsScopePill');
  const mobileNewCheck = await mPage.evaluate(() => {
    const r = document.getElementById('dotsMenuDeleteThread').getBoundingClientRect();
    return { inViewport: r.left >= 0 && r.right <= window.innerWidth + 1, overflowX: document.documentElement.scrollWidth > window.innerWidth };
  });
  assert.equal(mobileNewCheck.inViewport, true);
  assert.equal(mobileNewCheck.overflowX, false);
  await mPage.tap('#dotsMenuDeleteThread');
  await mPage.waitForSelector('#dotsScopePill[data-thread-id="main"]');
  assert.equal(deletedThreadIds.includes('th_new_4'), true);
  assert.deepEqual(mErrors, []);
  await mCtx.close();

  // 3. Web Push notification click (`/?notificationThread=dots:<tid>`) + self-healing poisoned localStorage
  threads.push({ id: 'th_push_1', title: '推送话题' });
  messagesByThread.th_push_1 = [
    { id: 'a_push_1', thread_id: 'th_push_1', role: 'assistant', content: '通知直达测试成功', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
  ];
  const nCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const nPage = await nCtx.newPage();
  const nErrors = [];
  nPage.on('pageerror', (e) => nErrors.push(String(e)));
  await nPage.addInitScript(() => {
    localStorage.setItem('cweb_last_thread', 'dots:main');
  });
  await installMocks(nPage);
  await nPage.goto(`${origin}/?notificationThread=dots:th_push_1`, { waitUntil: 'networkidle' });
  await nPage.waitForSelector('#dotsWorkspace:not(.hidden)');
  await nPage.waitForFunction(() => document.getElementById('dotsStream')?.textContent?.includes('通知直达测试成功'));
  const notifCheck = await nPage.evaluate(() => ({
    url: location.href,
    activeDotsGlobal: window.__cwebDotsActiveThread,
    toastText: document.getElementById('toastRegion')?.textContent || '',
    storedLast: localStorage.getItem('cweb_last_thread'),
  }));
  assert.ok(!notifCheck.url.includes('notificationThread=') && notifCheck.url.endsWith('#dots'), notifCheck.url);
  assert.equal(notifCheck.activeDotsGlobal, 'th_push_1');
  assert.equal(notifCheck.toastText.includes('invalid thread id'), false, `Unexpected error toast: ${notifCheck.toastText}`);
  assert.notEqual(notifCheck.storedLast, 'dots:main', 'Poisoned dots: localStorage must be purged');
  assert.deepEqual(nErrors, []);
  await nCtx.close();

  // 4. Offline-arrived proactive alert persists sidebar attention badge across page load and clears upon opening Dots
  const mainThread = threads.find((th) => th.id === 'main');
  mainThread.unreadCount = 1;
  mainThread.unreadProactiveCount = 1;
  messagesByThread.main.push({
    id: 'a_proactive_offline_1',
    thread_id: 'main',
    turn_id: 'proactive_offline_1',
    role: 'assistant',
    proactive: true,
    source: 'PingPong',
    content: '离线到达的 PingPong 异常登录核对提醒',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const pCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pPage = await pCtx.newPage();
  const pErrors = [];
  pPage.on('pageerror', (e) => pErrors.push(String(e)));
  await installMocks(pPage);
  await pPage.goto(origin, { waitUntil: 'networkidle' });
  await pPage.waitForSelector('#openDots:not([hidden])');
  await pPage.waitForFunction(() => document.getElementById('dotsNavDot')?.classList.contains('is-attention'));
  assert.match(await pPage.locator('#dotsNavSub').textContent(), /主动提醒 \(1\)/);

  // Opening Dots clears persisted unread state and renders amber proactive badge
  await pPage.click('#openDots');
  await pPage.waitForSelector('.dots-msg.is-proactive .dots-proactive-badge');
  assert.match(await pPage.locator('.dots-msg.is-proactive .dots-proactive-badge').last().textContent(), /PingPong/);
  await pPage.waitForFunction(() => !document.getElementById('dotsNavDot')?.classList.contains('is-attention'));
  assert.deepEqual(pErrors, []);
  await pCtx.close();
});
