import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('Muse header buttons, no auto-keyboard, auto-scroll & jump-to-bottom, proactive live sync, and home actions work across desktop and mobile', { timeout: 60000 }, async (t) => {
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

  let extraProactive = [];
  const makeMessages = () => [
    ...Array.from({ length: 24 }, (_, idx) => ({
      id: `m${idx + 1}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: idx === 1 ? '状态 **正常**，示例 `muse-ok`' : `历史消息段落 #${idx + 1} —— 验证长对话滚动与回到底部导航逻辑。`,
      created_at: 1796070000 + idx * 5,
    })),
    ...extraProactive,
  ];

  const dPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await dPage.route('**/api/muse/status', r => r.fulfill({ json: {
    ok: true, account_label: 'Fixture', doorbell: { online: true },
    usage: { windows: [{ usedPercent: 1, remainingPercent: 99 }] },
  } }));
  await dPage.route('**/api/muse/config', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, embedded: true, label: 'J.A.R.V.I.S' }) }));
  await dPage.route('**/api/cloud-browser/config', (r) => r.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ enabled: true, url: 'https://browser.example.com', running: true }),
  }));
  await dPage.route('**/api/muse/state**', (r) => r.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, account_ok: true, account_label: 'shermanxwz', active_thread_id: 'main', threads: [{ id: 'main', title: 'J.A.R.V.I.S 主会话', is_main: true }], messages: makeMessages() }),
  }));
  await dPage.route('**/api/muse/thread/sync**', (r) => r.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, added: 0, active_thread_id: 'main', threads: [{ id: 'main', title: 'J.A.R.V.I.S 主会话', is_main: true }], messages: makeMessages() }),
  }));
  dPage.setDefaultTimeout(5000);
  await dPage.goto(`${origin}/`);
  await dPage.waitForSelector('#openJarvis:not([hidden])');
  await dPage.click('#homeButton');
  await dPage.waitForSelector('#emptyState:not(.hidden)');
  await dPage.evaluate(() => {
    window.dispatchEvent(new CustomEvent('cweb:platform-usage', { detail: { muse: { windows: [{ usedPercent: 1, remainingPercent: 99 }] } } }));
  });

  await dPage.waitForFunction(() => document.querySelector('#jarvisNavSub').title.includes('99%'));
  const dMetrics = await dPage.evaluate(() => ({
    hasSidebarNewChatRow: Boolean(document.querySelector('#sidebar .new-chat-row')),
    homeBtnsVisible: ['#homeCreateCollection', '#emptyNewThread', '#newSandboxThread'].every((s) => {
      const el = document.querySelector(s);
      return Boolean(el && !el.hidden && el.getBoundingClientRect().height >= 42);
    }),
    jarvisH: document.getElementById('openJarvis').getBoundingClientRect().height,
    avW: document.getElementById('jarvisSidebarAvatar').naturalWidth,
    isCollapsedByDefault: document.getElementById('toolkitPopover').hidden && document.getElementById('toolkitQuickSearch').getAttribute('aria-expanded') === 'false',
    sub: document.getElementById('jarvisNavSub').textContent,
    subTitle: document.getElementById('jarvisNavSub').title,
    overflow: document.getElementById('sidebar').scrollWidth - document.getElementById('sidebar').clientWidth,
    protocolTopHidden: Boolean(document.getElementById('openProtocolTop').hidden),
    cloudBrowserTopRect: (() => {
      const el = document.getElementById('openCloudBrowserTop');
      const r = el.getBoundingClientRect();
      return { hidden: el.hidden, awake: el.classList.contains('is-awake'), w: r.width, h: r.height, right: r.right, href: el.getAttribute('href') };
    })(),
  }));
  assert.equal(dMetrics.hasSidebarNewChatRow, false);
  assert.equal(dMetrics.homeBtnsVisible, true);
  assert.ok(dMetrics.jarvisH >= 44 && dMetrics.avW === 256 && dMetrics.isCollapsedByDefault && dMetrics.overflow <= 1, JSON.stringify(dMetrics));
  assert.equal(dMetrics.sub, 'Meta');
  assert.equal(await dPage.textContent('#jarvisNavLabel'), 'Muse');
  assert.match(dMetrics.subTitle, /99%/);
  assert.equal(dMetrics.protocolTopHidden, true);
  assert.equal(dMetrics.cloudBrowserTopRect.hidden, false);
  assert.equal(dMetrics.cloudBrowserTopRect.awake, true);
  assert.equal(dMetrics.cloudBrowserTopRect.href, 'https://browser.example.com');
  assert.ok(dMetrics.cloudBrowserTopRect.w >= 90 && dMetrics.cloudBrowserTopRect.h >= 34 && dMetrics.cloudBrowserTopRect.right <= 1440);

  await dPage.evaluate(() => window.dispatchEvent(new CustomEvent('cweb:jarvis-proactive', { detail: { seq: 1, thread_id: 'main' } })));
  assert.equal(await dPage.locator('#openJarvis').evaluate((n) => n.classList.contains('has-unread')), true);

  await dPage.click('#openJarvis');
  await dPage.waitForSelector('#jarvisWorkspace:not(.hidden)');
  assert.equal(await dPage.textContent('#jarvisTitle'), 'Muse');
  assert.match(await dPage.getAttribute('#jarvisInput', 'placeholder'), /Muse/);
  await dPage.waitForTimeout(100);
  assert.equal(await dPage.locator('#openJarvis').evaluate((n) => n.classList.contains('has-unread')), false);
  assert.equal(await dPage.evaluate(() => document.activeElement?.id || ''), 'jarvisInput', 'desktop keeps keyboard focus in the composer');
  assert.equal(await dPage.locator('#jarvisMobileMenu').isVisible(), false);
  assert.equal(await dPage.locator('#jarvisExpandSidebar').isVisible(), false);

  await dPage.click('#collapseSidebar');
  assert.equal(await dPage.locator('#jarvisExpandSidebar').isVisible(), true);
  assert.equal(await dPage.locator('#jarvisMobileMenu').isVisible(), false);
  await dPage.click('#jarvisExpandSidebar');
  assert.equal(await dPage.locator('#jarvisExpandSidebar').isVisible(), false);

  assert.equal(await dPage.locator('#jarvisJumpBottom').isHidden(), true);
  await dPage.evaluate(() => {
    const tl = document.getElementById('jarvisTimeline');
    tl.scrollTop = 360;
    tl.dispatchEvent(new Event('scroll'));
  });
  assert.equal(await dPage.locator('#jarvisJumpBottom').isVisible(), true);

  await dPage.click('#jarvisAutoScrollToggle');
  assert.equal(await dPage.locator('#jarvisAutoScrollToggle').getAttribute('aria-pressed'), 'false');
  extraProactive = [{ id: 'm_proactive_1', role: 'assistant', content: 'Heartbeat 主动推送消息送达', created_at: 1796080900 }];
  await dPage.evaluate(() => window.dispatchEvent(new CustomEvent('cweb:jarvis-proactive', { detail: { seq: 2, thread_id: 'main' } })));
  await dPage.waitForFunction(() => document.getElementById('jarvisTimeline').textContent.includes('Heartbeat 主动推送消息送达'));
  assert.ok(Math.abs((await dPage.evaluate(() => document.getElementById('jarvisTimeline').scrollTop)) - 360) <= 4, 'proactive update with auto-scroll off must preserve mid-thread scrollTop instead of jumping to top');
  assert.equal(await dPage.locator('#jarvisJumpBottom').isVisible(), true);

  // Send a message while auto-scroll is OFF: reply completion must NOT jump back to scrollTop === 0
  const ownerMsg = { id: 'm_u_post', role: 'user', thread_id: 'main', turn_id: 'post',
    content: '检查回复后是否会弹回顶部', created_at: 1796080910 };
  const finalMsg = { ...ownerMsg, id: 'm_a_post', role: 'assistant', final: true,
    content: '不会弹回顶部，应保持当前阅读位置。', created_at: 1796080912 };
  const send = async (user, reply) => {
    await dPage.route('**/api/muse/send', r => {
      assert.equal(r.request().postDataJSON().text, user.content);
      extraProactive.push(user);
      if (reply) extraProactive.push(reply);
      return r.fulfill({ json: { ok: true, message: user,
        run: { thread_id: 'main', run_id: user.turn_id, turn_id: user.turn_id, status: 'running' } } });
    }, { times: 1 });
    await dPage.fill('#jarvisInput', user.content);
    await dPage.click('#jarvisSendBtn');
    await dPage.locator('#jarvisTimeline .jarvis-run-card').waitFor();
    await dPage.evaluate(({ user, reply }) => {
      window.dispatchEvent(new CustomEvent('cweb:jarvis-event', { detail: {
        type: 'done', thread_id: 'main', run_id: user.turn_id, message: reply,
      } }));
    }, { user, reply });
  };
  await send(ownerMsg, finalMsg);
  await dPage.waitForFunction(() => document.getElementById('jarvisTimeline').textContent.includes('不会弹回顶部，应保持当前阅读位置。') && !document.getElementById('jarvisInput').disabled);
  await dPage.waitForTimeout(150);
  const postReplyScrollTop = await dPage.evaluate(() => document.getElementById('jarvisTimeline').scrollTop);
  assert.ok(postReplyScrollTop > 400, `Expected timeline to stay near bottom after reply (got scrollTop=${postReplyScrollTop})`);

  // Silent ack from Muse (e.g. closing 'okok') settles cleanly without red error or leftover thinking spinner
  await send({ ...ownerMsg, id: 'm_u_silent', turn_id: 'silent', content: 'okok', created_at: 1796080920 }, null);
  const silentCheck = await dPage.evaluate(() => ({
    hasThinking: Boolean(document.querySelector('#jarvisTimeline .jarvis-run-card')),
    hasFailure: document.getElementById('jarvisTimeline').textContent.includes('请求失败'),
    scrollTop: document.getElementById('jarvisTimeline').scrollTop,
  }));
  assert.equal(silentCheck.hasThinking, false);
  assert.equal(silentCheck.hasFailure, false);
  assert.ok(silentCheck.scrollTop > 400, `Expected silent_ack to preserve scrollTop (got ${silentCheck.scrollTop})`);

  await dPage.evaluate(() => {
    const tl = document.getElementById('jarvisTimeline');
    tl.scrollTop = 0;
    tl.dispatchEvent(new Event('scroll'));
  });
  await dPage.click('#jarvisJumpBottom');
  await dPage.waitForFunction(() => document.getElementById('jarvisJumpBottom').classList.contains('hidden'));

  const mPage = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
  await mPage.route('**/api/muse/config', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, embedded: true, label: 'J.A.R.V.I.S' }) }));
  await mPage.route('**/api/cloud-browser/config', (r) => r.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ enabled: true, url: 'https://browser.example.com', running: true }),
  }));
  await mPage.route('**/api/muse/state**', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, account_ok: true, active_thread_id: 'main', threads: [], messages: [] }) }));
  mPage.setDefaultTimeout(5000);
  await mPage.goto(`${origin}/?notificationThread=jarvis:main`);
  await mPage.waitForSelector('#jarvisWorkspace:not(.hidden)');
  assert.equal(await mPage.textContent('#jarvisTitle'), 'Muse');
  assert.equal(await mPage.textContent('#jarvisNavLabel'), 'Muse');
  assert.equal(await mPage.textContent('#jarvisNavSub'), 'Meta');
  await mPage.waitForTimeout(100);
  assert.ok(!mPage.url().includes('notificationThread=') && mPage.url().endsWith('#jarvis'));
  assert.notEqual(await mPage.evaluate(() => document.activeElement?.id || ''), 'jarvisInput');
  assert.equal(await mPage.locator('#jarvisMobileMenu').isVisible(), true);
  assert.equal(await mPage.locator('#jarvisExpandSidebar').isVisible(), false);

  assert.equal(await mPage.locator('#jarvisWorkspace header :is(select, #jarvisNewThreadBtn, #jarvisDeleteThreadBtn, #jarvisSyncThread, #jarvisMenuBtn)').count(), 0);
  assert.equal(await mPage.locator('[aria-controls="jarvisOverflowMenu"]').count(), 1);

  // Tap bottom composer pill (#jarvisScopePill) on mobile -> opens unclipped right above composer
  await mPage.tap('#jarvisScopePill');
  await mPage.waitForSelector('#jarvisOverflowMenu:not([hidden])');
  const bottomMenuHit = await mPage.evaluate(() => {
    const m = document.getElementById('jarvisOverflowMenu');
    const pill = document.getElementById('jarvisScopePill').getBoundingClientRect();
    const r = m.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(80, r.height / 2));
    return {
      abovePill: r.bottom <= pill.top + 2,
      inViewport: r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0,
      hitInsideMenu: Boolean(hit && m.contains(hit)),
    };
  });
  assert.ok(bottomMenuHit.abovePill && bottomMenuHit.inViewport && bottomMenuHit.hitInsideMenu, JSON.stringify(bottomMenuHit));
  assert.equal(await mPage.getAttribute('#jarvisScopePill', 'aria-expanded'), 'true');
  assert.equal(await mPage.locator('#jarvisMenuSync').count(), 0);
  await mPage.tap('#jarvisMenuThreadList [aria-current="true"]');
  assert.equal(await mPage.getAttribute('#jarvisScopePill', 'aria-expanded'), 'false');
  assert.equal(await mPage.locator('#jarvisOverflowMenu').isHidden(), true);

  await mPage.tap('#jarvisMobileMenu');
  await mPage.waitForTimeout(250);
  await mPage.locator('#toolkitQuickSearch').waitFor({ state: 'visible' });
  await mPage.waitForTimeout(100);
  const mMetrics = await mPage.evaluate(() => {
    const h = (s) => document.querySelector(s)?.getBoundingClientRect().height || 0;
    return {
      jarvisH: h('#openJarvis'),
      autoScrollH: h('#jarvisAutoScrollToggle'),
      searchH: h('#toolkitQuickSearch'),
      schedH: h('#openSchedules'),
      colH: h('#toolkitQuickCollections'),
      searchFont: getComputedStyle(document.getElementById('threadSearch')).fontSize,
      inputFont: getComputedStyle(document.getElementById('jarvisInput')).fontSize,
    };
  });
  assert.ok(mMetrics.jarvisH >= 50 && mMetrics.autoScrollH >= 44 && mMetrics.searchH >= 44 && mMetrics.schedH >= 44 && mMetrics.colH >= 44, JSON.stringify(mMetrics));
  assert.equal(mMetrics.searchFont, '16px');
  assert.equal(mMetrics.inputFont, '16px');

  // Switch back to main Codex view on mobile -> top-right Cloud Browser icon replaces ··· cleanly with 44x44 target and zero overflow
  await mPage.tap('#homeButton');
  await mPage.waitForSelector('#openCloudBrowserTop:not([hidden])');
  const mBrowserTop = await mPage.evaluate(() => {
    const el = document.getElementById('openCloudBrowserTop');
    const r = el.getBoundingClientRect();
    return {
      protocolTopHidden: Boolean(document.getElementById('openProtocolTop').hidden),
      awake: el.classList.contains('is-awake'),
      w: Math.round(r.width),
      h: Math.round(r.height),
      right: r.right,
      vw: window.innerWidth,
    };
  });
  assert.equal(mBrowserTop.protocolTopHidden, true);
  assert.equal(mBrowserTop.awake, true);
  assert.ok(mBrowserTop.w >= 44 && mBrowserTop.h >= 44 && mBrowserTop.right <= mBrowserTop.vw + 1, JSON.stringify(mBrowserTop));

  // Fresh device / F5 refresh mid-turn: hydrates active_run working state, streams live deltas via global SSE without duplication, and finishes immediately on done
  let freshActiveRun = {
    run_id: 'run_sync_1', turn_id: 'run_sync_1',
    thread_id: 'main',
    thread_url: 'https://muse.ai/',
    status: 'running',
    prompt: '跨设备同步验证',
    step_detail: '检索云端数据',
    partial_text: '正在分析',
    media: [],
    started_at: 1796081000,
    updated_at: 1796081002,
    seq: 2,
  };
  let freshMessages = [
    { id: 'u_fresh', turn_id: 'run_sync_1', thread_id: 'main', role: 'user', content: '跨设备同步验证', created_at: 1796081000 },
    { id: 'a_fresh', turn_id: 'run_sync_1', thread_id: 'main', role: 'assistant', final: false,
      streaming: true, content: '正在分析', created_at: 1796081002, updated_at: 1796081002 },
  ];
  const rPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await rPage.route('**/api/muse/config', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, embedded: true, label: 'J.A.R.V.I.S' }) }));
  await rPage.route('**/api/muse/state**', (r) => r.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      ok: true,
      account_ok: true,
      account_label: 'shermanxwz',
      active_thread_id: 'main',
      threads: [{ id: 'main', title: 'J.A.R.V.I.S 主会话', is_main: true }],
      messages: freshMessages,
      active_run: freshActiveRun,
    }),
  }));
  rPage.setDefaultTimeout(5000);
  await rPage.goto(`${origin}/#jarvis`);
  await rPage.waitForSelector('#jarvisWorkspace:not(.hidden)');
  await rPage.waitForFunction(() => document.getElementById('jarvisTimeline').textContent.includes('正在分析'));

  const hydrated = await rPage.evaluate(() => ({
    navWorking: document.getElementById('openJarvis').classList.contains('is-working'),
    dotVisible: !document.getElementById('jarvisWorkingDot').classList.contains('hidden'),
    stopVisible: Boolean(document.querySelector('#jarvisTimeline .companion-stop')),
    inputDisabled: document.getElementById('jarvisInput').disabled,
    text: document.getElementById('jarvisTimeline').textContent,
  }));
  assert.equal(hydrated.navWorking, true);
  assert.equal(hydrated.dotVisible, true);
  assert.equal(hydrated.stopVisible, true);
  assert.equal(hydrated.inputDisabled, false, 'busy Muse accepts queued input');
  assert.ok(hydrated.text.includes('正在分析'));

  // Global SSE transports the complete message with each incremental frame.
  const draft = { ...freshMessages[1], updated_at: 1796081003, content: '正在分析，已完成实时续播。' };
  await rPage.evaluate(({ draft, run }) => {
    const emit = message => window.dispatchEvent(new CustomEvent('cweb:jarvis-event', {
      detail: { type: 'reply_chunk', run_id: run.run_id, thread_id: 'main', message, run },
    }));
    emit(draft);
    emit({ ...draft, updated_at: draft.updated_at - 1, content: '重复片段' });
  }, { draft, run: freshActiveRun });
  await rPage.waitForFunction(() => document.getElementById('jarvisTimeline').textContent.includes('正在分析，已完成实时续播。'));
  const liveText = await rPage.evaluate(() => document.getElementById('jarvisTimeline').textContent);
  assert.equal(liveText.includes('重复片段'), false);

  // Completion settles immediately on SSE done without waiting for 20s poll
  freshActiveRun = null;
  const complete = { ...draft, final: true, streaming: false, updated_at: 1796081005 };
  freshMessages[1] = complete;
  await rPage.evaluate(message => {
    window.dispatchEvent(new CustomEvent('cweb:jarvis-event', {
      detail: { type: 'done', run_id: 'run_sync_1', thread_id: 'main', message },
    }));
  }, complete);
  await rPage.waitForFunction(() => (
    !document.getElementById('jarvisInput').disabled
    && !document.querySelector('#jarvisTimeline .companion-stop')
    && document.getElementById('jarvisTimeline').textContent.includes('正在分析，已完成实时续播。')
  ));
  const settled = await rPage.evaluate(() => ({
    navWorking: document.getElementById('openJarvis').classList.contains('is-working'),
    dotHidden: document.getElementById('jarvisWorkingDot').classList.contains('hidden'),
    text: document.getElementById('jarvisTimeline').textContent,
  }));
  assert.equal(settled.navWorking, false);
  assert.equal(settled.dotHidden, true);
  assert.ok(settled.text.includes('正在分析，已完成实时续播。'));

  // Background cloud browser task: keeps working indicators & Stop button lit, allows follow-up input, and live-refreshes progress bubbles on sync
  freshActiveRun = {
    run_id: 'muse_bg_e2e', turn_id: 'muse_bg_e2e',
    thread_id: 'main',
    thread_url: 'https://muse.ai/',
    kind: 'background_task',
    allow_input: true,
    status: 'running',
    step_detail: 'Unsubscribing from Hilton Honors email',
    partial_text: '',
    messages_rev: 1,
    seq: 1,
  };
  await rPage.evaluate((run) => {
    window.dispatchEvent(new CustomEvent('cweb:jarvis-event', { detail: { type: 'status', thread_id: run.thread_id, run } }));
  }, freshActiveRun);
  await rPage.waitForFunction(() => document.getElementById('jarvisTimeline').textContent.includes('Unsubscribing from Hilton Honors email'));
  const bgState = await rPage.evaluate(() => ({
    navWorking: document.getElementById('openJarvis').classList.contains('is-working'),
    dotVisible: !document.getElementById('jarvisWorkingDot').classList.contains('hidden'),
    stopVisible: Boolean(document.querySelector('#jarvisTimeline .companion-stop')),
    inputEnabled: !document.getElementById('jarvisInput').disabled,
  }));
  assert.equal(bgState.navWorking, true);
  assert.equal(bgState.dotVisible, true);
  assert.equal(bgState.stopVisible, true);
  assert.equal(bgState.inputEnabled, true);

  // Progress bubble arrives while background task is still running
  freshActiveRun = { ...freshActiveRun, step_detail: 'Unsubscribing from GOG.COM', messages_rev: 2, seq: 2 };
  freshMessages = [
    ...freshMessages,
    { id: 'a_bg_prog', role: 'assistant', content: 'Hilton Honors 退订成功了，正在退 GOG.COM。', created_at: 1796081020 },
  ];
  await rPage.evaluate(({ run, message }) => {
    window.dispatchEvent(new CustomEvent('cweb:jarvis-event', { detail: {
      type: 'reply_chunk', run, message: { ...message, thread_id: 'main', turn_id: run.turn_id, final: false, streaming: true },
    } }));
  }, {run: freshActiveRun, message: freshMessages.at(-1)});
  await rPage.waitForFunction(() => (
    document.getElementById('jarvisTimeline').textContent.includes('Hilton Honors 退订成功了，正在退 GOG.COM。')
    && document.getElementById('jarvisTimeline').textContent.includes('Unsubscribing from GOG.COM')
  ));

  // Pending interaction cards (approval + takeover): render above composer, pause sending, highlight sidebar, and click through /api/muse/interact
  let clickedPayload = null;
  await rPage.route('**/api/muse/interact', async (r) => {
    clickedPayload = JSON.parse(r.request().postData() || '{}');
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        clicked: true,
        label: clickedPayload.action_label,
        active_thread_id: 'main',
        messages: freshMessages,
        active_run: freshActiveRun,
        pending_interactions: [],
      }),
    });
  });

  await rPage.evaluate(() => {
    window.dispatchEvent(new CustomEvent('cweb:jarvis-event', {
      detail: {
        type: 'interactions',
        interactions: [
          {
            id: 'approval_icloud_1',
            kind: 'approval',
            blocking: true,
            thread_id: 'main',
            title: 'Allow J.A.R.V.I.S to access icloud.com?',
            description: 'Allow this browser task to access this sensitive site.',
            buttons: [
              { label: 'Allow', tone: 'primary' },
              { label: 'Deny', tone: 'danger' },
            ],
          },
          {
            id: 'takeover_icloud_1',
            kind: 'takeover',
            blocking: false,
            thread_id: 'main',
            title: 'Waiting for you · icloud.com',
            description: 'Sign in on muse.ai to continue.',
            url: 'https://muse.ai/',
            buttons: [],
          },
        ],
      },
    }));
  });

  await rPage.waitForSelector('#jarvisInteractionTray:not(.hidden)');
  const interactionState = await rPage.evaluate(() => ({
    approvalCount: document.querySelectorAll('#jarvisInteractionTray .companion-interaction-card[data-interaction-kind="approval"]').length,
    takeoverCount: document.querySelectorAll('#jarvisInteractionTray .companion-interaction-card[data-interaction-kind="takeover"]').length,
    takeoverHref: document.querySelector('#jarvisInteractionTray .companion-interaction-button.link')?.getAttribute('href') || '',
    navAttention: document.getElementById('openJarvis').classList.contains('needs-attention'),
    dockLabel: document.getElementById('openJarvis').getAttribute('aria-label'),
    dot: document.getElementById('jarvisNavDot').classList.contains('is-attention'),
    navSub: document.getElementById('jarvisNavSub').textContent,
    sendDisabled: document.getElementById('jarvisSendBtn').disabled,
    inputEnabled: !document.getElementById('jarvisInput').disabled,
  }));
  assert.equal(interactionState.approvalCount, 1);
  assert.equal(interactionState.takeoverCount, 1);
  assert.equal(interactionState.takeoverHref, 'https://muse.ai/');
  assert.equal(interactionState.navAttention, true);
  assert.equal(interactionState.navSub, 'Meta');
  assert.equal(interactionState.dot, true);
  assert.match(interactionState.dockLabel, /等待确认|Needs action/);
  assert.equal(interactionState.sendDisabled, true);
  assert.equal(interactionState.inputEnabled, true);

  await rPage.click('#jarvisInteractionTray .companion-interaction-button.danger');
  await rPage.waitForFunction(() => document.getElementById('jarvisInteractionTray').classList.contains('hidden'));
  assert.equal(clickedPayload?.interaction_id, 'approval_icloud_1');
  assert.equal(clickedPayload?.action_id, 'btn_1');
  assert.equal(clickedPayload?.thread_id, 'main');
  assert.equal(clickedPayload?.action_label, 'Deny');
  const clearedState = await rPage.evaluate(() => ({
    navAttention: document.getElementById('openJarvis').classList.contains('needs-attention'),
    dockLabel: document.getElementById('openJarvis').getAttribute('aria-label'),
    dot: document.getElementById('jarvisNavDot').classList.contains('is-attention'),
    sendDisabled: document.getElementById('jarvisSendBtn').disabled,
  }));
  assert.equal(clearedState.navAttention, false);
  assert.doesNotMatch(clearedState.dockLabel, /等待确认|Needs action/);
  assert.equal(clearedState.dot, false);
  assert.equal(clearedState.sendDisabled, false);

  // Branch creation & deletion UX: discarding a newly created "new" draft branch AND deleting a saved branch thread
  let museThreads = [
    { id: 'main', title: 'J.A.R.V.I.S 主会话', is_main: true },
    { id: 'branch_alpha', title: '测试旁聊 Alpha' },
    { id: 'branch_beta', title: '测试旁聊 Beta', message_count: 1, unread_count: 1 },
  ];
  let museActiveTid = 'main';
  const museDeletedIds = [];
  const bPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await bPage.route('**/api/muse/config', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: true, embedded: true, label: 'J.A.R.V.I.S' }) }));
  await bPage.route('**/api/cloud-browser/config', (r) => r.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ enabled: true, url: 'https://browser.example.com', running: true }),
  }));
  await bPage.route('**/api/muse/state**', (r) => {
    museActiveTid = new URL(r.request().url()).searchParams.get('thread_id') || 'main';
    return r.fulfill({ json: {
      ok: true, account_ok: true, threads: museThreads, active_thread_id: museActiveTid,
      messages: museActiveTid === 'new' ? [] : [{ id: 'm_' + museActiveTid, thread_id: museActiveTid,
        role: 'assistant', content: '内容 ' + museActiveTid, created_at: 1796081200 }],
    } });
  });
  await bPage.route('**/api/muse/threads', (r) => {
    const thread = { id: 'new', title: '新话题', is_main: false, message_count: 0 };
    museThreads.push(thread);
    return r.fulfill({ json: { ok: true, thread } });
  });
  await bPage.route('**/api/muse/thread/*', (r) => {
    if (r.request().method() !== 'DELETE') return r.fallback();
    const tid = decodeURIComponent(new URL(r.request().url()).pathname.split('/').pop());
    museDeletedIds.push(tid);
    museThreads = museThreads.filter((t) => t.id !== tid);
    if (museActiveTid === tid) museActiveTid = 'main';
    return r.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        cloud_deleted: true,
        active_thread_id: museActiveTid,
        threads: museThreads,
        messages: [{ id: `m_${museActiveTid}`, role: 'assistant', content: `内容 ${museActiveTid}`, created_at: 1796081200 }],
      }),
    });
  });
  bPage.setDefaultTimeout(5000);
  await bPage.goto(`${origin}/#jarvis`);
  await bPage.waitForSelector('#jarvisWorkspace:not(.hidden)');
  await bPage.waitForSelector('#jarvisScopePill.has-other-unread');
  await bPage.press('#jarvisScopePill', 'Enter');
  await bPage.waitForSelector('#jarvisMenuThreadList [aria-current="true"]:focus');
  assert.equal(await bPage.locator('#jarvisMenuRemoveThread').isVisible(), false);
  await bPage.keyboard.press('Escape');
  assert.equal(await bPage.evaluate(() => document.activeElement.id), 'jarvisScopePill');

  // Create and discard an empty draft through the one topic picker.
  await bPage.click('#jarvisScopePill');
  await bPage.click('#jarvisNewThread');
  await bPage.waitForSelector('#jarvisScopePill[data-thread-id="new"]');
  await bPage.click('#jarvisScopePill');
  assert.equal(await bPage.locator('#jarvisMenuRemoveThread').isVisible(), true);
  assert.match(await bPage.locator('#jarvisMenuRemoveLabel').textContent(), /删除当前话题|Delete current topic/);
  await bPage.click('#jarvisMenuRemoveThread');
  await bPage.waitForSelector('#jarvisScopePill[data-thread-id="main"]');
  assert.match(await bPage.locator('#toastRegion').textContent(), /已删除话题/);

  // The active branch has a single delete action and retains inline confirmation.
  await bPage.click('#jarvisScopePill');
  await bPage.click('#jarvisMenuThreadList [data-thread-id="branch_alpha"] [aria-current]');
  await bPage.waitForFunction(() => document.querySelector('#jarvisTimeline').textContent.includes('内容 branch_alpha'));
  await bPage.click('#jarvisScopePill');
  assert.equal(await bPage.locator('#jarvisMenuThreadList [data-thread-id="branch_alpha"] .topic-remove').count(), 0);
  await bPage.click('#jarvisMenuRemoveThread');
  assert.equal(await bPage.locator('#jarvisMenuRemoveThread.is-armed').isVisible(), true);
  assert.deepEqual(museDeletedIds, ['new']);
  await bPage.click('#jarvisMenuRemoveThread');
  await bPage.waitForSelector('#jarvisScopePill[data-thread-id="main"]');
  assert.deepEqual(museDeletedIds, ['new', 'branch_alpha']);

  // Delete remaining branch directly from overflow menu thread list without switching away from main
  await bPage.click('#jarvisScopePill');
  await bPage.waitForSelector('#jarvisMenuThreadList .topic-remove');
  await bPage.click('#jarvisMenuThreadList .topic-remove');
  assert.equal(await bPage.locator('#jarvisMenuThreadList .topic-remove').evaluate((el) => el.classList.contains('is-armed')), true);
  await bPage.click('#jarvisMenuThreadList .topic-remove');
  await bPage.waitForFunction(() => document.querySelectorAll('#jarvisMenuThreadList .topic-remove').length === 0);
  assert.deepEqual(museDeletedIds, ['new', 'branch_alpha', 'branch_beta']);
  await bPage.close();
});
