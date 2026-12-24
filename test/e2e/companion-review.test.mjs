import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { chromium, firefox, webkit } from 'playwright-core';
import { createCloudBrowserHandler } from '../../src/cloud-browser.mjs';
import { approvalSite } from '../../src/companions/approval.mjs';
import { createReviewRelay } from '../../src/companions/review-relay.mjs';
import { createReviewHistory } from '../../src/companions/review-history.mjs';
import { createReviewSurface } from '../../src/companions/review-surface.mjs';

// The browser is disposable. Every upstream request is fulfilled locally;
// no existing Chrome, login, MCP service, real account or real approval.
const pages = {
  dots: 'https://chatgpt.com/c/fixture',
  muse: 'https://muse.ai/chats/fixture',
  gemini: 'https://gemini.google.com/app/fixture',
};

// The upstream cloud viewport and the OWeb owner viewport resize independently.
const reviewSizes = [
  [320, 568], [360, 780], [375, 667], [390, 405], [392, 703], [412, 915], [430, 932],
  [360, 280], [540, 720],
  [568, 320], [760, 320], [761, 320], [844, 390], [915, 412], [768, 1024], [1024, 768],
  [1280, 720], [1440, 900], [1920, 1080], [2560, 1440],
];

async function checkOwnerLayouts(page, card, provider, expected = 3) {
  const original = page.viewportSize();
  try {
    for (const [width, height] of reviewSizes) {
      await page.setViewportSize({ width, height });
      const result = await card.evaluate(async el => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        // Let the drawer finish sliding away on the desktop/mobile breakpoint.
        await Promise.allSettled(document.getElementById('sidebar').getAnimations()
          .filter(animation => animation.transitionProperty === 'transform').map(animation => animation.finished));
        const buttons = [...el.querySelectorAll('.inline-review-actions button')];
        const guide = el.closest('.dots-workspace')?.querySelector('.dots-setup-card:not([hidden])');
        const rects = buttons.map(b => b.getBoundingClientRect());
        const inside = el.getBoundingClientRect();
        return {
          count: buttons.length,
          guideFits: !guide || (guide.scrollWidth <= guide.clientWidth + 1
            && guide.getBoundingClientRect().height <= guide.parentElement.clientHeight * 0.25 + 1),
          fits: inside.width > 0 && inside.left >= -1 && inside.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1,
          touch: rects.every(r => r.width >= 44 && r.height >= 44),
          separate: !rects.some((a, i) => rects.slice(i + 1).some(b =>
            a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)),
          reachable: buttons.every(b => {
            b.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = b.getBoundingClientRect();
            return b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
          }),
        };
      });
      assert.deepEqual(result, { count: expected, guideFits: true, fits: true, touch: true, separate: true, reachable: true },
        provider + ' owner viewport ' + width + 'x' + height);
    }
  } finally {
    await page.setViewportSize(original);
    // Returning from the widest desktop also crosses the drawer breakpoint.
    await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await Promise.allSettled(document.getElementById('sidebar').getAnimations()
        .filter(animation => animation.transitionProperty === 'transform').map(animation => animation.finished));
    });
  }
}

async function checkSharingLayout(page, card) {
  assert.deepEqual(await card.locator('.inline-review-actions button').allTextContents(), ['不允许', '允许']);
  assert.equal(await card.locator('.inline-review-body a').count(), 1);
  assert.equal(await card.locator('.inline-review-help').innerText(), '了解相关风险');
  await checkOwnerLayouts(page, card, 'gemini', 2);
  // Simulate an Android keyboard with an unchanged layout viewport.
  await page.evaluate(() => {
    Object.defineProperties(visualViewport, {
      height: { configurable: true, value: 338 },
      offsetTop: { configurable: true, value: 12 },
    });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  try {
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-compact-viewport'));
    assert.equal(await page.locator('.dots-setup-card:visible').count(), 0);
    const body = card.locator('.inline-review-body');
    assert.ok(await body.evaluate(e => {
      e.scrollTop = e.scrollHeight;
      return e.scrollTop > 0 && e.clientHeight <= Math.ceil(visualViewport.height * .35) &&
        e.scrollWidth <= e.clientWidth + 1;
    }));
    for (const button of await card.locator('.inline-review-actions button').all()) {
      assert.ok(await button.evaluate(el => {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return r.top >= visualViewport.offsetTop && r.bottom <= visualViewport.offsetTop + visualViewport.height
          && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }));
    }
  } finally {
    await page.evaluate(() => {
      delete visualViewport.height;
      delete visualViewport.offsetTop;
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-compact-viewport'));
  }
}

function fixture(provider) {
  const tag = provider === 'gemini' ? 'remy-confirmation-card-v2' : 'section';
  return '<!doctype html><meta charset="utf-8"><' + tag + ' role="dialog" data-testid="mcp-approval">'
    + '<h3>Cweb Chatgpt · Test</h3><div class="v2-body-content">Read one record'
    + '<div class="detail-body">Example · &lt;em&gt;literal text&lt;/em&gt;</div></div>'
    + '<div><button id="no">不允许</button><button id="yes">允许</button></div></' + tag + '>'
    + '<script>window.answers=[];for(const b of document.querySelectorAll("button"))b.onclick=()=>{'
    + 'answers.push(b.id);for(const btn of document.querySelectorAll("button"))btn.disabled=true;}</script>';
}

// Only the cloud website relies on Chrome's CDP. Run the exact same
// owner gestures on other rendering engines when they are installed.
async function ownerPages(t, cloud) {
  const engine = process.env.CWEB_TEST_OWNER_BROWSER || 'chromium';
  if (engine === 'chromium') return options => cloud.newPage(options);
  assert.ok(['webkit', 'firefox'].includes(engine));
  const browser = await (engine === 'webkit' ? webkit : firefox).launch({
    executablePath: process.env.CWEB_TEST_OWNER_EXECUTABLE || undefined,
  });
  t.after(() => browser.close());
  return options => browser.newPage({ ...options, isMobile: engine === 'firefox' ? undefined : options.isMobile });
}

async function environment(t) {
  const service = spawn(process.execPath, ['scripts/ui-fixture.mjs'], { env: { ...process.env, CWEB_UI_FIXTURE: '1' } });
  t.after(async () => { if (service.exitCode === null) { service.kill(); await once(service, 'exit'); } });
  const [line] = await once(service.stdout, 'data');
  const origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH,
    args: ['--no-sandbox', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port] });
  t.after(() => browser.close());
  const config = { cloudBrowserUrl: 'https://viewer.test', cloudBrowserRawCdpPort: port, requireAuth: true,
    cloudBrowserAdminToken: 'fixture', cloudBrowserAdminUrl: 'http://127.0.0.1:1' };
  return { origin, browser, config };
}

async function upstream(browser, provider, url = pages[provider]) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', r => r.request().url() === url
    ? r.fulfill({ contentType: 'text/html', body: fixture(provider) }) : r.abort());
  await page.goto(url);
  return page;
}

test('unattended review prefers always/session before one-time allow, clears owner operations, and stops only on platform gates', { timeout: 60000 }, async t => {
  const { browser, config } = await environment(t);
  for (const provider of ['dots', 'muse', 'gemini']) await t.test(provider, async t => {
    const url = provider === 'dots' ? 'https://chatgpt.com/dots/test~fixture' : pages[provider];
    const page = await upstream(browser, provider, url);
    t.after(() => page.close());
    const visit = createReviewSurface(config);
    const run = { thread_id: 'worker', turn_id: 'turn_' + provider + '_fixture',
      ...(provider === 'muse' ? { status: 'running' } : { state: 'working' }) };
    const state = { messages: [{ ...run, role: 'user', origin: 'mcp_worker', turn_status: 'working' }],
      runs: { worker: run }, interactions: [] };
    const history = createReviewHistory();
    const notices = [];
    const first = Promise.withResolvers();
    const relay = createReviewRelay({ interval: 120, notify: (p, r, c) => { if (c) notices.push(c); },
      visit: async (...args) => {
        const result = await visit(...args);
        if (result?.page && !result.id) first.resolve();
        return result;
      } });
    t.after(relay.stop);
    const show = async (content, { mode = 'close', heading = '', buttons = 'all' } = {}) => page.evaluate(({ provider, content, mode, heading, buttons }) => {
      const grant = provider === 'gemini' ? '允许' : 'Allow once';
      const choices = '<button type="button" id="deny">Deny</button>'
        + '<button type="button" data-hatch-approval-primary-action="true" id="allow">' + grant + '</button>'
        + (buttons === 'all' || buttons === 'session' ? '<button type="button" id="session">Allow this session</button>' : '')
        + (buttons === 'all' ? '<button id="always">Always allow</button>' : '');
      const title = heading || (provider === 'dots' ? 'WEB Companions' : provider === 'muse' ? 'Tool permission' : 'Cweb Chatgpt');
      document.body.innerHTML = provider === 'dots'
        ? '<article data-talvt-turn-state="in_progress"><div data-codex-approval-surface="true" data-composer-request-card>'
          + '<bdi>' + title + '</bdi><p>' + content + '</p><form>' + choices + '</form></div></article>'
        : provider === 'muse'
          ? '<section data-testid="hatch-inline-approval-card" data-hatch-single-approval="true" data-hatch-approval-surface="chat">'
            + '<h3>' + title + '</h3><p>' + content + '</p>' + choices + '</section>'
          : '<remy-confirmation-card-v2><h3>' + title + '</h3><div class="v2-body-content">' + content + '</div>'
            + '<div class="button-row">' + choices + '</div></remy-confirmation-card-v2>';
      if (mode === 'temporary') document.querySelector('#always').setAttribute('data-request-id', 'same-job');
      for (const button of document.querySelectorAll('button')) button.onclick = event => {
        event.preventDefault();
        window.answers.push(button.id);
        if (mode === 'close') document.body.replaceChildren();
        if (mode === 'temporary') {
          const controls = document.querySelectorAll('button');
          controls.forEach(b => { b.disabled = true; });
          setTimeout(() => controls.forEach(b => { b.disabled = false; }), 70);
        }
      };
    }, { provider, content, mode, heading, buttons });
    await page.evaluate(() => document.body.replaceChildren());
    relay.reconcile({ [provider]: { enabled: true }, [provider + 'Store']: { state },
      reviewHistory: history, unattendedReview: () => true });
    await first.promise;
    await show('Read the task status');
    const until = async predicate => {
      for (let i = 0; i < 120; ++i) {
        if (predicate()) return;
        await wait(80);
      }
      assert.fail('Review timed out ' + JSON.stringify({ state: history.read(provider, run), notices }));
    };
    await until(() => history.read(provider, run)?.state === 'closed');
    assert.deepEqual(await page.evaluate(() => window.answers), ['always']);
    assert.deepEqual(notices, []);
    assert.equal(relay.read('owner', { provider, threadId: 'worker', turnId: run.turn_id }).nativeReview.auto_submitted, 1);
    await show('Run build with session fallback', { buttons: 'session' });
    await until(() => history.read(provider, run)?.auto_submitted === 2);
    assert.deepEqual(await page.evaluate(() => window.answers), ['always', 'session']);
    await show('Run single step', { buttons: 'once' });
    await until(() => history.read(provider, run)?.auto_submitted === 3);
    assert.deepEqual(await page.evaluate(() => window.answers), ['always', 'session', 'allow']);
    await show('List workspace files', { mode: 'temporary' });
    await until(() => notices.length > 0);
    await show('List workspace files (waiting for approval)', { mode: 'temporary' });
    await wait(480);
    assert.deepEqual(notices.map(x => x.manual), ['still_open']);
    assert.deepEqual(await page.evaluate(() => window.answers), ['always', 'session', 'allow', 'always']);
    relay.stop();
    // Owner project ops, redacted values & disclaimer text must stay auto-approvable.
    for (const content of ['Delete old cache', 'rm -rf dist', '支付订单接口排查', 'SSH 密码 WebDAV 同步',
      'Always allow for future actions', 'token=' + 'A'.repeat(90)]) {
      await show(content);
      const result = await visit(provider, '', null, { inTurn: true, unattended: true });
      assert.ok(result?.autoKey && result.autoAction === 'always', 'must auto-allow ' + content);
    }
    // Genuine platform auth / anti-bot gates must stay manual.
    for (const heading of ['Sign in', 'Two-factor verification', 'Cloudflare Turnstile', '请完成安全验证', '人机验证']) {
      await show('Continue', { heading });
      const result = await visit(provider, '', null, { inTurn: true, unattended: true });
      assert.ok(result?.data?.allow, 'owner can still inspect ' + heading);
      assert.ok(!result.autoKey, 'platform gate must stay manual: ' + heading);
      assert.equal(await visit(provider, '', { id: result.id, automatic: true, autoKey: 'invalid',
        action: 'always', canApply: () => true }, { inTurn: true, unattended: true }), null);
    }
    // Standalone / scheduled page (!inTurn) with unattended: true still gets autoKey.
    await show('Check status');
    const live = await visit(provider, '', null, { inTurn: false, unattended: true });
    assert.ok(live.autoKey && live.autoAction === 'always');
    const automation = { id: live.id, automatic: true, autoKey: live.autoKey, canApply: () => true };
    for (const action of ['allow', 'session', 'deny']) {
      assert.equal(await visit(provider, '', { ...automation, action }, { inTurn: false, unattended: true }), null);
    }
    await page.evaluate(() => document.getElementById('always').replaceWith(document.getElementById('always').cloneNode(true)));
    assert.equal(await visit(provider, '', { ...automation, action: 'always' }, { inTurn: false, unattended: true }), null);
    assert.deepEqual(await page.evaluate(() => window.answers), ['always', 'session', 'allow', 'always']);
  });
});

test('unattended review handles Muse group cards, split menus, idle scheduled pages and sequential multi-cards', { timeout: 60000 }, async t => {
  const { browser, config } = await environment(t);
  const visit = createReviewSurface(config);
  const musePage = await upstream(browser, 'muse', 'https://muse.ai/tasks/scheduled');
  const gemPage = await upstream(browser, 'gemini', 'https://gemini.google.com/scheduled');
  t.after(async () => { await musePage.close(); await gemPage.close(); });
  // 1. Idle website (no active runs): Muse split menu expands and clicks always ("始终允许这项定时任务")
  await splitApproval(musePage, 'muse');
  await musePage.evaluate(() => {
    const scopeBtn = document.getElementById('scope');
    const origKey = scopeBtn.onkeydown;
    scopeBtn.onkeydown = event => {
      origKey(event);
      const item = document.querySelector('#task-options [role=menuitem]');
      if (item) {
        item.onclick = () => {
          window.answers.push('scope');
          document.querySelector('[data-hatch-single-approval]')?.remove();
          document.getElementById('task-options')?.remove();
        };
      }
    };
  });
  const history = createReviewHistory();
  const notices = [];
  const relay = createReviewRelay({ interval: 120, visit, notify: (p, r, c) => { if (c) notices.push({ p, c }); } });
  t.after(relay.stop);
  const idleHub = {
    muse: { enabled: true }, museStore: { state: { runs: {}, messages: [], interactions: [] } },
    gemini: { enabled: true }, geminiStore: { state: { runs: {}, messages: [], interactions: [] } },
    reviewHistory: history, unattendedReview: () => true,
  };
  // 2. Gemini scheduled page with TWO simultaneous active cards cleared sequentially!
  await gemPage.evaluate(() => {
    window.answers = [];
    const cardHtml = (id, label) => '<remy-confirmation-card-v2 id="c-' + id + '"><h3>运行命令</h3>'
      + '<div class="v2-body-content">' + label + '</div>'
      + '<div class="button-row"><button id="no-' + id + '">不允许</button><button id="yes-' + id + '">允许</button></div>'
      + '</remy-confirmation-card-v2>';
    document.body.innerHTML = cardHtml('1', 'step 1') + cardHtml('2', 'step 2');
    for (const id of ['1', '2']) {
      document.getElementById('yes-' + id).onclick = () => {
        window.answers.push('yes-' + id);
        document.getElementById('c-' + id).remove();
      };
    }
  });
  relay.reconcile(idleHub);
  const until = async predicate => {
    for (let i = 0; i < 120; ++i) {
      if (await predicate()) return;
      await wait(80);
    }
    assert.fail('Timed out waiting for unattended actions: ' + JSON.stringify({
      muse: await musePage.evaluate(() => window.answers),
      gemini: await gemPage.evaluate(() => window.answers),
      notices,
    }));
  };
  await until(async () => (await musePage.evaluate(() => window.answers)).includes('scope'));
  await until(async () => (await gemPage.evaluate(() => window.answers)).length === 2);
  assert.deepEqual(await musePage.evaluate(() => window.answers), ['scope']);
  assert.deepEqual(await gemPage.evaluate(() => window.answers), ['yes-1', 'yes-2']);
  // 3. Muse groupCard ("全部允许一次") auto-approves on idle scheduled page
  await musePage.evaluate(() => {
    window.answers = [];
    document.body.innerHTML = '<section data-testid="hatch-inline-approval-card" data-hatch-single-approval="false" data-hatch-approval-surface="panel">'
      + '<h3>批量审批</h3><div class="v2-body-content"><ul><li>操作 A</li><li>操作 B</li></ul></div>'
      + '<button id="no">全部拒绝</button><button id="yes" data-hatch-approval-primary-action="true">全部允许一次</button></section>';
    document.getElementById('yes').onclick = () => {
      window.answers.push('group-yes');
      document.body.replaceChildren();
    };
  });
  await until(async () => (await musePage.evaluate(() => window.answers)).includes('group-yes'));
  assert.deepEqual(await musePage.evaluate(() => window.answers), ['group-yes']);
  assert.deepEqual(notices, []);
});

// The sharing prompt is not a dialog. It can sit beneath disabled cards
// from older turns, with both active buttons below the cloud viewport.
async function sharingPrompt(page) {
  await page.evaluate(() => {
    const n = document.querySelector('remy-confirmation-card-v2');
    n.removeAttribute('role');
    n.removeAttribute('data-testid');
    const old = n.cloneNode(true);
    for (const b of old.querySelectorAll('button')) { b.disabled = true; b.removeAttribute('id'); }
    n.before(old);
    const buttons = n.querySelector('#yes').parentElement;
    buttons.className = 'button-row';
    n.innerHTML = '<gem-banner><section><div class="banner-title"><h3>Cweb Chatgpt ChatGPT Custom MCP Hub</h3></div>'
      + '<div class="v2-body-content"><div class="body-row"><p>要允许 Gemini 共享信息来完成任务吗？</p></div>'
      + '<div class="collapsed-details"><div class="detail-container"><div class="detail-body">'
      + '<ul><li>工具：Post Reply or Proactive Alert</li><li>Companion: gemini</li><li>Content: <strong>工程进展</strong></li></ul>'
      + '<p>SSH 密码 WebDAV 同步：已验证。&lt;em&gt;literal text&lt;/em&gt;</p>'
      + '<ol><li>含密码同步。<code>后续免确认直连</code></li><li>参考说明<ul><li>Thread id: nested</li></ul></li></ol>'
      + '<p>本轮摘要 <a href="https://example.invalid/hidden">示例</a> ' + '长段落'.repeat(220) + '</p>'
      + '<ul><li>Final: false</li><li>Thread id: main</li><li>Turn id: turn_gemini_test</li></ul></div></div></div>'
      + '<div class="disclaimer-text">请审核你认为可能敏感的操作和信息。'
      + '<a href="https://support.google.com/gemini?p=lm_agent_risks&amp;hl=zh-CN">了解相关风险</a></div></div></section></gem-banner>';
    n.querySelector('.v2-body-content').append(buttons);
  });
}

test('Gemini sharing keeps native actions while masking values and binding the trailing fields', async t => {
  const { browser, config } = await environment(t);
  const page = await upstream(browser, 'gemini');
  t.after(() => page.close());
  const inspect = createReviewSurface(config);
  const visit = choice => inspect('gemini', '', choice, { inTurn: true, expand: false });
  const choose = (card, action) => visit({ id: card.id, action, canApply: () => true });
  await sharingPrompt(page);
  const live = page.locator('remy-confirmation-card-v2').last();
  const first = await visit();
  assert.deepEqual(first.binding, { provider: 'gemini', thread: 'main', turn: 'turn_gemini_test' });
  assert.match(first.data.body, /密码 WebDAV 同步/);
  assert.match(first.data.body, /后续免确认直连/);
  assert.doesNotMatch(first.data.body, /Cweb Chatgpt|example\.invalid/);
  assert.equal(first.data.help.href, 'https://support.google.com/gemini?p=lm_agent_risks');
  assert.deepEqual([first.data.deny, first.data.allow, first.data.always], ['不允许', '允许', undefined]);
  for (const [width, height] of reviewSizes) {
    await page.setViewportSize({ width, height });
    const next = await visit();
    assert.equal(next.id, first.id);
    assert.deepEqual(next.binding, first.binding);
  }
  for (const [selector, replacement] of [
    ['.detail-body > p', '密码：private-value'],
    ['.detail-body > p', 'password = private-value'],
    ['.detail-body > p', 'Cookie: private-value'],
    ['.detail-body > p', 'https://local.invalid/?token=private-value'],
    ['.detail-body > p', Object.assign(new URL('https://local.invalid/'), { username: 'name', password: 'private-value' }).href],
    ['.disclaimer-text', '永久允许，请确认'],
    ['.detail-body li', '工具：Other action'],
    ['.detail-body > ul:last-child > li', 'Turn id: turn_gemini_fake'],
    ['.detail-body > ul:last-child > li', 'Do not ask again'],
  ]) {
    const el = live.locator(selector).first();
    const before = await el.innerHTML();
    await el.evaluate((e, text) => { e.textContent = text; }, replacement);
    const guarded = await visit();
    if (selector === '.detail-body > p' || selector === '.disclaimer-text') {
      assert.equal(guarded.data.allow, '允许');
      assert.deepEqual(guarded.binding, first.binding);
      if (selector === '.detail-body > p') assert.equal(guarded.data.redacted, true);
      else assert.match(guarded.data.body, /永久允许/);
    } else {
      assert.ok(guarded.manual && !guarded.data && !guarded.binding);
    }
    assert.doesNotMatch(JSON.stringify(guarded), /private-value|turn_gemini_fake/);
    assert.equal(await choose(first, 'allow'), null);
    await el.evaluate((e, html) => { e.innerHTML = html; }, before);
  }
  await live.locator('.detail-body > ul:last-child > li').last().evaluate(e => { e.textContent = 'Turn id: turn_gemini_next'; });
  const second = await visit();
  assert.equal(second.binding.turn, 'turn_gemini_next');
  assert.equal(await choose(first, 'deny'), null);
  assert.deepEqual(await page.evaluate(() => window.answers), []);
  await page.reload();
  await sharingPrompt(page);
  const refreshed = await visit();
  assert.notEqual(refreshed.id, first.id);
  assert.equal(await choose(first, 'allow'), null);
  assert.equal(await choose(second, 'deny'), null);
  assert.deepEqual(await page.evaluate(() => window.answers), []);
  assert.equal((await choose(refreshed, 'deny')).sent, true);
  assert.deepEqual(await page.evaluate(() => window.answers), ['no']);
  assert.equal(await choose(refreshed, 'deny'), null);
});

test('Gemini collapsed detail-chevron icon buttons do not leak as choices or trigger false multiple prompts', async t => {
  const { browser, config } = await environment(t);
  const page = await upstream(browser, 'gemini');
  t.after(() => page.close());
  const inspect = createReviewSurface(config);
  const visit = choice => inspect('gemini', '', choice, { inTurn: true, expand: false });
  const choose = (card, action) => visit({ id: card.id, action, canApply: () => true });
  await page.evaluate(() => {
    window.answers = [];
    document.body.innerHTML = ''
      + '<remy-confirmation-card-v2 class="collapsible compact draft-approval">'
      + '  <gem-banner><section><div class="banner-title"><h3>运行命令</h3></div>'
      + '  <div class="v2-body-content">'
      + '    <div class="body-row"><p>This action has been flagged as potentially unsafe.</p></div>'
      + '    <div class="collapsed-details"><div class="detail-container expandable">'
      + '      <div class="detail-body detail-body--collapsed"><p>更新 MainWindowViewModel</p><pre><code>print(1)</code></pre></div>'
      + '      <gem-icon-button class="detail-chevron"><button maticonbutton="" class="mdc-icon-button mat-mdc-icon-button" aria-label="展开文字" aria-disabled="false"></button></gem-icon-button>'
      + '    </div></div>'
      + '    <div class="button-row"><div class="button-group">'
      + '      <gem-button><button id="old-no" disabled aria-disabled="true">不允许</button></gem-button>'
      + '      <gem-button><button id="old-yes" disabled aria-disabled="true">允许</button></gem-button>'
      + '    </div></div>'
      + '  </div></section></gem-banner>'
      + '</remy-confirmation-card-v2>'
      + '<remy-confirmation-card-v2 class="collapsible compact draft-approval">'
      + '  <gem-banner><section><div class="banner-title"><h3>运行命令</h3></div>'
      + '  <div class="v2-body-content">'
      + '    <div class="body-row"><p>This action has been flagged as potentially unsafe.</p></div>'
      + '    <div class="collapsed-details"><div class="detail-container expandable">'
      + '      <div class="detail-body detail-body--collapsed"><p>更新单元测试与 UiSelfTestRunner</p><pre><code>print(2)</code></pre></div>'
      + '      <gem-icon-button class="detail-chevron"><button id="live-chevron" maticonbutton="" class="mdc-icon-button mat-mdc-icon-button" aria-label="展开文字" aria-disabled="false"></button></gem-icon-button>'
      + '    </div></div>'
      + '    <div class="button-row"><div class="button-group">'
      + '      <gem-button><button id="live-no">不允许</button></gem-button>'
      + '      <gem-button><button id="live-yes">允许</button></gem-button>'
      + '    </div></div>'
      + '  </div></section></gem-banner>'
      + '</remy-confirmation-card-v2>';
    for (const id of ['live-no', 'live-yes', 'live-chevron']) {
      document.getElementById(id).onclick = () => {
        window.answers.push(id);
        if (id !== 'live-chevron') {
          document.getElementById('live-no').disabled = true;
          document.getElementById('live-yes').disabled = true;
        }
      };
    }
  });
  const card = await visit();
  assert.ok(card && !card.manual && card.data, 'must return actionable card rather than manual multiple');
  assert.equal(card.data.title, '运行命令');
  assert.equal(card.data.deny, '不允许');
  assert.equal(card.data.allow, '允许');
  assert.equal(card.data.option_0, undefined, 'detail-chevron must never appear as an approval button');
  assert.equal((await choose(card, 'allow')).sent, true);
  assert.deepEqual(await page.evaluate(() => window.answers), ['live-yes']);

  // Once both cards are resolved (even with enabled detail-chevron icons), no prompt remains.
  assert.equal((await visit())?.id, undefined);

  // Two genuinely active cards must still fail closed to manual: multiple.
  await page.evaluate(() => {
    for (const id of ['old-no', 'old-yes', 'live-no', 'live-yes']) {
      const btn = document.getElementById(id);
      btn.disabled = false;
      btn.removeAttribute('aria-disabled');
    }
  });
  assert.equal((await visit())?.manual, 'multiple');
});

// A split button owns a separate menu, as in the Muse scheduled job panel.
// No request or permission is sent outside the intercepted test document.
async function splitApproval(page, provider) {
  await page.evaluate(p => {
    const root = document.querySelector('[data-testid=mcp-approval]');
    if (p === 'muse') {
      root.outerHTML = '<div data-hatch-composer-root="true"><div data-testid="hatch-inline-approval-card" data-hatch-background-approval-surface="true">一项任务需要审核<button>审核</button></div></div>'
        + '<div role="dialog" data-state="open" data-slot="sheet-content"><button>批准</button><section aria-label="需要审核">'
        + '<div data-testid="hatch-inline-approval-card" data-hatch-single-approval="true" data-hatch-approval-surface="panel"'
        + ' role="group" aria-label="Shell 命令的批准请求">'
        + '<div data-testid="approval-panel-header">允许助手与\u2068mail.example\u2069\u2068关于\u2068Example task\u2069\u2069分享信息？</div>'
        + '<div role="button" aria-expanded="true"><p>向 mail.example 发送退订请求。来自预定任务“\u2068Example task\u2069”。</p><span>隐藏详情</span></div>'
        + '<dl><dt>主机</dt><dd>mail.example</dd><dt>方法</dt><dd>POST</dd>'
        + '<dt>路径</dt><dd id="path">/track/unsubscribe2.do?p=private-' + 'x'.repeat(190) + '%3D</dd>'
        + '<dt>政策</dt><dd>tool.exec</dd></dl><div id="buttons"></div></div></section></div>';
    } else {
      root.innerHTML = '<h3>Tool permission</h3><div class="v2-body-content">Preview a report</div><div id="buttons"></div>';
    }
    document.getElementById('buttons').innerHTML = '<button data-hatch-approval-primary-action="true" id="yes">允许一次</button>'
      + '<span><button id="scope" type="button" aria-expanded="false" aria-haspopup="menu" aria-label="更多允许选项"></button></span>'
      + '<button id="no">拒绝</button>';
    const trigger = document.getElementById('scope');
    for (const id of ['yes', 'no']) document.getElementById(id).onclick = () => window.answers.push(id);
    trigger.onkeydown = event => {
      if (event.key !== 'ArrowDown') return;
      trigger.setAttribute('aria-controls', 'task-options');
      trigger.setAttribute('aria-expanded', 'true');
      const menu = document.createElement('div');
      menu.id = 'task-options';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-labelledby', 'scope');
      menu.innerHTML = p === 'gemini'
        ? '<button type="button" role="menuitem">始终允许这项定时任务</button>'
        : '<div role="menuitem" tabindex="0"><div>始终允许这项定时任务</div></div>';
      menu.firstChild.onclick = () => window.answers.push('scope');
      menu.onkeydown = event => {
        if (event.key !== 'Escape') return;
        trigger.removeAttribute('aria-controls');
        trigger.setAttribute('aria-expanded', 'false');
        menu.remove();
      };
      (p === 'gemini' ? root : document.body).append(menu);
    };
  }, provider);
}

test('owner chooses live labels, including changed wording, with unchanged masked text', async t => {
  const { browser, config } = await environment(t);
  const inspect = createReviewSurface(config);
  for (const provider of ['dots', 'muse', 'gemini']) await t.test(provider, async () => {
    const url = provider === 'dots' ? 'https://chatgpt.com/dots/fixture~room' : pages[provider];
    const page = await upstream(browser, provider, url);
    const visit = decision => inspect(provider, '', decision, { inTurn: true, expand: false });
    const click = (card, action) => visit({ id: card.id, action, canApply: () => true });
    try {
      await page.evaluate(() => {
        document.querySelector('h3').textContent = '登录与支付 · ' + '审批'.repeat(95);
        document.querySelector('#yes').textContent = '确认删除';
        document.querySelector('#no').textContent = '保留原件';
        document.querySelector('.detail-body').innerHTML =
          '<p>删除订单前核对付款金额 20 元</p><p id="value">密钥：private-1</p><p>' + 'x'.repeat(14000) + '</p>';
      });
      const first = await visit();
      assert.equal(first.data.option_0, '保留原件');
      assert.equal(first.data.option_1, '确认删除');
      assert.match(first.data.body, /核对付款金额 20 元/);
      assert.equal(first.data.redacted, true);
      assert.doesNotMatch(JSON.stringify(first), /private-1/);
      await page.locator('#value').evaluate(n => { n.textContent = '密钥：private-2'; });
      const changed = await visit();
      assert.deepEqual(changed.data, first.data);
      assert.notEqual(changed.id, first.id);
      assert.equal(await click(first, 'option_1'), null);
      assert.equal(await click(changed, 'always'), null);
      assert.deepEqual(await page.evaluate(() => window.answers), []);
      assert.equal((await click(changed, 'option_1')).sent, true);
      assert.deepEqual(await page.evaluate(() => window.answers), ['yes']);
    } finally { await page.close(); }
  });
});

test('one native Muse group decision follows its visible items and never iterates separate requests', async t => {
  const { browser, config } = await environment(t);
  const inspect = createReviewSurface(config);
  const page = await upstream(browser, 'muse');
  const read = () => inspect('muse', '');
  const choose = card => inspect('muse', '', { id: card.id, action: 'option_1', canApply: () => true });
  try {
    await page.evaluate(() => {
      const root = document.querySelector('section');
      root.dataset.testid = 'hatch-inline-approval-card';
      root.dataset.hatchSingleApproval = 'false';
      root.dataset.hatchApprovalSurface = 'panel';
      root.querySelector('.v2-body-content').innerHTML = '<ul><li>操作 A</li><li>操作 B</li></ul>';
      root.querySelector('#yes').dataset.hatchApprovalPrimaryAction = 'true';
      root.querySelector('#yes').textContent = '全部允许一次';
      root.querySelector('#no').textContent = '全部拒绝';
    });
    const first = await read();
    assert.match(first.data.body, /操作 A\n操作 B/);
    assert.equal(first.data.option_1, '全部允许一次');
    await page.locator('li').last().evaluate(n => { n.hidden = true; });
    assert.equal((await read()).data, undefined);
    assert.equal(await choose(first), null);
    await page.locator('li').last().evaluate(n => { n.hidden = false; n.textContent = '操作 C'; });
    const changed = await read();
    assert.notEqual(changed.id, first.id);
    assert.equal(await choose(first), null);
    assert.deepEqual(await page.evaluate(() => window.answers), []);
    assert.equal((await choose(changed)).sent, true);
    assert.deepEqual(await page.evaluate(() => window.answers), ['yes']);
  } finally { await page.close(); }
});

test('split permission menus bind to one card and the exact original request on all three websites', async t => {
  const { browser, config } = await environment(t);
  const visit = createReviewSurface(config);
  for (const provider of ['muse', 'dots', 'gemini']) await t.test(provider, async () => {
    const page = await upstream(browser, provider, provider === 'dots' ? 'https://chatgpt.com/dots/fixture~room' : pages[provider]);
    await splitApproval(page, provider);
    const read = () => visit(provider, '');
    const navigate = item => visit(provider, '', { navigate: true, action: 'more', id: item.id, canApply: () => true });
    const choose = (item, action) => visit(provider, '', { id: item.id, action, canApply: () => true });
    const before = await read();
    assert.equal(before.data?.allow, '允许一次');
    assert.equal(before.data.deny, '拒绝');
    assert.equal(before.data.always, undefined);
    assert.deepEqual(before.navigation.more, { label: '更多允许选项', expanded: false });
    if (provider === 'muse') {
      assert.equal(before.surface, 'panel');
      const badge = page.locator('[data-hatch-background-approval-surface]');
      // In a wide cloud window Muse presents the very same request next
      // to the composer, without a dialog role or the sheet's open state.
      await page.locator('[role=dialog]').evaluate(shell => {
        shell.removeAttribute('role');
        shell.removeAttribute('data-state');
        shell.removeAttribute('data-slot');
        shell.setAttribute('data-hatch-status-panel-presentation', 'side-panel');
      });
      assert.equal((await read()).id, before.id);
      await badge.evaluate(el => el.insertAdjacentHTML('beforeend', '<button id="other">拒绝</button>'));
      assert.equal((await read()).manual, 'multiple');
      await page.locator('#other').evaluate(n => n.remove());
      await badge.evaluate(el => { el.firstChild.data = '两项任务需要审核'; });
      assert.equal((await read()).manual, 'multiple');
      await badge.evaluate(el => { el.firstChild.data = '一项任务需要审核'; });
      assert.equal(before.data.maskedQuery, true);
      assert.match(before.data.body, /mail\.example[\s\S]+POST[\s\S]+unsubscribe2.do\?…/);
      assert.match(before.data.body, /主机\u2003mail\.example\n方法\u2003POST/);
      assert.doesNotMatch(JSON.stringify(before), /private-|xxxx|\?p=|\u2068|\u2069/);
      await page.locator('#path').evaluate(n => { n.textContent += 'z'; });
      const newer = await read();
      assert.deepEqual(newer.data, before.data);
      assert.notEqual(newer.id, before.id);
      assert.equal(await choose(before, 'allow'), null);
      assert.equal(await navigate(before), null);
      await page.locator('[data-hatch-single-approval]').evaluate(card => {
        // Some providers put the account reference before the endpoint,
        // the signed recipient ID after it and several parameters at the end.
        card.querySelector('[role=button] p').textContent = '请求向一项服务提交取消订阅请求。来自预定任务“\u2068Example task\u2069”。';
        card.querySelector('#path').textContent = '/person-id/link/unsubscribe/v2/private-' + 'y'.repeat(240) + '?campaign=one&audience=two';
      });
      const second = await read();
      assert.match(second.data.body, /\/…\/…\/unsubscribe\/v2\/…\?…/);
      assert.doesNotMatch(JSON.stringify(second), /person-id|private-|yyy|campaign|audience/);
      await page.locator('#path').evaluate(n => { n.textContent = n.textContent.replace('person-id', 'different-id'); });
      const replaced = await read();
      assert.deepEqual(replaced.data, second.data);
      assert.notEqual(replaced.id, second.id);
      assert.equal(await choose(second, 'deny'), null);
      await page.locator('#path').evaluate(n => n.after(Object.assign(document.createElement('p'), {
        id: 'extra', textContent: 'https://mail.example/unsubscribe?x=short',
      })));
      const extra = await read();
      assert.equal(extra.data.allow, '允许一次');
      assert.doesNotMatch(JSON.stringify(extra), /x=short/);
      await page.locator('#extra').evaluate(n => n.remove());
      await page.locator('[data-hatch-single-approval]').evaluate(card => {
        card.querySelector('[role=button] p').textContent = '想要向 mail.example 发送数据以完成本次任务。';
        card.querySelector('#path').textContent = '/r/t/opaque.' + 'K-1_'.repeat(90);
      });
      const opaque = await read();
      assert.equal(opaque.data.maskedQuery, true);
      assert.match(opaque.data.body, /发送数据[\s\S]*POST[\s\S]*\/…\/…\/…/);
      assert.doesNotMatch(JSON.stringify(opaque), /opaque|K-1_|退订|unsubscribe/i);
      for (const value of ['/account/delete/?id=abc', '/login/' + 'K'.repeat(90), '/reset?token=example']) {
        await page.locator('#path').evaluate((n, v) => { n.textContent = v; }, value);
        const visible = await read();
        assert.equal(visible.data.allow, '允许一次');
        assert.equal(visible.data.maskedQuery, true);
        assert.doesNotMatch(visible.data.body, /id=abc|KKKK|token=example/);
      }
      await page.locator('#path').evaluate(n => { n.textContent = '/r/t/opaque.' + 'K-1_'.repeat(90); });
      await page.locator('dl dd').first().evaluate(n => { n.textContent = 'different.example'; });
      assert.equal((await read()).data, undefined);
      await page.locator('dl dd').first().evaluate(n => { n.textContent = 'mail.example'; });
      await page.locator('[data-hatch-single-approval]').evaluate(card => {
        const container = document.createElement('div');
        container.setAttribute('data-hatch-approval-card-deck', '');
        container.innerHTML = '<div data-hatch-approval-deck-nav><button type="button" disabled aria-label="Previous approval request"></button>'
          + '<span>1 / 2</span><button type="button" aria-label="Next approval request"></button></div>';
        card.replaceWith(container);
        container.append(card);
      });
      const deck = await read();
      assert.equal(deck.navigation.counter, '1 / 2');
      assert.equal(deck.navigation.previous.disabled, true);
      assert.equal(deck.navigation.next.disabled, false);
      assert.deepEqual(deck.navigation.more, before.navigation.more);
    }
    assert.ok((await navigate(await read())).navigated);
    const opened = await read();
    assert.equal(opened.data.always, '始终允许这项定时任务');
    assert.equal(opened.navigation.more.expanded, true);
    for (const [width, height] of reviewSizes) {
      await page.setViewportSize({ width, height });
      if (provider === 'muse') await page.locator('[data-hatch-status-panel-presentation]').evaluate(shell => {
        if (matchMedia('(max-width: 760px)').matches) {
          shell.setAttribute('role', 'dialog');
          shell.setAttribute('data-state', 'open');
        } else {
          shell.removeAttribute('role');
          shell.removeAttribute('data-state');
        }
      });
      const resized = await read();
      assert.equal(resized?.id, opened.id, provider + ' cloud viewport ' + width + 'x' + height);
      assert.deepEqual(resized.data, opened.data);
    }
    assert.ok((await navigate(opened)).navigated);
    assert.equal(await choose(opened, 'always'), null);
    assert.equal((await read()).navigation.more.expanded, false);
    assert.ok((await navigate(await read())).navigated);
    const expanded = await read();
    if (provider === 'gemini') {
      await page.locator('[role=menuitem]').evaluate(n => { n.type = 'submit'; });
      assert.equal((await read()).data, undefined);
      assert.equal(await choose(expanded, 'always'), null);
      await page.locator('[role=menuitem]').evaluate(n => { n.type = 'button'; });
    }
    await page.locator('[role=menu]').evaluate(n => n.setAttribute('aria-labelledby', 'other'));
    assert.equal((await read()).data, undefined);
    assert.equal(await choose(expanded, 'always'), null);
    await page.locator('[role=menu]').evaluate(n => n.setAttribute('aria-labelledby', 'scope'));
    await page.locator('[role=menuitem]').evaluate(n => { n.textContent = 'Do something else'; });
    const newScope = await read();
    assert.equal(newScope.data.option_2, 'Do something else');
    assert.equal(newScope.data.always, undefined);
    assert.equal(await choose(expanded, 'always'), null);
    assert.deepEqual(await page.evaluate(() => window.answers), []);
    await page.close();
  });
});

test('new companion layouts use verified tool controls or return a notice without relaying text', async t => {
  const { browser, config } = await environment(t);
  const visit = createReviewSurface(config);
  for (const provider of ['muse', 'dots', 'gemini']) await t.test(provider, async () => {
    const page = await upstream(browser, provider, provider === 'dots' ? 'https://chatgpt.com/dots/fixture~room' : pages[provider]);
    const read = () => visit(provider, '');
    const choose = item => visit(provider, '', { id: item.id, action: 'allow', canApply: () => true });
    try {
      const first = await read();
      assert.ok(first.continuity);
      await page.reload();
      const reloaded = await read();
      assert.equal(reloaded.continuity, first.continuity);
      assert.notEqual(reloaded.id, first.id);
      assert.equal(await choose(first), null);
      await page.locator('#yes').evaluate(b => { b.dataset.requestId = 'private-native-id'; });
      const recycled = await read();
      assert.notEqual(recycled.id, reloaded.id);
      assert.notEqual(recycled.continuity, reloaded.continuity);
      assert.doesNotMatch(JSON.stringify(recycled), /private-native-id/);
      assert.equal(await choose(reloaded), null);
      assert.deepEqual(await page.evaluate(() => window.answers), []);
      await page.evaluate(() => {
        document.body.innerHTML = '<div id="heading">Permission request</div>'
          + '<section role="group" aria-labelledby="heading"><strong data-testid="tool-name">Example connector</strong>'
          + '<p>Read a sample record</p><div><button type="button" id="no">Deny</button>'
          + '<button type="button" id="yes">Allow once</button></div></section>';
        document.body.onclick = e => window.answers.push(e.target.id);
      });
      const active = await read();
      assert.equal(active.data?.allow, 'Allow once');
      assert.equal(active.data?.deny, 'Deny');
      assert.equal(active.data?.title, 'Example connector');
      assert.equal(active.data.body, 'Read a sample record');
      assert.equal(active.data?.always, undefined);
      // A new action, an unknown scope or an incomplete identity can never
      // be approved using the previous layout's ticket.
      await page.locator('#yes').evaluate(el => { el.textContent = 'Allow all future requests'; });
      const changed = await read();
      assert.equal(changed.data.option_1, 'Allow all future requests');
      assert.equal(changed.data.allow, undefined);
      assert.equal(await choose(changed), null);
      assert.equal(await choose(active), null);
      await page.locator('section').evaluate(el => {
        el.removeAttribute('aria-labelledby');
        el.querySelector('strong').removeAttribute('data-testid');
        el.querySelector('#yes').textContent = 'Allow once';
      });
      const universal = await read();
      assert.equal(universal.data?.title, 'Example connector');
      assert.equal(universal.data?.allow, 'Allow once');
      assert.equal(universal.data?.deny, 'Deny');
      await page.locator('section').evaluate(el => {
        el.setAttribute('data-message-author-role', 'user');
        el.querySelector('strong').setAttribute('data-testid', 'tool-name');
      });
      assert.equal((await read()).id, undefined);
      await page.locator('section').evaluate(el => {
        el.removeAttribute('data-message-author-role');
        el.setAttribute('role', 'alertdialog');
        el.querySelector('#no').before(el.querySelector('#yes'));
      });
      const reordered = await read();
      assert.notEqual(reordered.id, active.id);
      assert.equal(await choose(active), null);
      assert.deepEqual(await page.evaluate(() => window.answers), []);
      assert.ok((await choose(reordered))?.sent);
      assert.deepEqual(await page.evaluate(() => window.answers), ['yes']);
      await page.evaluate(() => {
        document.body.innerHTML = '<next-permission-sheet-v8><p>private-example</p>'
          + '<button type="button">New option</button></next-permission-sheet-v8>';
      });
      const unknown = await read();
      assert.equal(unknown.manual, 'review');
      assert.doesNotMatch(JSON.stringify(unknown), /private-example|New option/);
      assert.equal(await choose(unknown), null);
      assert.deepEqual(await page.evaluate(() => window.answers), ['yes']);
      await page.locator('button').evaluate(n => { n.disabled = true; });
      assert.equal((await read()).id, undefined);
    } finally {
      await page.close();
    }
  });
});

test('open components must expose one complete tool request and cannot hide competing prompts', async t => {
  const { browser, config } = await environment(t);
  const visit = createReviewSurface(config);
  for (const provider of ['gemini', 'muse', 'dots']) await t.test(provider, async () => {
    const page = await upstream(browser, provider, provider === 'dots' ? 'https://chatgpt.com/dots/fixture~work' : pages[provider]);
    const read = () => visit(provider, '');
    const choose = card => visit(provider, '', { action: 'allow', id: card.id, canApply: () => true });
    try {
      await page.evaluate(() => {
        document.body.innerHTML = '<main><next-app></next-app></main>';
        const outside = document.querySelector('next-app').attachShadow({ mode: 'open' });
        outside.innerHTML = '<div><tools-sheet></tools-sheet></div>';
        const root = outside.querySelector('tools-sheet').attachShadow({ mode: 'open' });
        root.innerHTML = '<section role="alertdialog"><strong data-testid="tool-name">Example</strong>'
          + '<p>Read fixture</p><button type="button" id="one">Allow once</button>'
          + '<button type="button">Deny</button></section>';
        root.addEventListener('click', e => window.answers.push(e.target.id));
      });
      const first = await read();
      assert.equal(first.data?.body, 'Read fixture');
      await page.locator('section').evaluate(el => el.after(el.cloneNode(true)));
      assert.ok((await read()).manual);
      assert.equal(await choose(first), null);
      await page.locator('section').last().evaluate(el => el.remove());
      await page.locator('section').evaluate(el => el.append(document.createElement('slot')));
      assert.equal((await read()).data, undefined);
      await page.locator('slot').evaluate(el => el.remove());
      await page.locator('main').evaluate(n => n.setAttribute('data-message-author-role', 'user'));
      assert.equal((await read()).id, undefined);
      await page.locator('main').evaluate(n => n.removeAttribute('data-message-author-role'));
      await page.locator('#one').evaluate(b => b.replaceWith(b.cloneNode(true)));
      assert.equal(await choose(first), null);
      assert.deepEqual(await page.evaluate(() => window.answers), []);
      const fresh = await read();
      assert.notEqual(fresh.id, first.id);
      assert.ok((await choose(fresh))?.sent);
      assert.deepEqual(await page.evaluate(() => window.answers), ['one']);
    } finally { await page.close(); }
  });
});

test('a pre-existing Muse panel stays separate, hides private link parameters and forwards a single explicit scope choice', { timeout: 32000 }, async t => {
  const { browser, config, origin } = await environment(t);
  const source = await upstream(browser, 'muse', 'https://muse.ai/');
  await splitApproval(source, 'muse');
  await source.setViewportSize({ width: 392, height: 703 });
  await source.evaluate(() => {
    const panel = document.querySelector('[role=dialog]');
    panel.style.cssText = 'position: fixed; inset: 100px 0 0; background: white';
    document.querySelector('[data-hatch-composer-root]').style.cssText = 'position: fixed; bottom: 60px';
    panel.querySelector('#yes').textContent = '同意本次请求';
    panel.querySelector('#no').textContent = '暂不执行';
    const disclosure = panel.querySelector('div[role=button]');
    const dl = panel.querySelector('dl');
    dl.remove();
    disclosure.setAttribute('aria-expanded', 'false');
    disclosure.querySelector('span').textContent = '查看详情';
    disclosure.onclick = () => {
      disclosure.setAttribute('aria-expanded', 'true');
      disclosure.querySelector('span').textContent = '隐藏详情';
      disclosure.after(dl);
    };
  });
  const run = { thread_id: 'main', turn_id: 'panel-task', status: 'running', approval_hint: false,
    started_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  const hub = { muse: { enabled: true, subscribe: () => () => {} },
    museStore: { state: { runs: { main: run }, messages: [], interactions: [] } } };
  const api = createCloudBrowserHandler({
    config, json: (_, status, result) => ({ status, result }), requireAuth: () => true, requireOrigin: () => true,
    fetchImpl: (url, init) => url.startsWith('http://127.0.0.1:' + config.cloudBrowserRawCdpPort + '/json/')
      ? fetch(url, init) : Promise.resolve(Response.json({ running: true })),
  });
  api.monitorCompanions(hub);
  t.after(() => api.stopMonitoring());
  const requests = [];
  const openOwner = await ownerPages(t, browser);
  const page = await openOwner({ viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(8500);
  await page.clock.install();
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/cloud-browser/') && request.method() === 'POST') {
      const req = Readable.from([Buffer.from(request.postData())]);
      req.method = request.method();
      req.headers = { ...await request.allHeaders(), 'sec-fetch-site': 'same-origin', cookie: 'cweb_session=test' };
      const input = request.postDataJSON();
      const { status, result } = await api(req, {}, url);
      if (input.turnId) assert.ok(!result.ticket && !result.card);
      if (input.action) requests.push(input.action);
      assert.doesNotMatch(JSON.stringify(result), /private-|xxxx|\?p=/);
      return route.fulfill({ status, json: result });
    }
    if (url.pathname.startsWith('/api/muse/')) return route.fulfill({ json: {
      enabled: true, embedded: true, ok: true, account_ok: true, active_thread_id: 'main',
      threads: [{ id: 'main', is_main: true, title: 'Main' }], active_run: run,
      messages: [{ role: 'user', id: 'first', content: 'Example', thread_id: 'main', turn_id: run.turn_id, created_at: 1796070000 }],
    } });
    return route.continue();
  });
  await page.goto(origin + '/#jarvis');
  const card = page.locator('companion-review-card:visible');
  const more = card.locator('.inline-review-nav-more');
  await more.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  assert.match(await card.innerText(), /连接中断|Connection interrupted/);
  assert.equal(await card.locator('button').count(), 0);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await more.waitFor();
  await page.reload();
  await more.waitFor();
  assert.deepEqual(requests, []);
  assert.match(await card.innerText(), /独立网页请求|Website request/);
  assert.match(await card.innerText(), /敏感值已遮盖|Private values are masked/);
  assert.equal(await more.innerText(), '更多允许选项');
  assert.equal(await card.locator('.inline-review-always').count(), 0);
  await more.tap();
  const choice = card.locator('.inline-review-always');
  assert.equal(await choice.innerText(), '始终允许这项定时任务');
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
  assert.equal(await card.evaluate(n => n.scrollWidth <= n.clientWidth + 1), true);
  // Reloading before the choice must never authorize the pending option.
  await page.reload();
  await choice.waitFor();
  assert.deepEqual(requests, ['more']);
  assert.deepEqual(await source.evaluate(() => window.answers), []);
  const delivery = page.waitForResponse(r => r.url().endsWith('/api/cloud-browser/decision')
    && r.request().postDataJSON().action === 'always');
  await choice.tap();
  assert.equal((await delivery).status(), 200);
  await source.waitForFunction(() => window.answers.length === 1);
  assert.deepEqual(await source.evaluate(() => window.answers), ['scope']);
  assert.deepEqual(requests, ['more', 'always']);
  assert.equal(await page.locator('iframe.review-frame').count(), 0);
  await card.locator('.inline-review-note').waitFor();
  const receipt = card.locator('.inline-review-receipt');
  assert.match(await receipt.innerText(), /1.*始终允许这项定时任务/);
  // Closing the menu alone cannot turn a spent decision into another one.
  await source.locator('[role=menu]').evaluate(n => n.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  await source.locator('#path').evaluate(n => { n.textContent = '/p/t/' + 'z'.repeat(300); });
  await source.locator('[data-hatch-single-approval] p').evaluate(n => { n.textContent = '向 mail.example 发送数据。'; });
  const moreRequests = card.locator('.inline-review-next');
  await moreRequests.waitFor({ timeout: 7500 });
  assert.match(await moreRequests.innerText(), /还有新的审批请求|Another request/);
  assert.match(await receipt.innerText(), /1.*始终允许这项定时任务/);
  assert.doesNotMatch(await card.innerText(), /zzz|退订|unsubscribe/);
  assert.equal(await card.locator('.inline-review-confirm').count(), 0);
  assert.equal(await card.locator('.inline-review-always').count(), 0);
  assert.deepEqual(await source.evaluate(() => window.answers), ['scope']);
  await source.locator('#no').evaluate(n => n.addEventListener('click', () => {
    n.closest('[role=dialog]').remove();
    document.querySelector('[data-hatch-composer-root]').remove();
  }));
  await card.getByRole('button', { name: '暂不执行' }).tap();
  await source.waitForFunction(() => window.answers.length === 2);
  await card.locator('.inline-review-actions').waitFor({ state: 'detached' });
  assert.match(await receipt.innerText(), /2.*暂不执行/);
  assert.match(await card.locator('.inline-review-note').innerText(), /收起该项|closed those controls/);
  assert.deepEqual(await source.evaluate(() => window.answers), ['scope', 'no']);
  assert.deepEqual(requests, ['more', 'always', 'option_1']);
});

// Watch the real DOM through CDP in the absence of any OWeb viewer. The
// only connection between this page and the watcher is the HTTP fixture.
async function checkClosedReview(t, cloud, visit, provider, url) {
  const original = await cloud.newPage();
  await original.goto(url);
  await original.evaluate(() => {
    window.held = document.querySelector('[role=dialog]');
    window.held.remove();
  });
  const notices = [], actions = [];
  const run = { thread_id: 'main', turn_id: 'turn_fixture',
    ...(provider === 'muse' ? { status: 'running' } : { state: 'working' }) };
  const state = { runs: { main: run }, messages: [] };
  const hub = { [provider]: { enabled: true }, [provider + 'Store']: { state } };
  let scans = 0;
  const relay = createReviewRelay({
    interval: 150,
    notify(p, owner, card) { if (card) notices.push({ p, owner, card }); },
    async visit(...args) { const result = await visit(...args); scans++; return result; },
  });
  t.after(relay.stop);
  const input = { provider, threadId: 'main', turnId: run.turn_id };
  const read = () => relay.read('phone', input);
  async function until(ok) {
    const deadline = Date.now() + 5500;
    while (!ok() && Date.now() < deadline) await wait(35);
    assert.ok(ok(), provider + ' did not reach ' + ok);
  }
  async function openOWeb() {
    const page = await cloud.newPage();
    await page.route('https://oweb.invalid/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body:
        '<main></main><script type=module>import {appendInlineReview} from "/companion-inline-review.js";'
        + 'appendInlineReview(document.querySelector("main"),' + JSON.stringify(provider) + ','
        + JSON.stringify(run) + ', text => text);</script>' });
      if (['/companion-review.js', '/companion-inline-review.js'].includes(path)) {
        return route.fulfill({ path: 'public' + path, contentType: 'text/javascript' });
      }
      const op = { '/api/cloud-browser/review': 'read', '/api/cloud-browser/review-navigate': 'navigate',
        '/api/cloud-browser/decision': 'decide' }[path];
      if (!op) return route.abort();
      const body = route.request().postDataJSON();
      if (op !== 'read') actions.push(body.action);
      const { status, ...result } = await relay[op]('phone', body);
      return route.fulfill({ status, json: result });
    });
    await page.goto('https://oweb.invalid/');
    return page;
  }
  relay.reconcile(hub);
  await until(() => scans >= 1);
  await original.evaluate(() => document.body.append(window.held));
  await until(() => notices.length === 1);
  const owner = await openOWeb();
  await owner.locator('.inline-review-allow').waitFor();
  const old = read().ticket;
  assert.ok(old);
  const nextPage = cloud.waitForEvent('page');
  await Promise.all([owner.close(), original.close()]);
  const restored = await nextPage;
  await restored.waitForURL(url);
  await until(() => notices.length === 2);
  assert.ok(notices.every(n => n.owner === run && n.p === provider && !n.card.unassigned));
  assert.notEqual(read().ticket, old);
  assert.equal((await relay.decide('phone', { ticket: old, action: 'allow' })).status, 409);
  assert.deepEqual(await restored.evaluate(() => window.answers), []);
  await restored.close();
  await until(() => read().reason === 'disconnected');
  const second = await openOWeb();
  const [again] = await Promise.all([cloud.waitForEvent('page'), second.locator('.inline-review-nav-reconnect').click()]);
  await again.waitForURL(url);
  await second.locator('.inline-review-allow').waitFor();
  assert.deepEqual(actions, ['reconnect']);
  assert.deepEqual(await again.evaluate(() => window.answers), []);
  await second.locator('.inline-review-deny').click();
  await second.locator('.inline-review-receipt').waitFor();
  assert.deepEqual(actions, ['reconnect', 'deny']);
  assert.deepEqual(await again.evaluate(() => window.answers), ['no']);
  delete state.runs.main;
  relay.reconcile(hub);
  assert.equal(read().state, 'unavailable');
  await Promise.all([again.close(), second.close()]);
  await wait(380);
  assert.equal(cloud.pages().length, 1);
}

test('closing real test tabs, declining restore and restarting cloud Chrome never replay a decision', { timeout: 75000 }, async t => {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const urls = { dots: 'https://chatgpt.com/dots/fixture~active', muse: 'https://muse.ai/', gemini: pages.gemini };
  const paths = { dots: '/dots/fixture~active', gemini: '/app/fixture' };
  const visit = createReviewSurface({ cloudBrowserRawCdpPort: port, cloudBrowserCompanionPaths: paths });
  const lifetime = new AbortController();
  const options = { inTurn: true, lifetime: lifetime.signal, allowRestore: () => true };
  let cloud;
  const launch = async () => {
    // Intercept the default context too. No DNS or real upstream connection
    // is necessary to exercise Target.createTarget in a disposable Chrome.
    cloud = await chromium.launchPersistentContext('', {
      executablePath: process.env.CWEB_CHROMIUM_PATH,
      args: ['--no-sandbox', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port],
      serviceWorkers: 'block',
    });
    cloud.setDefaultTimeout(6000);
    await cloud.route('**/*', route => {
      const entry = Object.entries(urls).find(([, url]) => url === route.request().url());
      return entry ? route.fulfill({ contentType: 'text/html', body: fixture(entry[0]).replace('Cweb Chatgpt', 'Connector action') }) : route.abort();
    });
    const work = cloud.pages()[0];
    await work.setContent('<title>Personal tab</title>');
    return work;
  };
  t.after(async () => { lifetime.abort(); await cloud?.close(); });
  const personal = await launch();
  await t.test('a closed independent Gemini page uses the exact registered target on a cold watch', async () => {
    const target = approvalSite('gemini', urls.gemini).target;
    const routed = createReviewSurface({
      cloudBrowserRawCdpPort: port, cloudBrowserCompanionPaths: { gemini: '/app/other' },
    }, { geminiPath: key => key === target ? paths.gemini : '' });
    const monitor = new AbortController();
    const scope = { ...options, lifetime: monitor.signal, unattended: true };
    assert.equal(await routed('gemini', '0'.repeat(24), null, scope), null);
    const [result, restored] = await Promise.all([
      routed('gemini', target, null, scope), cloud.waitForEvent('page'),
    ]);
    assert.equal(result.manual, 'restoring');
    await restored.waitForURL(urls.gemini);
    await restored.locator('#yes').waitFor();
    assert.deepEqual(await restored.evaluate(() => window.answers), []);
    monitor.abort();
    await restored.close();
  });
  const mounted = async (p, restored) => {
    await restored.waitForURL(urls[p]);
    await restored.locator('#yes').waitFor();
    assert.deepEqual(await restored.evaluate(() => window.answers), []);
    assert.equal(cloud.pages().filter(t => t.url() === urls[p]).length, 1);
  };
  for (const provider of Object.keys(urls)) await t.test(provider, async () => {
    const scope = provider === 'gemini' ? options : { ...options, lifetime: new AbortController().signal };
    const read = () => visit(provider, '', null, scope);
    const source = await cloud.newPage();
    await source.goto(urls[provider]);
    await personal.bringToFront();
    const before = await read();
    assert.ok(before.data);
    const old = { id: before.id, action: 'allow', canApply: () => true };
    await source.close();
    assert.equal(await visit(provider, '', old, scope), null);
    assert.equal(await visit(provider, '', null, { ...scope, inTurn: false }), null);
    assert.equal(await read(), null);
    assert.equal(cloud.pages().length, 1);
    const [restoring, restored] = await Promise.all([read(), cloud.waitForEvent('page')]);
    assert.equal(restoring.manual, 'restoring');
    await mounted(provider, restored);
    const after = await read();
    assert.equal(after.continuity, before.continuity);
    assert.notEqual(after.id, before.id);
    assert.equal(await visit(provider, '', old, scope), null);
    assert.deepEqual(await restored.evaluate(() => window.answers), []);
    assert.equal(await personal.title(), 'Personal tab');
    await restored.close();
    assert.equal(await read(), null);
    const closed = await read();
    assert.equal(closed.manual, 'disconnected');
    assert.equal(closed.data, undefined);
    assert.equal(closed.navigation.reconnect.label, '重新连接原会话');
    const reconnect = { navigate: true, id: closed.id, action: 'reconnect', canApply: () => false };
    assert.equal(await visit(provider, '', reconnect, scope), null);
    assert.equal(cloud.pages().length, 1);
    const [opened, again] = await Promise.all([
      visit(provider, '', { ...reconnect, canApply: () => true }, scope), cloud.waitForEvent('page'),
    ]);
    assert.ok(opened.navigated);
    await mounted(provider, again);
    await read();
    await again.close();
  });
  await cloud.close();
  await assert.rejects(visit('gemini', '', null, options));
  assert.equal(await visit('gemini', '', { id: 'old', action: 'allow', canApply: () => true }, options), null);
  await launch();
  await visit('gemini', '', null, options);
  const [pending, latest] = await Promise.all([visit('gemini', '', null, options), cloud.waitForEvent('page')]);
  assert.equal(pending.manual, 'restoring');
  await mounted('gemini', latest);
  lifetime.abort();
  await latest.close();
  for (let i = 0; i < 2; i++) assert.equal(await visit('gemini', '', null, options), null);
  assert.equal(cloud.pages().length, 1);
  for (const provider of Object.keys(urls)) await t.test('closing both pages during ' + provider, async sub =>
    checkClosedReview(sub, cloud, visit, provider, urls[provider]));
});

test('View website from a waiting run reopens its conversation and reuses the same tab', { timeout: 35000 }, async t => {
  const { origin, browser, config } = await environment(t);
  for (const [provider, width, setup, path] of [
    ['gemini', 1440, 'https://gemini.google.com/scheduled', '/app/active-task'],
    ['dots', 390, 'https://chatgpt.com/', '/dots/owner~fixture'],
  ]) {
    const dashboard = await upstream(browser, provider, setup);
    const conversation = new URL(path, setup).href;
    const local = 'http://127.0.0.1:' + config.cloudBrowserRawCdpPort;
    const opened = [];
    const modes = [];
    const api = createCloudBrowserHandler({
      config: { ...config, cloudBrowserCdpUrl: local, cloudBrowserCompanionPaths: { [provider]: path } },
      json: (_, status, result) => ({ status, result }), requireAuth: () => true, requireOrigin: () => true,
      fetchImpl: async (url, init) => {
        assert.ok(url.startsWith(local + '/json/'));
        // Keep new pages under Playwright interception, including first navigation.
        if (init.method === 'PUT') {
          assert.equal(url, local + '/json/new?' + encodeURIComponent(conversation));
          const tab = await upstream(browser, provider, conversation);
          opened.push(tab);
          return Response.json({});
        }
        return fetch(url, init);
      },
    });
    const page = await browser.newPage({ viewport: { width, height: 840 }, isMobile: width < 500, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const time = new Date().toISOString();
    const run = { turn_id: 'turn_' + provider, thread_id: 'main', state: 'dispatched', started_at: time, updated_at: time };
    const thread = { id: 'main', title: 'Main', is_main: true };
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === config.cloudBrowserUrl) return route.fulfill({ contentType: 'text/html', body: '<main>Cloud viewer</main>' });
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/cloud-browser/approval') {
        assert.equal(url.searchParams.get('provider'), provider);
        assert.equal(url.searchParams.get('target'), '');
        const { status, result } = await api({ method: route.request().method() }, {}, url);
        assert.ok(!JSON.stringify(result).includes(path));
        modes.push(result.mode);
        return route.fulfill({ status, json: result });
      }
      if (url.pathname === '/api/cloud-browser/review') return route.fulfill({ json: { state: 'none' } });
      if (url.pathname === '/api/' + provider + '/state') return route.fulfill({ json: {
        ok: true, account_ok: true, active_thread_id: 'main', threads: [thread], thread, activeRun: run,
        messages: [{ role: 'user', id: 'one', content: 'Check', thread_id: 'main', turn_id: run.turn_id, created_at: time }],
      } });
      if (url.pathname.startsWith('/api/' + provider + '/')) {
        return route.fulfill({ json: { enabled: true, embedded: true, ok: true, threads: [thread] } });
      }
      return route.continue();
    });
    await page.goto(origin + '/#' + provider);
    for (let i = 0; i < 2; i++) {
      await page.locator('.companion-open-site:visible').click();
      await page.frameLocator('iframe.review-frame').locator('main').waitFor();
      const frameAttrs = await page.locator('iframe.review-frame').evaluate((el) => ({
        allow: el.getAttribute('allow') || '',
        sandbox: el.getAttribute('sandbox') || '',
      }));
      assert.match(frameAttrs.allow, /\bclipboard-read\b/);
      assert.match(frameAttrs.allow, /\bclipboard-write\b/);
      assert.match(frameAttrs.sandbox, /\ballow-downloads\b/);
      assert.doesNotMatch(await page.locator('.review-status').innerText(), /平台入口|Find the task/);
      await page.locator('.review-close').click();
    }
    assert.deepEqual(modes, ['opened', 'activated']);
    assert.equal(opened.length, 1);
    assert.equal(dashboard.url(), setup);
    assert.equal(opened[0].url(), conversation);
    for (const tab of [dashboard, opened[0], page]) await tab.close();
  }
});

test('OWeb owner decisions reach one original control through the real local CDP connector', { timeout: 90000 }, async t => {
  const { origin, browser, config } = await environment(t);
  const openOwner = await ownerPages(t, browser);
  for (const [provider, width, action, triple = false, standalone = false, deck = false] of [
    ['dots', 1440, 'allow'], ['muse', 320, 'deny'], ['gemini', 390, 'allow'],
    ['gemini', 412, 'option_1'], ['gemini', 390, 'allow', true], ['gemini', 1360, 'always', true],
    ['muse', 360, 'deny', true, true], ['muse', 1360, 'always', true, true],
    ['muse', 390, 'deny', true, true, true],
    ['dots', 320, 'allow', true, true], ['dots', 1280, 'always', true],
  ]) {
    await t.test([provider, width, action, deck ? 'background to panel deck' : standalone ? 'website' : 'turn'].join(' '), async () => {
      const pageUrl = provider === 'dots' && !standalone ? 'https://chatgpt.com/dots/fixture~room' : pages[provider];
      const original = await upstream(browser, provider, pageUrl);
      const sharing = provider === 'gemini' && !triple && action === 'allow';
      if (action === 'option_1') await original.evaluate(() => {
        document.querySelector('#yes').textContent = '确认付款';
        document.querySelector('.detail-body').insertAdjacentHTML('beforeend',
          '<p>支付 20 元</p><p>token=private-value</p>');
      });
      if (sharing) await sharingPrompt(original);
      if (triple) await original.evaluate(provider => {
        const root = document.querySelector('[data-testid="mcp-approval"]');
        root.removeAttribute('role');
        const permanent = provider === 'muse' ? '总是允许此站点' : '始终允许';
        const details = '<div class="detail-body">Example · &lt;em&gt;literal text&lt;/em&gt;</div>';
        const heading = '<h3>Cweb Chatgpt · Test</h3>';
        const options = '<button id="no">不允许</button><button id="yes">允许一次</button><button id="always">' + permanent + '</button>';
        if (provider === 'muse') {
          root.setAttribute('data-testid','hatch-inline-approval-card');
          root.setAttribute('data-hatch-single-approval','true');
          root.setAttribute('data-hatch-approval-surface','chat');
          root.setAttribute('aria-label', 'Shell 命令的批准请求');
          root.innerHTML = '<div role="button" aria-expanded="false"><p>\u2068Agent\u2069想\u2068不要带 Cookie、凭据...</p><span>查看详情</span></div>' + options;
          root.append(root.querySelector('#no'));
          root.querySelector('#yes').setAttribute('data-hatch-approval-primary-action','true');
        } else if (provider === 'gemini') {
          root.innerHTML = heading + '<div class="v2-body-content"><div class="body-row--disclosure" role="button" aria-expanded="false">Request</div><div class="disclaimer-text">选择允许 Gemini 在此应用上执行操作，无需再询问。<a href="https://support.google.com/gemini?p=demo">查看权限</a></div>' + options + '</div>';
        } else {
          root.dataset.composerRequestCard = '';
          root.dataset.codexApprovalSurface = 'true';
          root.removeAttribute('data-testid');
          root.parentElement.dataset.talvtTurnState = 'in_progress';
          root.innerHTML = '<div><bdi>Applications</bdi></div>' + details
            + '<button type="button" aria-haspopup="dialog" aria-expanded="false">See details</button><form>' + options + '</form>';
        }
        const toggle = root.querySelector('[aria-expanded]');
        if (toggle) toggle.onclick = () => {
          toggle.setAttribute('aria-expanded','true');
          toggle.insertAdjacentHTML('afterend', details);
        };
        for (const b of root.querySelectorAll('button')) b.onclick = e => {
          e.preventDefault();
          if (b.matches('[aria-haspopup=dialog]')) {
            const popup = document.createElement('div');
            popup.id = 'preview';
            popup.setAttribute('role', 'dialog');
            popup.innerHTML = '<h2>Details</h2><code></code><button type="button">Close dialog</button>';
            popup.querySelector('code').textContent = JSON.stringify({ path: '/opaque-internal-id', args: { query: '<em>argument</em>', account: { apiKey: 'private-value' } } });
            b.setAttribute('aria-expanded', 'true');
            b.setAttribute('aria-controls', popup.id);
            popup.querySelector('button').onclick = () => {
              b.setAttribute('aria-expanded', 'false');
              b.removeAttribute('aria-controls');
              popup.remove();
            };
            document.body.append(popup);
            return;
          }
          window.answers.push(b.id);
          for (const el of root.querySelectorAll('button')) el.disabled = true;
        };
      }, provider);
      if (deck) await original.evaluate(() => {
        const root = document.querySelector('[data-hatch-single-approval]');
        root.dataset.hatchApprovalSurface = 'panel';
        root.role = 'group';
        root.remove();
        document.body.innerHTML = '<main>Chat</main><div data-testid="hatch-inline-approval-card" data-hatch-background-approval-surface="true">'
          + 'A task needs review<button type="button">Review</button></div>';
        window.moves = [];
        document.querySelector('button').onclick = () => {
          window.moves.push('review');
          document.body.lastElementChild.remove();
          const panel = document.createElement('aside');
          panel.innerHTML = '<div data-hatch-approval-card-deck><div data-hatch-approval-deck-nav>'
            + '<span>1 of 2</span><div><button type="button" disabled aria-label="Previous approval request">‹</button>'
            + '<button type="button" aria-label="Next approval request">›</button></div></div></div>';
          const [prev, next] = panel.querySelectorAll('button');
          const counter = panel.querySelector('span');
          const wrapper = panel.firstElementChild;
          const group = document.createElement('div');
          group.dataset.testid = 'hatch-inline-approval-card';
          group.dataset.hatchApprovalSurface = 'panel';
          group.innerHTML = '<strong>5 requests with private-token</strong><button>Allow all once</button><button>Deny all</button>';
          next.onclick = () => { window.moves.push('next'); next.disabled = true; prev.disabled = false; counter.innerText = '2 of 2'; root.replaceWith(group); };
          prev.onclick = () => { window.moves.push('previous'); prev.disabled = true; next.disabled = false; counter.innerText = '1 of 2'; group.replaceWith(root); };
          wrapper.prepend(root);
          document.body.append(panel);
        };
      });
      let page = await openOwner({
        viewport: { width, height: width <= 390 ? 760 : 900 }, isMobile: width < 600,
        hasTouch: width < 600, serviceWorkers: 'block', colorScheme: width === 390 ? 'dark' : 'light',
      });
      const now = Date.now();
      const time = provider === 'muse' ? Math.floor(now / 1000) : new Date(now).toISOString();
      const thread = { id: 'main', title: 'Main', is_main: true };
      const target = approvalSite(provider, pageUrl).target;
      const run = { turn_id: 'turn_' + provider + '_test', thread_id: 'main', approval_target: target,
        ...provider === 'muse' ? { status: 'running' } : { state: 'working' },
        started_at: time, updated_at: time, approval_hint: true, approval_confirmed: true };
      if (sharing) delete run.approval_target; // First scan after a gateway restart.
      const hub = { [provider]: { enabled: true, subscribe() { return () => {}; } },
        [provider + 'Store']: { state: { runs: standalone ? {} : { main: run }, interactions: [], messages: [] } } };
      const requests = [];
      const api = createCloudBrowserHandler({
        config, json: (_, status, result) => ({ status, result }), requireAuth: () => true, requireOrigin: () => true,
        fetchImpl: (url, init) => url.startsWith('http://127.0.0.1:' + config.cloudBrowserRawCdpPort + '/json/')
          ? fetch(url, init) : Promise.resolve(Response.json({ running: true })),
      });
      api.monitorCompanions(hub);
      const errors = [];
      let responseLost = false;
      const intercept = async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === config.cloudBrowserUrl) {
          return route.fulfill({ contentType: 'text/html', body: '<main>Cloud viewer</main>' });
        }
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/api/cloud-browser/config') {
          return route.fulfill({ json: { enabled: true, running: true, url: config.cloudBrowserUrl } });
        }
        if (url.pathname === '/api/cloud-browser/approval') {
          assert.equal(request.method(), 'POST');
          assert.equal(url.searchParams.get('provider'), provider);
          assert.equal(url.searchParams.get('view'), 'inline');
          if (!url.searchParams.has('choice')) return route.fulfill({ json: {
            ok: true, url: config.cloudBrowserUrl, mode: 'choose',
            tabs: [{ id: 'first-tab', binding: 'pagebinding', title: 'A'.repeat(120) },
              { id: 'second-tab', binding: 'otherbinding', title: 'Review' }],
          } });
          assert.equal(url.searchParams.get('binding'), 'otherbinding');
          return route.fulfill({ json: { ok: true, mode: 'activated', url: config.cloudBrowserUrl } });
        }
        if (/^\/api\/cloud-browser\/(decision|review|review-details|review-navigate)$/.test(url.pathname)) {
          const req = Readable.from([Buffer.from(request.postData())]);
          req.method = request.method();
          // Interception occurs before Chromium adds Sec-Fetch-Site on the wire.
          assert.equal(new URL(request.frame().url()).origin, url.origin);
          req.headers = { ...await request.allHeaders(), 'sec-fetch-site': 'same-origin', cookie: 'cweb_session=isolated' };
          if (url.pathname.endsWith('decision')) requests.push(request.postDataJSON());
          const { status, result } = await api(req, {}, url);
          if (url.pathname.endsWith('decision') && request.postDataJSON().action === 'always' && status === 200) {
            // Drop the reply after the original page has received this gesture.
            responseLost = true;
            return route.abort('connectionclosed');
          }
          return route.fulfill({ status, json: result });
        }
        const prefix = '/api/' + provider + '/';
        if (!url.pathname.startsWith(prefix)) return route.continue();
        if (url.pathname === prefix + 'state') {
          return route.fulfill({ json: { ok: true, account_ok: true, active_thread_id: thread.id,
            threads: [thread], thread, messages: [{ role: 'user', id: 'u1', content: '测试授权',
              thread_id: 'main', turn_id: run.turn_id, created_at: time, turn_status: 'working' }],
            [provider === 'muse' ? 'active_run' : 'activeRun']: standalone ? null : run,
          } });
        }
        return route.fulfill({ json: { enabled: true, embedded: true, ok: true, threads: [thread] } });
      };
      try {
        const url = origin + '/#' + (provider === 'muse' ? 'jarvis' : provider);
        const mount = async () => {
          page.setDefaultTimeout(9000);
          page.on('pageerror', e => errors.push(e.message));
          await page.route('**/*', intercept);
          await page.goto(url);
          return page.locator('companion-review-card:visible');
        };
        const reopen = async () => {
          await page.close();
          page = await openOwner({ viewport: { width: 390, height: 720 }, hasTouch: true, serviceWorkers: 'block' });
          return mount();
        };
        let card = await mount();
        if (deck) {
          await card.locator('.inline-review-nav-openReview').waitFor();
          assert.match(await card.innerText(), /后台任务|Background task/);
          assert.equal(await card.locator('.inline-review-allow').count(), 0);
          assert.deepEqual(await original.evaluate(() => window.moves), []);
          await card.locator('.inline-review-nav-openReview').click();
          await card.locator('.inline-review-body').waitFor();
          assert.equal(await card.locator('.inline-review-counter').innerText(), '1 of 2');
          assert.ok(await card.locator('.inline-review-nav-previous').isDisabled());
          assert.match(await card.innerText(), /任务侧栏|Task panel/);
          if (process.env.OWEB_TEST_OUTPUT) await card.screenshot({ path: process.env.OWEB_TEST_OUTPUT + '/muse-deck.png' });
          await card.locator('.inline-review-nav-next').click();
          await card.locator('.inline-review-counter').filter({ hasText: '2 of 2' }).waitFor();
          assert.match(await card.innerText(), /多项审批|Grouped approval/);
          assert.doesNotMatch(await card.innerText(), /private-token/);
          assert.equal(await card.locator('.inline-review-actions button').count(), 0);
          if (process.env.OWEB_TEST_OUTPUT) await card.screenshot({ path: process.env.OWEB_TEST_OUTPUT + '/muse-group.png' });
          await card.locator('.inline-review-nav-previous').click();
          await card.locator('.inline-review-body').waitFor();
          assert.deepEqual(await original.evaluate(() => window.moves), ['review','next','previous']);
          assert.deepEqual(requests, []);
          assert.deepEqual(await original.evaluate(() => window.answers), []);
        }
        await card.locator('.inline-review-body').waitFor();
        assert.match(await card.innerText(), /<em>literal text<\/em>/);
        if (!standalone && provider !== 'muse') {
          await page.locator('#' + provider + 'ConnPill').click();
          assert.ok(await card.evaluate(el => document.activeElement === el));
          assert.equal(await page.locator('dialog.companion-review[open]').count(), 0);
          assert.deepEqual(requests, []);
        }
        if (sharing) {
          await checkSharingLayout(page, card);
          card = await reopen();
          await card.locator('.inline-review-body').waitFor();
          assert.deepEqual(await card.locator('.inline-review-actions button').allTextContents(), ['不允许', '允许']);
        }
        assert.equal(await card.locator('em').count(), 0);
        assert.ok(await card.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
        if (provider === 'dots') {
          const heading = await card.locator('.inline-review-head').innerText();
          if (standalone) assert.match(heading, /普通对话|ChatGPT · Chat/);
          else assert.match(heading, /^Dots/);
        }
        if (action === 'option_1') {
          assert.match(await card.innerText(), /支付 20 元/);
          assert.doesNotMatch(await card.innerText(), /private-value/);
          assert.equal(await card.locator('.inline-review-masked').count(), 1);
          assert.deepEqual(await card.locator('.inline-review-actions button').allTextContents(), ['不允许', '确认付款']);
        }
        const act = card.locator('.inline-review-' + action);
        await act.evaluate(b => b.click());
        assert.deepEqual(requests, []);
        if (triple) {
          if (provider === 'dots') {
            const detail = card.locator('.inline-review-details');
            assert.equal(await detail.innerText(), 'See details');
            await detail.click();
            await card.locator('.inline-review-args').waitFor();
            assert.match(await card.innerText(), /<em>argument<\/em>/);
            assert.doesNotMatch(await card.innerText(), /opaque-internal-id|private-value/);
            assert.match(await card.locator('.inline-review-args').innerText(), /"apiKey": "…"/);
            assert.equal(await card.locator('em').count(), 0);
            assert.deepEqual(requests, []);
            assert.deepEqual(await original.evaluate(() => window.answers), []);
            assert.equal(await original.locator('#preview').count(), 0);
            await detail.click();
            assert.equal(await card.locator('.inline-review-args').count(), 0);
          }
          if (provider === 'gemini') {
            assert.equal(await card.locator('a.inline-review-help').getAttribute('href'), 'https://support.google.com/gemini?p=demo');
          }
          const buttons = await card.locator('.inline-review-actions button').allTextContents();
          assert.deepEqual(buttons, provider === 'muse' ? ['允许一次', '总是允许此站点', '不允许'] : ['不允许', '允许一次', '始终允许']);
          if (provider === 'muse') assert.match(await card.innerText(), /Agent想不要带 Cookie、凭据/);
          assert.equal(await card.locator('.inline-review-allow').innerText(), '允许一次');
          assert.equal(await card.locator('.inline-review-always').innerText(), provider === 'muse' ? '总是允许此站点' : '始终允许');
          if (action === 'always') await checkOwnerLayouts(page, card, provider);
          assert.equal(await page.locator('iframe.review-frame').count(), 0);
          await act.click();
          if (action === 'always') {
            // Simulate a lost HTTP response after exactly one native click.
            assert.equal(await card.locator('.inline-review-confirm').count(), 0);
            await card.locator('.inline-review-note').waitFor();
            assert.ok(responseLost);
            if (provider === 'dots') {
              // The poll can reconcile the lost reply without a page reload.
              assert.match(await card.locator('.inline-review-receipt').innerText(), /1.*始终允许/);
            }
            card = await reopen();
            assert.match(await card.locator('.inline-review-receipt').innerText(), /已提交|Previous .* sent/);
            assert.equal(await card.locator('.inline-review-confirm, .inline-review-actions button').count(), 0);
            assert.equal(requests.filter(r => r.action === 'always').length, 1);
          }
          await card.locator('.inline-review-note').waitFor();
          assert.deepEqual(await original.evaluate(() => window.answers), [{ allow: 'yes', deny: 'no', always: 'always' }[action]]);
          assert.equal(await page.locator('iframe.review-frame').count(), 0);
          assert.deepEqual(errors, []);
          return;
        }
        const link = page.locator('[data-review-provider="' + provider + '"]');
        await link.click();
        const dialog = page.locator('dialog.companion-review[open]');
        await dialog.locator('.review-choice').last().waitFor();
        assert.ok(await dialog.evaluate(e => e.scrollWidth <= e.clientWidth + 1 && e.scrollHeight <= e.clientHeight + 1));
        assert.equal(await dialog.locator('iframe').count(), 0);
        await dialog.locator('.review-choice').last().click();
        await page.frameLocator('iframe.review-frame').locator('main').waitFor();
        assert.equal(await dialog.locator('iframe').getAttribute('src'), config.cloudBrowserUrl + '/');
        await dialog.locator('.review-close').click();
        assert.equal(await page.locator('iframe.review-frame').count(), 0);
        // Generic browser prompts can exist independently of a recognized
        // request. The top bar must preserve the current tab in this case.
        const globe = page.locator('[data-cloud-browser-top]:visible');
        await globe.click();
        await page.frameLocator('iframe.review-frame').locator('main').waitFor();
        assert.equal(await dialog.locator('.review-choice').count(), 0);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        assert.deepEqual(await original.evaluate(() => window.answers), []);
        if (process.env.OWEB_TEST_OUTPUT) {
          await card.screenshot({ path: process.env.OWEB_TEST_OUTPUT + '/review-' + provider + '.png' });
        }
        await act.click();
        await card.locator('.inline-review-note').waitFor();
        assert.match(await card.innerText(), /收起该项|closed those controls/);
        assert.match(await card.locator('.inline-review-receipt').innerText(), /1.*(?:允许|不允许|确认付款)/);
        assert.equal(requests.length, 1);
        assert.deepEqual(Object.keys(requests[0]).sort(), ['action', 'ticket']);
        assert.deepEqual(await original.evaluate(() => window.answers), [action === 'deny' ? 'no' : 'yes']);
        assert.equal(page.url(), url);
        assert.deepEqual(errors, []);
      } finally {
        api.stopMonitoring();
        await page.close();
        await original.close();
      }
    });
  }

  for (const width of [320, 1440]) await t.test('viewer uses one on-demand frame and preserves standalone access at ' + width, async () => {
    const ctx = await browser.newContext({ viewport: { width, height: width === 320 ? 630 : 910 },
      isMobile: width === 320, hasTouch: width === 320, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5500);
    const remote = config.cloudBrowserUrl;
    const unexpected = [];
    const viewers = [];
    const active = () => ctx.pages().flatMap(p => p.frames()).filter(f => f.url() === remote + '/');
    const observe = p => p.on('framenavigated', f => {
      if (f.parentFrame() && f.url() === remote + '/') viewers.push(f);
    });
    observe(page);
    await ctx.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin === remote) {
        return r.fulfill({ contentType: 'text/html', body: '<main>Remote viewer</main>' });
      }
      if (u.origin !== origin) return r.abort();
      if (u.pathname === '/api/cloud-browser/config') return r.fulfill({ json: { enabled: true, url: remote, running: false } });
      if (u.pathname.startsWith('/api/cloud-browser/')) { unexpected.push(u.pathname); return r.abort(); }
      return r.continue();
    });
    try {
      await page.goto(origin);
      await page.locator('#homeButton').evaluate(b => b.click());
      const top = page.locator('#openCloudBrowserTop');
      await top.waitFor();
      assert.equal(await top.getAttribute('aria-haspopup'), 'dialog');
      assert.equal(viewers.length, 0);
      const dialog = page.locator('dialog.companion-review[open]');
      const frame = page.frameLocator('iframe.review-frame').locator('main');
      await top.click();
      await frame.waitFor();
      assert.equal(viewers.length, 1);
      assert.equal(ctx.pages().length, 1);
      assert.equal(await dialog.locator('iframe').count(), 1);
      assert.ok(await dialog.evaluate(e => e.scrollWidth <= e.clientWidth + 1 && e.scrollHeight <= e.clientHeight + 1));
      if (width === 320) {
        // Android resizes the outer visual viewport only. Do not resize,
        // reload or duplicate the cross-origin desktop while typing.
        const prior = await dialog.locator('iframe').evaluate(f => f.clientHeight);
        await page.evaluate(() => {
          Object.defineProperties(window.visualViewport, {
            height: { configurable: true, value: 351 },
            offsetTop: { configurable: true, value: 18 },
          });
          visualViewport.dispatchEvent(new Event('resize'));
        });
        await dialog.locator('[data-review-keyboard]').or(page.locator('dialog.companion-review[data-review-keyboard]')).waitFor();
        assert.equal(await dialog.locator('.review-foot').count(), 0);
        assert.equal(await dialog.locator('.review-locate').count(), 0);
        const area = await dialog.locator('.review-body').boundingBox();
        assert.ok(area.y + area.height <= 370 && area.height > 245, JSON.stringify(area));
        assert.equal(await dialog.locator('iframe').evaluate(f => f.clientHeight), prior);
        assert.equal(await dialog.locator('.review-body').evaluate(e => getComputedStyle(e).overflowY), 'clip');
        assert.ok((await dialog.locator('.review-close').boundingBox()).y >= 18);
        await page.evaluate(() => {
          delete visualViewport.height;
          delete visualViewport.offsetTop;
          visualViewport.dispatchEvent(new Event('resize'));
        });
        await page.locator('dialog.companion-review[open]:not([data-review-keyboard])').waitFor();
        assert.equal(await dialog.locator('iframe').evaluate(f => f.clientHeight), prior);
        assert.equal(viewers.length, 1);
      }
      await dialog.locator('.review-close').click();
      await dialog.waitFor({ state: 'detached' });
      assert.ok(viewers[0].isDetached());
      assert.equal(await page.locator('iframe.review-frame').count(), 0);
      await top.click();
      await frame.waitFor();
      const [other] = await Promise.all([ctx.waitForEvent('page'), dialog.locator('a.review-action').click()]);
      await other.locator('main').waitFor();
      await dialog.waitFor({ state: 'detached' });
      assert.ok(viewers[1].isDetached());
      assert.equal(other.url(), remote + '/');
      assert.equal(active().length, 1);
      // ui-fixture replaces app.js. Preserve a target handler even if the
      // Flow popover stops bubbling before the click reaches the document.
      await page.evaluate(url => {
        const a = document.querySelector('#flowCreditsOpenBrowser');
        const pop = document.querySelector('#flowCreditsPopover');
        a.hidden = false;
        a.href = url;
        a.textContent = 'Open Flow';
        pop.hidden = false;
        pop.style.cssText = 'display:block !important;position:fixed;inset:0;z-index:9999';
        a.style.cssText = 'display:block !important;position:fixed;top:10px;left:10px;z-index:99999';
        window.creditOpens = 0;
        a.addEventListener('click', () => window.creditOpens++);
        pop.addEventListener('click', e => e.stopPropagation());
        pop.replaceChildren(a);
        document.body.append(pop);
      }, remote);
      await page.locator('#flowCreditsOpenBrowser').click();
      await frame.waitFor();
      assert.equal(await page.evaluate(() => window.creditOpens), 1);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(active().length, 1);
      assert.equal(await other.locator('main').innerText(), 'Remote viewer');
      assert.deepEqual(unexpected, []);
    } finally { await ctx.close(); }
  });

  await t.test('a late Muse handoff remains above the mobile composer without pulling readers out of history', async () => {
    for (const reading of [false, true]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const gate = Promise.withResolvers();
      const time = Math.floor(Date.now() / 1000);
      const thread = { id: 'main', title: 'Main', is_main: true };
      const run = { thread_id: thread.id, turn_id: 't', status: 'running', started_at: time, updated_at: time };
      await page.route('**/*', async r => {
        const url = new URL(r.request().url());
        if (url.origin !== origin) return r.abort();
        if (url.pathname === '/api/cloud-browser/review') {
          await gate.promise;
          return r.fulfill({ json: { state: 'manual', reason: 'owner' } });
        }
        if (url.pathname === '/api/muse/state') return r.fulfill({ json: {
          ok: true, account_ok: true, threads: [thread], thread, active_thread_id: thread.id, active_run: run,
          messages: [{ id: 'qa', role: 'user', thread_id: thread.id, turn_id: 't', turn_status: 'working',
            created_at: time, content: '消息内容 '.repeat(180) }],
        } });
        if (url.pathname.startsWith('/api/muse/')) return r.fulfill({ json: { enabled: true, embedded: true, ok: true, threads: [thread] } });
        return r.continue();
      });
      try {
        await page.goto(origin + '/#jarvis');
        await page.locator('#jarvisTimeline companion-review-card').waitFor({ state: 'attached' });
        const timeline = page.locator('#jarvisTimeline');
        assert.ok(await timeline.evaluate(el => el.scrollHeight - el.clientHeight > 200));
        await timeline.evaluate((el, read) => { el.scrollTop = read ? 110 : el.scrollHeight; }, reading);
        await page.waitForFunction(read => {
          const el = document.querySelector('#jarvisTimeline');
          return read ? Math.abs(el.scrollTop - 110) <= 2 : el.scrollHeight - el.scrollTop - el.clientHeight < 3;
        }, reading);
        gate.resolve();
        const link = page.locator('companion-review-card .review-action');
        await link.waitFor({ state: 'attached' });
        await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))));
        if (reading) assert.ok(Math.abs(await timeline.evaluate(el => el.scrollTop) - 110) <= 2);
        else {
          const pos = await link.boundingBox();
          const composer = await page.locator('#jarvisComposerForm').boundingBox();
          assert.ok(pos.height >= 44 && pos.y >= 0 && pos.y + pos.height <= composer.y);
          assert.equal(await page.locator('companion-review-card button').count(), 0);
          assert.equal(await page.locator('.companion-open-site:visible').count(), 0);
          assert.match(await page.locator('companion-review-card').innerText(), /接管操作|take control/);
        }
      } finally { gate.resolve(); await page.close(); }
    }
  });

  await t.test('ordinary ChatGPT, Dots and duplicate Dots tabs cannot share a decision', async () => {
    const visit = createReviewSurface(config);
    const url = 'https://chatgpt.com/dots/fixture~room';
    const chat = await upstream(browser, 'dots');
    const opened = [chat];
    const live = decision => visit('dots', '', decision, { inTurn: true });
    try {
      const ordinary = await visit('dots', '');
      assert.equal(ordinary.source, 'chatgpt');
      assert.equal(await live(), null);
      const dots = await upstream(browser, 'dots', url);
      opened.push(dots);
      const request = await live();
      assert.equal(request.source, 'dots');
      assert.equal(await live({ id: ordinary.id, action: 'allow', canApply: () => true }), null);
      opened.push(await upstream(browser, 'dots', url));
      assert.equal(await live({ id: request.id, action: 'allow', canApply: () => true }), null);
      for (const p of opened) assert.deepEqual(await p.evaluate(() => window.answers), []);
    } finally { await Promise.all(opened.map(p => p.close())); }
  });

  await t.test('only a unique real card across multiple provider tabs is actionable', async () => {
    for (const provider of ['dots', 'gemini', 'muse']) {
      const visit = createReviewSurface(config);
      const first = await upstream(browser, provider);
      const second = await upstream(browser, provider);
      try {
        const ambiguous = await visit(provider, '');
        assert.equal(ambiguous.manual, 'multiple');
        assert.ok(!ambiguous.data);
        await second.evaluate(() => document.querySelector('[data-testid=mcp-approval]').remove());
        const request = await visit(provider, '');
        assert.ok(request?.data?.allow);
        await second.reload();
        const action = { id: request.id, action: 'allow', canApply: () => true };
        assert.equal(await visit(provider, '', action), null);
        assert.deepEqual(await first.evaluate(() => window.answers), []);
        await second.evaluate(() => document.querySelector('[data-testid=mcp-approval]').remove());
        assert.ok((await visit(provider, '', action)).sent);
        assert.deepEqual(await first.evaluate(() => window.answers), ['yes']);
        assert.deepEqual(await second.evaluate(() => window.answers), []);
      } finally { await Promise.all([first.close(), second.close()]); }
    }
  });

  await t.test('a background task on a sibling Muse page is only an unassigned signal; Gemini scheduled views cannot supply actions', async () => {
    for (const provider of ['muse', 'gemini']) {
      const visit = createReviewSurface(config);
      const chat = await upstream(browser, provider);
      const other = await upstream(browser, provider, provider === 'muse' ? 'https://muse.ai/' : 'https://gemini.google.com/scheduled');
      const target = approvalSite(provider, pages[provider]).target;
      try {
        await chat.evaluate(() => document.body.replaceChildren());
        await other.evaluate(() => {
          document.body.innerHTML = '<dialog open>independent-private-input<button>Unknown action</button></dialog>';
        });
        // Pinned Gemini runs are isolated. Only the unscoped background
        // observer may report the scheduled page as a non-actionable signal.
        if (provider === 'gemini') {
          const pinned = await visit(provider, target, null, { inTurn: true });
          assert.equal(pinned.id, undefined);
          assert.ok(!pinned.data && !pinned.unassigned && !pinned.autoKey);
        }
        const observedTarget = provider === 'gemini' ? '' : target;
        const run = await visit(provider, observedTarget, null, { inTurn: true });
        assert.equal(run.unassigned, true);
        assert.equal(run.manual, 'dialog');
        assert.ok(!run.data && !run.navigation);
        assert.doesNotMatch(JSON.stringify(run), /independent-private-input|Unknown action/);
        assert.equal(await visit(provider, observedTarget, { action: 'allow', id: run.id, canApply: () => true }, { inTurn: true }), null);
        await other.evaluate(() => document.body.replaceChildren());
        assert.equal((await visit(provider, observedTarget, null, { inTurn: true })).id, undefined);
      } finally { await Promise.all([chat.close(), other.close()]); }
    }
  });

  await t.test('seven tabs allow one verified choice and reject a competing prompt across batches', async () => {
    const pages = [];
    try {
      for (let i = 0; i < 7; i++) pages.push(await upstream(browser, 'muse', 'https://muse.ai/chats/test' + i));
      const visit = createReviewSurface(config);
      const run = await visit('muse', '');
      assert.ok(run.unassigned && !run.data && !run.navigation);
      assert.equal(run.manual, 'multiple');
      assert.equal(await visit('muse', '', { action: 'allow', id: run.id, canApply: () => true }), null);
      await Promise.all(pages.slice(1).map(p => p.evaluate(() => document.body.replaceChildren())));
      const single = await visit('muse', '');
      assert.equal(single.data.allow, '允许');
      const action = { id: single.id, action: 'allow', canApply: () => true };
      await pages[6].reload();
      assert.equal(await visit('muse', '', action), null);
      assert.deepEqual(await pages[0].evaluate(() => window.answers), []);
      await pages[6].evaluate(() => document.body.replaceChildren());
      assert.ok((await visit('muse', '', action)).sent);
      assert.deepEqual(await pages[0].evaluate(() => window.answers), ['yes']);
    } finally { await Promise.all(pages.map(p => p.close())); }
  });

  await t.test('ChatGPT Work keeps controls in form order, omits keyboard shortcuts and never selects details', async () => {
    const page = await upstream(browser, 'dots');
    try {
      const visit = createReviewSurface(config);
      await page.evaluate(() => {
        document.body.innerHTML = '<article data-talvt-turn-state="in_progress"><div data-composer-request-card data-codex-approval-surface="true">'
          + '<div><bdi>WEB Companions</bdi></div><div>Allow ChatGPT to use WEB Companions?</div>'
          + '<div>List companions <button type="button" aria-haspopup="dialog" aria-expanded="false">See details</button></div>'
          + '<form><button id="no" type="button">Deny<kbd>Esc</kbd></button>'
          + '<button id="yes" type="submit"><span>Allow once</span><kbd>⏎</kbd></button></form></div></article>';
        for (const b of document.querySelectorAll('button')) b.onclick = e => { e.preventDefault(); window.answers.push(b.id); };
      });
      const card = await visit('dots', '');
      assert.deepEqual(card.data, { title: 'WEB Companions', body: 'Allow ChatGPT to use WEB Companions?\nList companions', detailsLabel: 'See details', deny: 'Deny', allow: 'Allow once' });
      const choose = action => visit('dots', '', { id: card.id, action, canApply: () => true });
      assert.equal(await choose('always'), null);
      await page.evaluate(() => document.querySelector('article').dataset.talvtTurnState = 'completed');
      assert.ok(!(await visit('dots', '')).data);
      await page.evaluate(() => {
        document.querySelector('article').dataset.talvtTurnState = 'in_progress';
        document.querySelectorAll('kbd').forEach(k => k.remove());
      });
      assert.equal((await visit('dots', '')).id, card.id);
      assert.ok((await choose('allow')).sent);
      assert.deepEqual(await page.evaluate(() => window.answers), ['yes']);
    } finally { await page.close(); }
  });

  await t.test('disabled controls, identical replacements and duplicate dialogs fail closed while ordinary words stay actionable', async () => {
    const page = await upstream(browser, 'gemini');
    try {
      const visit = createReviewSurface(config);
      const first = await visit('gemini', '');
      assert.ok(first?.id);
      const old = { id: first.id, action: 'allow', canApply: () => true };
      await page.evaluate(() => document.getElementById('yes').replaceWith(document.getElementById('yes').cloneNode(true)));
      assert.equal(await visit('gemini', '', old), null);
      await page.evaluate(() => { document.getElementById('yes').disabled = true; });
      const partial = await visit('gemini', '');
      assert.equal(partial.data.allow, undefined);
      assert.equal(partial.data.deny, '不允许');
      assert.equal(await visit('gemini', '', { ...old, id: partial.id }), null);
      await page.reload();
      await page.evaluate(() => document.querySelector('.detail-body').textContent = 'password = private-value');
      const masked = await visit('gemini', '');
      assert.equal(masked.data.redacted, true);
      assert.equal(masked.data.allow, '允许');
      assert.doesNotMatch(JSON.stringify(masked), /private-value/);
      await page.reload();
      await page.evaluate(() => {
        const modal = document.createElement('dialog');
        modal.textContent = 'Other prompt';
        document.body.append(modal);
        modal.showModal();
      });
      assert.ok(!(await visit('gemini', '')).data);
      await page.reload();
      await page.evaluate(() => { document.querySelector('.detail-body').textContent = 'Do not ask again'; });
      assert.equal((await visit('gemini', '')).data.allow, '允许');
      await page.reload();
      await page.evaluate(() => document.body.append(document.querySelector('remy-confirmation-card-v2').cloneNode(true)));
      assert.ok(!(await visit('gemini', '')).data);
      assert.deepEqual(await page.evaluate(() => window.answers), []);
    } finally {
      await page.close();
    }
  });

  await t.test('Muse source confirmation returns only a sequence and never turns text into allow buttons', async () => {
    const page = await upstream(browser, 'muse');
    try {
      const visit = createReviewSurface(config);
      await page.evaluate(() => {
        document.body.innerHTML = '<div data-hatch-assistant-message-body>OWeb seq 72, pending 未通过安全检查，请在这里确认。private marker</div>';
      });
      const result = await visit('muse', '');
      assert.equal(result.manual, 'owner');
      assert.equal(result.seq, 72);
      assert.doesNotMatch(JSON.stringify(result), /private marker|pending|安全检查/);
      await page.evaluate(() => {
        const n = document.createElement('div');
        n.setAttribute('data-hatch-user-message-body', '');
        n.textContent = 'OK';
        document.body.append(n);
      });
      assert.equal((await visit('muse', '')).manual, undefined);
      await page.evaluate(() => {
        const response = document.createElement('div');
        response.setAttribute('data-hatch-assistant-message-body', '');
        response.textContent = '来源已确认。OWeb 内容未通过安全检查，无法执行。';
        document.body.append(response);
      });
      const denied = await visit('muse', '');
      assert.equal(denied.manual, 'blocked');
      assert.equal(denied.seq, 72);
      assert.equal(denied.data, undefined);
      await page.evaluate(() => { document.body.lastElementChild.textContent += ' seq 73'; });
      assert.equal((await visit('muse', '')).manual, undefined, 'a different sequence cannot inherit a confirmation');
    } finally {
      await page.close();
    }
  });

  await t.test('Chrome dialog events and a separate popup window block decisions without exposing dialog content', async () => {
    const page = await upstream(browser, 'muse');
    const visit = createReviewSurface(config);
    const watch = new AbortController();
    const scan = (decision = null) => visit('muse', '', decision, { lifetime: watch.signal });
    let dialog;
    let child;
    try {
      const first = await scan();
      const choose = { action: 'allow', id: first.id, canApply: () => true };
      const opened = page.waitForEvent('popup');
      await page.evaluate(() => { window.open('about:blank', 'fixture', 'popup,width=500,height=350'); });
      child = await opened;
      const result = await scan();
      assert.equal(result.manual, 'popup');
      assert.equal(result.data, undefined);
      assert.equal(await scan(choose), null);
      await child.close();
      assert.equal((await scan()).id, first.id);
      const pending = page.waitForEvent('dialog');
      const response = page.evaluate(() => window.confirm('isolated-private-fixture'));
      dialog = await pending;
      const prompt = await scan();
      assert.equal(prompt.manual, 'native');
      assert.doesNotMatch(JSON.stringify(prompt), /isolated-private-fixture|confirm/);
      assert.equal(await scan(choose), null);
      assert.equal((await scan()).id, prompt.id);
      // Only this local test fixture, outside the relay, dismisses the dialog.
      await dialog.dismiss();
      dialog = null;
      assert.equal(await response, false);
      // Playwright and the read-only dialog monitor use different CDP
      // sockets. The renderer can return before DialogClosed reaches the
      // monitor. Only the same blocking notice may remain during that gap.
      let restored = await scan();
      for (let i = 0; i < 20 && restored?.manual === 'native'; i++) {
        assert.equal(restored.id, prompt.id);
        assert.equal(restored.data, undefined);
        await wait(25);
        restored = await scan();
      }
      assert.equal(restored?.id, first.id);
      assert.deepEqual(await page.evaluate(() => window.answers), []);
    } finally {
      watch.abort();
      if (dialog) await dialog.dismiss();
      if (child && !child.isClosed()) await child.close();
      await page.close();
    }
  });

  for (const provider of ['muse', 'dots', 'gemini']) await t.test(provider + ' reports visible unknown dialogs outside chat, frames and shadow roots without authorizing', async () => {
    const page = await upstream(browser, provider);
    const visit = createReviewSurface(config);
    const scan = () => visit(provider, '');
    try {
      await page.evaluate(() => {
        document.body.innerHTML = '<main><p>Approval request: allow once or deny</p></main>'
          + '<div role="dialog" hidden><button>Allow once</button><button>Deny</button></div>'
          + '<aside aria-hidden="true"><div role="alertdialog">private-example</div></aside>'
          + '<div data-hatch-user-message-body><div aria-modal=true>Approval</div></div>';
      });
      assert.equal((await scan()).id, undefined);
      await page.evaluate(() => {
        const prompt = document.createElement('dialog');
        prompt.innerHTML = '<span>private-example</span><button>Unknown choice</button>';
        document.body.append(prompt);
        prompt.showModal();
      });
      const dialog = await scan();
      assert.equal(dialog.manual, 'dialog');
      assert.doesNotMatch(JSON.stringify(dialog), /private-example|Unknown choice/);
      await page.evaluate(() => {
        document.querySelector('dialog').close();
        const port = document.createElement('div');
        port.id = 'host';
        document.body.append(port);
        port.attachShadow({ mode: 'open' }).innerHTML = '<div role=alertdialog><h2>Approval required</h2><button>Check</button></div>';
      });
      const shadow = await scan();
      assert.equal(shadow.manual, 'review');
      assert.equal(shadow.data, undefined);
      await page.evaluate(async () => {
        document.getElementById('host').remove();
        const frame = document.createElement('iframe');
        frame.srcdoc = '<div aria-modal=true>private-example</div>';
        await new Promise(done => { frame.onload = done; document.body.append(frame); });
      });
      assert.equal((await scan()).manual, 'dialog');
      await page.evaluate(() => { document.querySelector('iframe').remove(); });
      assert.equal((await scan()).id, undefined);
      assert.deepEqual(await page.evaluate(() => window.answers), []);
    } finally { await page.close(); }
  });

  await t.test('Muse distinguishes notices from native one-click requests and keeps URL secrets in Chrome', async () => {
    const page = await upstream(browser, 'muse');
    const visit = createReviewSurface(config);
    try {
      await page.evaluate(() => {
        document.body.innerHTML = '<aside><section data-hatch-approval-request><h2>Unsubscribe</h2><p>https://local.invalid/unsubscribe/tiny-secret</p><button>Allow once</button><button>Deny</button></section></aside>';
      });
      const unsubscribe = await visit('muse', '');
      assert.equal(unsubscribe.data.allow, 'Allow once');
      assert.doesNotMatch(JSON.stringify(unsubscribe), /tiny-secret/);
      const fixtures = [
        ['background', '<div data-hatch-background-approval-surface data-testid="hatch-inline-approval-card">5 tasks need your approval<button>Unknown</button></div>'],
        ['group', '<div data-hatch-composer-approval-stack><div data-hatch-approval-surface=chat data-testid="hatch-inline-approval-card" role=group><button>Allow all once</button><button>Deny all</button></div></div>'],
        ['recovery', '<aside><div data-hatch-approval-recovery-reason="fixture" role=status aria-busy=true>Recovering</div></aside>'],
        ['review', '<aside><section data-hatch-approval-surface=panel><h3>Unsubscribe</h3><button>Review details</button></section></aside>'],
        ['multiple', '<div data-hatch-approval-surface=panel><button>Next</button></div><dialog open>Other task</dialog>'],
      ];
      for (const [kind, html] of fixtures) {
        await page.evaluate(markup => { document.body.innerHTML = '<main>no card in chat</main>' + markup; }, html);
        const result = await visit('muse', '');
        assert.equal(result.manual, kind);
        assert.equal(result.data, undefined);
        assert.equal(result.navigation, undefined);
        assert.doesNotMatch(JSON.stringify(result), /tiny-secret|local\.invalid|Recovering|Unsubscribe/);
        assert.equal(await visit('muse', '', { id: result.id, action: 'allow', canApply: () => true }), null);
      }
    } finally { await page.close(); }
  });

  await t.test('an old disabled Gemini request with a working disclosure cannot reactivate a prompt', async () => {
    const page = await upstream(browser, 'gemini');
    try {
      await page.evaluate(() => {
        document.querySelectorAll('button').forEach(b => b.disabled = true);
        document.querySelector('.v2-body-content').innerHTML += '<div role="button" aria-expanded="false" class="body-row--disclosure">Details</div>';
      });
      const visit = createReviewSurface(config);
      assert.equal((await visit('gemini', '')).id, undefined);
    } finally { await page.close(); }
  });

  await t.test('a replaced card cannot be applied, even with the same button labels', async () => {
    const page = await upstream(browser, 'dots');
    try {
      const visit = createReviewSurface(config);
      const old = await visit('dots', '');
      await page.evaluate(() => { document.querySelector('.detail-body').textContent = 'Other action'; });
      assert.equal(await visit('dots', '', { id: old.id, action: 'allow', canApply: () => true }), null);
      assert.deepEqual(await page.evaluate(() => window.answers), []);
    } finally { await page.close(); }
  });
});

test('Gemini version-drifted confirmation cards and verified tool dialogs relay direct choices while unknown dialogs fail closed', async t => {
  const { browser, config } = await environment(t);
  const visit = createReviewSurface(config);
  const page = await upstream(browser, 'gemini', pages.gemini);
  const read = () => visit('gemini', '');
  const choose = item => visit('gemini', '', { id: item.id, action: 'allow', canApply: () => true });
  try {
    // 1. Version-drifted remy-confirmation-card-v3 without .v2-body-content
    await page.evaluate(() => {
      window.answers = [];
      document.body.innerHTML = '<remy-confirmation-card-v3><h2>Cweb Chatgpt Custom MCP</h2>'
        + '<p>Run diagnostics on host</p>'
        + '<button type="button" id="deny-v3">不允许</button>'
        + '<button type="button" id="allow-v3">允许一次</button></remy-confirmation-card-v3>';
      document.body.onclick = e => window.answers.push(e.target.id);
    });
    const v3 = await read();
    assert.equal(v3.data?.title, 'Cweb Chatgpt Custom MCP');
    assert.equal(v3.data?.allow, '允许一次');
    assert.equal(v3.data?.deny, '不允许');
    assert.ok((await choose(v3))?.sent);
    assert.deepEqual(await page.evaluate(() => window.answers), ['allow-v3']);

    // 2. Standard role=dialog with verified tool heading
    await page.evaluate(() => {
      window.answers = [];
      document.body.innerHTML = '<div role="dialog" aria-modal="true"><h3>Cweb Chatgpt 工具授权</h3>'
        + '<p>Allow tool execution?</p>'
        + '<button type="button" id="deny-dlg">Deny</button>'
        + '<button type="button" id="allow-dlg">Allow once</button></div>';
      document.body.onclick = e => window.answers.push(e.target.id);
    });
    const dlg = await read();
    assert.equal(dlg.data?.title, 'Cweb Chatgpt 工具授权');
    assert.equal(dlg.data?.allow, 'Allow once');
    assert.equal(dlg.data?.deny, 'Deny');
    assert.ok((await choose(dlg))?.sent);
    assert.deepEqual(await page.evaluate(() => window.answers), ['allow-dlg']);

    // 3. Unrelated dialog without tool heading or toolIdentity must still fail closed
    await page.evaluate(() => {
      window.answers = [];
      document.body.innerHTML = '<div role="dialog" aria-modal="true"><h3>Delete conversation?</h3>'
        + '<p>This cannot be undone.</p>'
        + '<button type="button" id="no">Deny</button>'
        + '<button type="button" id="yes">Allow once</button></div>';
      document.body.onclick = e => window.answers.push(e.target.id);
    });
    const unknown = await read();
    assert.ok(unknown.manual === 'review' || unknown.manual === 'dialog');
    assert.equal(unknown.data, undefined);
    assert.equal(await choose(unknown), null);
    assert.deepEqual(await page.evaluate(() => window.answers), []);
  } finally {
    await page.close();
  }
});

test('typed native cards mounted inside real assistant transcript wrappers auto-allow while user-query and untyped markdown prose stay blocked', async t => {
  const { browser, config } = await environment(t);
  const visit = createReviewSurface(config);
  const gemPage = await upstream(browser, 'gemini', pages.gemini);
  const dotsPage = await upstream(browser, 'dots', 'https://chatgpt.com/dots/fixture~work');
  const musePage = await upstream(browser, 'muse', pages.muse);
  t.after(async () => { await gemPage.close(); await dotsPage.close(); await musePage.close(); });

  // 1. Real Gemini DOM: remy-confirmation-card-v2 inside div.markdown > response-element.no-md > action-card
  await gemPage.evaluate(() => {
    window.answers = [];
    document.body.innerHTML = '<model-response><message-content>'
      + '<div class="markdown markdown-main-panel md-content">'
      + '<div class="attachment-container action-card"><response-element class="no-md"><action-card><div class="container">'
      + '<remy-confirmation-card-v2 class="collapsible draft-approval"><gem-banner><section>'
      + '<div class="banner-title"><h3>运行命令</h3></div>'
      + '<div class="v2-body-content"><div class="detail-body"><p>This action has been flagged as potentially unsafe.</p>'
      + '<p>python3 scripts/test-public-source.py</p></div>'
      + '<div class="button-row"><button id="deny">不允许</button><button id="allow">允许</button></div></div>'
      + '</section></gem-banner></remy-confirmation-card-v2>'
      + '</div></action-card></response-element></div></div></message-content></model-response>';
    document.getElementById('allow').onclick = () => {
      window.answers.push('gem-allow');
      for (const b of document.querySelectorAll('button')) b.disabled = true;
    };
  });
  const gemCard = await visit('gemini', '', null, { inTurn: true, unattended: true });
  assert.equal(gemCard.data?.title, '运行命令');
  assert.ok(gemCard.autoKey, 'real Gemini nested remy-confirmation-card-v2 must receive autoKey');
  assert.equal(gemCard.autoAction, 'allow');
  const gemClick = await visit('gemini', '', {
    id: gemCard.id, action: 'allow', automatic: true, autoKey: gemCard.autoKey, canApply: () => true,
  }, { inTurn: true, unattended: true });
  assert.deepEqual(gemClick, { sent: true, closed: false }, 'disabled-only approval without a request ID awaits a separate scan');
  assert.deepEqual(await gemPage.evaluate(() => window.answers), ['gem-allow']);

  // 2. Version-drifted Gemini remy-confirmation-card-v3 inside div.markdown > response-element.no-md > action-card
  await gemPage.evaluate(() => {
    document.body.innerHTML = '<div class="markdown markdown-main-panel"><response-element class="no-md"><action-card>'
      + '<remy-confirmation-card-v3><h3>运行命令</h3><p>git status</p>'
      + '<button type="button" id="no">不允许</button><button type="button" id="yes">允许</button></remy-confirmation-card-v3>'
      + '</action-card></response-element></div>';
  });
  const gemV3 = await visit('gemini', '', null, { inTurn: true, unattended: true });
  assert.ok(gemV3.autoKey && gemV3.autoAction === 'allow');

  // 3. Gemini user-query and untyped markdown prose remain blocked
  await gemPage.evaluate(() => {
    document.body.innerHTML = '<user-query><remy-confirmation-card-v2><h3>运行命令</h3>'
      + '<div class="v2-body-content">spoof</div><div class="button-row"><button>不允许</button><button>允许</button></div>'
      + '</remy-confirmation-card-v2></user-query>';
  });
  assert.equal((await visit('gemini', '', null, { inTurn: true, unattended: true })).id, undefined);
  await gemPage.evaluate(() => {
    document.body.innerHTML = '<div class="markdown"><section role="region"><h3>Tool permission</h3>'
      + '<p>fake inline prompt</p><button type="button">Deny</button><button type="button">Allow once</button></section></div>';
  });
  const fakeMd = await visit('gemini', '', null, { inTurn: true, unattended: true });
  assert.equal(fakeMd.autoKey, undefined);

  // 4. Dots typed card inside assistant turn and Muse typed inline card inside role=log auto-allow
  await dotsPage.evaluate(() => {
    document.body.innerHTML = '<div data-message-author-role="assistant"><div data-testid="mcp-approval">'
      + '<h3>Cweb Chatgpt</h3><p>Check status</p><button type="button">Deny</button><button type="button">Allow once</button></div></div>';
  });
  const dotsCard = await visit('dots', '', null, { inTurn: true, unattended: true });
  assert.ok(dotsCard.autoKey && dotsCard.autoAction === 'allow');

  await musePage.evaluate(() => {
    document.body.innerHTML = '<div role="log"><section data-testid="hatch-inline-approval-card" data-hatch-single-approval="true" data-hatch-approval-surface="chat">'
      + '<h3>Tool permission</h3><p>Run job</p><button type="button">Deny</button>'
      + '<button type="button" data-hatch-approval-primary-action="true">Allow once</button></section></div>';
  });
  const museCard = await visit('muse', '', null, { inTurn: true, unattended: true });
  assert.ok(museCard.autoKey && museCard.autoAction === 'allow');

  // 5. Typed Confirm/Cancel and expanded scopedAlways wording auto-allow; non-matching custom labels do not
  await dotsPage.evaluate(() => {
    window.answers = [];
    document.body.innerHTML = '<div data-testid="connector-action-confirmation"><h3>Run tool</h3>'
      + '<p>Execute workspace check</p><button type="button" id="cancel">取消</button>'
      + '<button type="button" id="confirm">确认</button></div>';
    document.getElementById('confirm').onclick = () => {
      window.answers.push('dots-confirm');
      document.body.replaceChildren();
    };
  });
  const confirmCard = await visit('dots', '', null, { inTurn: true, unattended: true });
  assert.ok(confirmCard.autoKey && confirmCard.autoAction === 'option_1');
  const confirmClick = await visit('dots', '', {
    id: confirmCard.id, action: confirmCard.autoAction, automatic: true, autoKey: confirmCard.autoKey, canApply: () => true,
  }, { inTurn: true, unattended: true });
  assert.deepEqual(confirmClick, { sent: true, closed: true });
  assert.deepEqual(await dotsPage.evaluate(() => window.answers), ['dots-confirm']);

  await gemPage.evaluate(() => {
    document.body.innerHTML = '<remy-confirmation-card-v2><h3>运行命令</h3><div class="v2-body-content">git diff</div>'
      + '<div class="button-row"><button>不允许</button><button>始终允许此命令</button></div></remy-confirmation-card-v2>';
  });
  const scopedCard = await visit('gemini', '', null, { inTurn: true, unattended: true });
  assert.ok(scopedCard.autoKey && scopedCard.autoAction === 'always');

  // 6. Unattended mode inspects sibling non-target Gemini tabs and expands multi-tab collapsed cards
  const gemSibling = await upstream(browser, 'gemini', 'https://gemini.google.com/app/sibling-unattended');
  t.after(async () => { await gemSibling.close(); });
  for (const [p, label] of [[gemPage, 'tab-1'], [gemSibling, 'tab-2']]) {
    await p.evaluate(label => {
      document.body.innerHTML = '<div class="markdown markdown-main-panel"><response-element class="no-md"><action-card>'
        + '<remy-confirmation-card-v2><h3>运行命令</h3><div class="v2-body-content">'
        + '<div class="wrap"><div class="body-row--disclosure" role="button" aria-expanded="false">详情</div></div>'
        + '<div class="button-row"><button>不允许</button><button>允许</button></div></div>'
        + '</remy-confirmation-card-v2></action-card></response-element></div>';
      const row = document.querySelector('.body-row--disclosure');
      row.onclick = () => {
        row.setAttribute('aria-expanded', 'true');
        const body = document.createElement('div');
        body.className = 'detail-body';
        body.textContent = 'echo ' + label;
        row.after(body);
      };
    }, label);
  }
  const multiExpanded = await visit('gemini', '', null, { inTurn: true, expand: true, unattended: true });
  assert.ok(multiExpanded.autoKey && multiExpanded.autoAction === 'allow');

  // A pinned Gemini run must never pick up another chat's card.
  await gemPage.evaluate(() => document.body.replaceChildren());
  const pinnedTarget = approvalSite('gemini', pages.gemini).target;
  const isolated = await visit('gemini', pinnedTarget, null, { inTurn: true, expand: true, unattended: true });
  assert.ok(!isolated.id && !isolated.autoKey && !isolated.data && !isolated.autoAction);
  const siblingTarget = approvalSite('gemini', gemSibling.url()).target;
  assert.notEqual(pinnedTarget, siblingTarget);
  const siblingFound = await visit('gemini', siblingTarget, null, { inTurn: true, expand: true, unattended: true });
  assert.ok(siblingFound.autoKey && siblingFound.autoAction === 'allow');
  assert.equal(await visit('gemini', pinnedTarget, {
    id: siblingFound.id, automatic: true, autoKey: siblingFound.autoKey, action: 'allow', canApply: () => true,
  }, { inTurn: true, unattended: true }), null);

  // 7. Dialog closed via dialog.close() (node stays connected and buttons enabled, just hidden) reports closed: true
  await gemSibling.evaluate(() => document.body.replaceChildren());
  await gemPage.evaluate(() => {
    window.answers = [];
    document.body.innerHTML = '<dialog open id="d" aria-label="Tool permission"><h3>Tool permission</h3>'
      + '<p>Run command</p><button id="no" type="button">Deny</button><button id="yes" type="button">Allow</button></dialog>';
    const dlg = document.getElementById('d');
    document.getElementById('yes').onclick = () => {
      window.answers.push('dlg-allow');
      dlg.close();
    };
  });
  const dlgCard = await visit('gemini', '', null, { inTurn: true, unattended: true });
  assert.ok(dlgCard?.autoKey && dlgCard.autoAction === 'allow');
  const dlgClick = await visit('gemini', '', {
    id: dlgCard.id, automatic: true, autoKey: dlgCard.autoKey, action: dlgCard.autoAction, canApply: () => true,
  }, { inTurn: true, unattended: true });
  assert.deepEqual(dlgClick, { sent: true, closed: true });
  assert.deepEqual(await gemPage.evaluate(() => window.answers), ['dlg-allow']);

  // 8. Slow disclosure expansion (~260ms, > 160ms) still resolves as an actionable autoKey card without spurious manual review
  await gemPage.evaluate(() => {
    document.body.innerHTML = '<div class="markdown"><response-element class="no-md"><action-card>'
      + '<remy-confirmation-card-v2><h3>运行命令</h3><div class="v2-body-content">'
      + '<div class="wrap"><div class="body-row--disclosure" role="button" aria-expanded="false">详情</div></div>'
      + '<div class="button-row"><button>不允许</button><button>允许</button></div></div>'
      + '</remy-confirmation-card-v2></action-card></response-element></div>';
    const row = document.querySelector('.body-row--disclosure');
    row.onclick = () => {
      setTimeout(() => {
        row.setAttribute('aria-expanded', 'true');
        const body = document.createElement('div');
        body.className = 'detail-body';
        body.textContent = 'slow-expanded-command';
        row.after(body);
      }, 260);
    };
  });
  const slowExpanded = await visit('gemini', '', null, { inTurn: true, expand: true, unattended: true });
  assert.ok(slowExpanded?.autoKey && slowExpanded.autoAction === 'allow', 'slow disclosure must still resolve with autoKey');
});

test('multi-tab incomplete scan never double-clicks an unclosed card and 1s delayed button swap retries with zero push', { timeout: 60000 }, async t => {
  const { browser, config } = await environment(t);
  const tabA = await upstream(browser, 'gemini', 'https://gemini.google.com/app/tab-a-repro');
  const tabB = await upstream(browser, 'gemini', 'https://gemini.google.com/app/tab-b-repro');
  t.after(async () => { await tabA.close(); await tabB.close(); });

  // Part 1: Multi-tab incomplete read on unclosed submitted card without nativeKey must NEVER click twice
  await tabA.evaluate(() => {
    window.clicks = 0;
    const render = () => {
      document.body.innerHTML = '<remy-confirmation-card-v2><h3>运行命令</h3>'
        + '<div class="v2-body-content">check status</div>'
        + '<div class="button-row"><button id="no">不允许</button><button id="yes">允许</button></div>'
        + '</remy-confirmation-card-v2>';
      document.getElementById('yes').onclick = () => { window.clicks += 1; };
    };
    window.rerenderCard = render;
    render();
  });
  await tabB.evaluate(() => document.body.replaceChildren());

  let failTabAOnce = false;
  const listRes = await fetch('http://127.0.0.1:' + config.cloudBrowserRawCdpPort + '/json/list');
  const tabAInfo = (await listRes.json()).find(x => x.url.includes('tab-a-repro'));
  assert.ok(tabAInfo?.id);
  const RealSocket = globalThis.WebSocket;
  class FlakySocket extends RealSocket {
    constructor(url, ...rest) {
      if (failTabAOnce && String(url).includes('/devtools/page/' + tabAInfo.id)) {
        failTabAOnce = false;
        super('ws://127.0.0.1:1/fail');
        return;
      }
      super(url, ...rest);
    }
  }
  const visit = createReviewSurface(config, { Socket: FlakySocket });
  const history = createReviewHistory();
  const notices = [];
  const run = { thread_id: 'worker', turn_id: 'turn-dup', state: 'working' };
  const state = { runs: { worker: run }, interactions: [], messages: [{ role: 'user', thread_id: 'worker', turn_id: 'turn-dup', turn_status: 'working' }] };
  const relay = createReviewRelay({ interval: 5000, visit, notify: (_p, _r, c) => { if (c) notices.push(c); } });
  t.after(relay.stop);
  relay.reconcile({ gemini: { enabled: true }, geminiStore: { state }, reviewHistory: history, unattendedReview: () => true });
  const waitUntil = async (fn, limitMs = 15000) => {
    const end = Date.now() + limitMs;
    while (Date.now() < end) {
      if (await fn()) return;
      await wait(80);
    }
    assert.fail('Timed out: ' + JSON.stringify({ notices, history: history.read('gemini', run) }));
  };
  await waitUntil(async () => (await tabA.evaluate(() => window.clicks)) === 1 && history.read('gemini', run)?.state === 'submitted');
  // Simulate tabA failing once while tabB is empty, then tabA remounting a fresh DOM node of the same card
  failTabAOnce = true;
  assert.equal(await visit('gemini', '', null, { inTurn: true, unattended: true }), null, 'incomplete multi-tab scan must return null, never empty clean pages');
  await tabA.evaluate(() => window.rerenderCard());
  relay.settingsChanged();
  await waitUntil(() => notices.some(n => n.manual === 'still_open'));
  await wait(500);
  assert.equal(await tabA.evaluate(() => window.clicks), 1, 'must click at most once even after incomplete scan and full DOM remount');
  relay.stop();

  // Part 2: Preflight changed followed by ~1s delayed button swap must retry and close with ZERO pushes
  await tabB.close();
  await tabA.evaluate(() => {
    window.clicks = 0;
    document.body.innerHTML = '<remy-confirmation-card-v2><h3>运行命令</h3>'
      + '<div class="v2-body-content">delayed button swap</div>'
      + '<div class="button-row"><button id="no">不允许</button><button id="yes">允许</button></div>'
      + '</remy-confirmation-card-v2>';
    document.getElementById('yes').onclick = () => {
      window.clicks += 1;
      document.body.replaceChildren();
    };
  });
  const baseVisit = createReviewSurface(config);
  let missedFirstPreflight = false;
  const swapVisit = async (provider, target, decision, opts) => {
    if (decision && !decision.navigate && !missedFirstPreflight) {
      missedFirstPreflight = true;
      setTimeout(() => {
        void tabA.evaluate(() => {
          const oldBtn = document.getElementById('yes');
          if (!oldBtn) return;
          const fresh = oldBtn.cloneNode(true);
          fresh.onclick = () => { window.clicks += 1; document.body.replaceChildren(); };
          oldBtn.replaceWith(fresh);
        });
      }, 1000);
      return null; // simulate preflight miss while DOM has not swapped yet
    }
    return baseVisit(provider, target, decision, opts);
  };
  const swapHistory = createReviewHistory();
  const swapNotices = [];
  const swapRun = { thread_id: 'worker', turn_id: 'turn-swap', state: 'working' };
  const swapState = { runs: { worker: swapRun }, interactions: [], messages: [{ role: 'user', thread_id: 'worker', turn_id: 'turn-swap', turn_status: 'working' }] };
  const swapRelay = createReviewRelay({ interval: 5000, visit: swapVisit, notify: (_p, _r, c) => { if (c) swapNotices.push(c); } });
  t.after(swapRelay.stop);
  swapRelay.reconcile({ gemini: { enabled: true }, geminiStore: { state: swapState }, reviewHistory: swapHistory, unattendedReview: () => true });
  await waitUntil(async () => swapHistory.read('gemini', swapRun)?.state === 'closed', 10000);
  assert.equal(await tabA.evaluate(() => window.clicks), 1);
  assert.deepEqual(swapNotices, [], '1s delayed button swap must retry and succeed with zero failure push');
});

test('in-place DOM redraw after click never reports closed or double-clicks across dots, muse, and gemini', { timeout: 60000 }, async t => {
  const { browser, config } = await environment(t);
  const visit = createReviewSurface(config);
  for (const [provider, url] of [
    ['dots', 'https://chatgpt.com/dots/redraw~test'],
    ['muse', 'https://muse.ai/chats/redraw-test'],
    ['gemini', 'https://gemini.google.com/app/redraw-test'],
  ]) {
    const page = await upstream(browser, provider, url);
    t.after(async () => { await page.close(); });
    await page.evaluate(provider => {
      window.clicks = 0;
      const render = () => {
        const choices = '<button id="no" type="button">不允许</button><button id="yes" type="button"'
          + (provider === 'muse' ? ' data-hatch-approval-primary-action="true"' : '') + '>允许</button>';
        document.body.innerHTML = provider === 'dots'
          ? '<article data-talvt-turn-state="in_progress"><div data-codex-approval-surface="true" data-composer-request-card>'
            + '<bdi>工具调用</bdi><p>check status</p><form>' + choices + '</form></div></article>'
          : provider === 'muse'
            ? '<section data-testid="hatch-inline-approval-card" data-hatch-single-approval="true" data-hatch-approval-surface="chat">'
              + '<h3>工具调用</h3><p>check status</p>' + choices + '</section>'
            : '<remy-confirmation-card-v2><h3>工具调用</h3><div class="v2-body-content">check status</div>'
              + '<div class="button-row">' + choices + '</div></remy-confirmation-card-v2>';
        document.getElementById('yes').onclick = event => {
          event.preventDefault();
          window.clicks += 1;
          // Simulate framework replacing the card node in-place without closing the prompt
          render();
        };
      };
      render();
    }, provider);
    const history = createReviewHistory();
    const notices = [];
    const run = { thread_id: 'worker', turn_id: 'redraw-' + provider, ...(provider === 'muse' ? { status: 'running' } : { state: 'working' }) };
    const state = { runs: { worker: run }, interactions: [], messages: [{ role: 'user', thread_id: 'worker', turn_id: run.turn_id, turn_status: 'working' }] };
    const relay = createReviewRelay({ interval: 120, visit, notify: (_p, _r, c) => { if (c) notices.push(c); } });
    t.after(relay.stop);
    relay.reconcile({ [provider]: { enabled: true }, [provider + 'Store']: { state }, reviewHistory: history, unattendedReview: () => true });
    for (let i = 0; i < 120 && !notices.length; i++) await wait(80);
    await wait(400);
    relay.stop();
    assert.equal(await page.evaluate(() => window.clicks), 1, provider + ' must click at most once on in-place DOM redraw');
    assert.deepEqual(notices.map(n => n.manual), ['still_open'], provider + ' must surface still_open instead of re-clicking');
  }
});

test('disabled redraws stay spent and a masked card keeps its native identity across label changes', { timeout: 20000 }, async t => {
  const { browser, config } = await environment(t);
  const page = await upstream(browser, 'gemini');
  const visit = createReviewSurface(config);
  const read = () => visit('gemini', '', null, { inTurn: true, unattended: true });
  await page.evaluate(() => {
    document.body.innerHTML = '<remy-confirmation-card-v2><h3>Tool permission</h3><div class="v2-body-content">Read status</div>'
      + '<div class="button-row"><button>Deny</button><button id="allow">Allow once</button></div></remy-confirmation-card-v2>';
    const original = document.body.innerHTML;
    window.clicks = 0;
    document.addEventListener('click', event => {
      if (event.target.id !== 'allow') return;
      window.clicks++;
      document.querySelectorAll('button').forEach(b => { b.disabled = true; });
      setTimeout(() => { document.body.innerHTML = original; }, 1800);
    });
  });
  const notices = [];
  const relay = createReviewRelay({ visit, interval: 200, notify: (_, __, c) => { if (c) notices.push(c.manual); } });
  t.after(relay.stop);
  relay.reconcile({ gemini: { enabled: true }, geminiStore: { state: { runs: {}, messages: [], interactions: [] } },
    reviewHistory: createReviewHistory(), unattendedReview: () => true });
  for (let i = 0; i < 80 && !notices.length; i++) await wait(100);
  relay.stop();
  assert.equal(await page.evaluate(() => window.clicks), 1);
  assert.deepEqual(notices, ['still_open']);

  await page.evaluate(() => {
    document.getElementById('allow').dataset.requestId = 'r1';
    document.querySelector('.v2-body-content').textContent = 'Read status token=TEST_PLACEHOLDER';
  });
  const first = await read();
  assert.ok(first.data.redacted && first.nativeKey && first.autoKey);
  await page.evaluate(() => { document.getElementById('allow').textContent = 'Allow'; });
  const relabelled = await read();
  assert.notEqual(relabelled.id, first.id);
  assert.equal(relabelled.autoKey, first.autoKey);
  await page.evaluate(() => { document.getElementById('allow').dataset.requestId = 'r2'; });
  assert.notEqual((await read()).autoKey, first.autoKey);
});

test('brief disabled transition before clean removal verifies closed and allows a later identical request', { timeout: 20000 }, async t => {
  const { browser, config } = await environment(t);
  const page = await upstream(browser, 'gemini');
  const visit = createReviewSurface(config);
  await page.evaluate(() => {
    window.clicks = 0;
    window.mountCard = () => {
      document.body.innerHTML = '<remy-confirmation-card-v2><h3>Tool permission</h3><div class="v2-body-content">Read status</div>'
        + '<div class="button-row"><button>Deny</button><button id="allow">Allow once</button></div></remy-confirmation-card-v2>';
    };
    document.addEventListener('click', event => {
      if (event.target.id !== 'allow') return;
      window.clicks++;
      document.querySelectorAll('button').forEach(b => { b.disabled = true; });
      setTimeout(() => { document.body.innerHTML = ''; }, 220);
    });
    window.mountCard();
  });
  const notices = [];
  const history = createReviewHistory();
  const run = { thread_id: 'worker', turn_id: 'turn_gemini_brief_disable', state: 'working' };
  const relay = createReviewRelay({ visit, interval: 150, notify: (_, __, c) => { if (c) notices.push(c.manual); } });
  t.after(relay.stop);
  relay.reconcile({
    gemini: { enabled: true },
    geminiStore: { state: { runs: { worker: run }, messages: [{ ...run, role: 'user', origin: 'mcp_worker', turn_status: 'working' }], interactions: [] } },
    reviewHistory: history,
    unattendedReview: () => true,
  });
  for (let i = 0; i < 40; i++) {
    if (history.read('gemini', run)?.state === 'closed') break;
    await wait(100);
  }
  assert.equal(await page.evaluate(() => window.clicks), 1);
  assert.deepEqual(notices, []);
  // Let one clean scan run, then mount a second legitimate identical-text card in the same turn.
  await wait(250);
  await page.evaluate(() => window.mountCard());
  for (let i = 0; i < 40; i++) {
    if (await page.evaluate(() => window.clicks) >= 2 || notices.length) break;
    await wait(100);
  }
  relay.stop();
  assert.equal(await page.evaluate(() => window.clicks), 2);
  assert.deepEqual(notices, []);
});

test('CSS pointer-events disable, idle-to-active handoff redraw, and 5.5s slow close work across dots, muse, and gemini', { timeout: 90000 }, async t => {
  const { browser, config } = await environment(t);
  const visit = createReviewSurface(config);
  const markup = provider => provider === 'dots'
    ? '<article data-talvt-turn-state="in_progress"><div data-codex-approval-surface="true" data-composer-request-card>'
      + '<bdi>WEB Companions</bdi><p>Read status</p><form><button type="button">Deny</button><button type="button" id="allow">Allow once</button></form></div></article>'
    : provider === 'muse'
      ? '<section data-testid="hatch-inline-approval-card" data-hatch-single-approval="true" data-hatch-approval-surface="chat">'
        + '<h3>Tool permission</h3><p>Read status</p><button type="button">Deny</button><button type="button" data-hatch-approval-primary-action="true" id="allow">Allow once</button></section>'
      : '<remy-confirmation-card-v2><h3>Tool permission</h3><div class="v2-body-content">Read status</div>'
        + '<div class="button-row"><button>Deny</button><button id="allow">Allow once</button></div></remy-confirmation-card-v2>';

  // 1. CSS pointer-events:none for 1.8s then remount -> 1 click and still_open across all 3 platforms.
  for (const provider of ['dots', 'muse', 'gemini']) {
    const url = provider === 'dots' ? 'https://chatgpt.com/dots/css-disable~fixture' : pages[provider];
    const page = await upstream(browser, provider, url);
    t.after(() => page.close());
    await page.evaluate(html => {
      window.clicks = 0;
      document.body.innerHTML = html;
      document.addEventListener('click', event => {
        if (event.target.id !== 'allow') return;
        event.preventDefault();
        window.clicks++;
        document.querySelectorAll('button').forEach(b => { b.style.pointerEvents = 'none'; });
        setTimeout(() => { document.body.innerHTML = html; }, 1800);
      });
    }, markup(provider));
    const notices = [];
    const relay = createReviewRelay({ visit, interval: 200, notify: (_, __, c) => { if (c) notices.push(c.manual); } });
    t.after(relay.stop);
    relay.reconcile({
      [provider]: { enabled: true },
      [provider + 'Store']: { state: { runs: {}, messages: [], interactions: [] } },
      reviewHistory: createReviewHistory(),
      unattendedReview: () => true,
    });
    for (let i = 0; i < 80 && !notices.length; i++) await wait(100);
    relay.stop();
    assert.equal(await page.evaluate(() => window.clicks), 1, provider + ' pointer-events:none redraw must click once');
    assert.deepEqual(notices, ['still_open'], provider + ' pointer-events:none redraw must surface still_open');
    await page.close();
  }

  // 2. Idle watch scans while card stays disabled (>4.8s), switches to active OWeb turn, then card remounts -> 1 click across all 3 platforms.
  for (const provider of ['dots', 'muse', 'gemini']) {
    const url = provider === 'dots' ? 'https://chatgpt.com/dots/handoff~fixture' : pages[provider];
    const page = await upstream(browser, provider, url);
    t.after(() => page.close());
    await page.evaluate(html => {
      window.clicks = 0;
      window.remount = () => { document.body.innerHTML = html; };
      document.body.innerHTML = html;
      document.addEventListener('click', event => {
        if (event.target.id !== 'allow') return;
        event.preventDefault();
        window.clicks++;
        document.querySelectorAll('button').forEach(b => { b.disabled = true; });
      });
    }, markup(provider));
    const run = { thread_id: '__worker', turn_id: 'turn_' + provider + '_handoff',
      ...(provider === 'muse' ? { status: 'running' } : { state: 'working' }) };
    const state = { messages: [{ ...run, role: 'user', origin: 'mcp_worker', turn_status: 'working' }], runs: {}, interactions: [] };
    const history = createReviewHistory();
    const notices = [];
    const relay = createReviewRelay({ visit, interval: 200, notify: (_, __, c) => { if (c) notices.push(c.manual); } });
    t.after(relay.stop);
    const hub = { [provider]: { enabled: true }, [provider + 'Store']: { state }, reviewHistory: history, unattendedReview: () => true };
    relay.reconcile(hub);
    for (let i = 0; i < 70 && !history.read(provider, { thread_id: '__site__', turn_id: '__unattended__' })?.state?.match(/submitted|still_open/); i++) {
      await wait(100);
    }
    // Let idle scan run while disabled (must NOT settle), then switch to active turn and remount.
    await wait(450);
    state.runs = { __worker: run };
    relay.reconcile(hub);
    await wait(250);
    await page.evaluate(() => window.remount());
    for (let i = 0; i < 40 && !notices.length; i++) await wait(100);
    relay.stop();
    assert.equal(await page.evaluate(() => window.clicks), 1, provider + ' idle->active remount must click once');
    assert.deepEqual(notices, ['still_open'], provider + ' idle->active remount must report still_open');
    await page.close();
  }

  // 3. Slow close (disabled 5.5s > 4.8s then cleanly removed from DOM) settles to closed and allows a later identical request.
  const slowPage = await upstream(browser, 'gemini');
  t.after(() => slowPage.close());
  await slowPage.evaluate(html => {
    window.clicks = 0;
    window.mount = () => { document.body.innerHTML = html; };
    document.body.innerHTML = html;
    document.addEventListener('click', event => {
      if (event.target.id !== 'allow') return;
      event.preventDefault();
      window.clicks++;
      document.querySelectorAll('button').forEach(b => { b.disabled = true; });
      setTimeout(() => { document.body.innerHTML = ''; }, window.clicks === 1 ? 5500 : 120);
    });
  }, markup('gemini'));
  const slowRun = { thread_id: 'worker', turn_id: 'turn_gemini_slow_close', state: 'working' };
  const slowHistory = createReviewHistory();
  const slowNotices = [];
  const slowRelay = createReviewRelay({ visit, interval: 200, notify: (_, __, c) => { if (c) slowNotices.push(c.manual); } });
  t.after(slowRelay.stop);
  slowRelay.reconcile({
    gemini: { enabled: true },
    geminiStore: { state: { runs: { worker: slowRun }, messages: [{ ...slowRun, role: 'user', origin: 'mcp_worker', turn_status: 'working' }], interactions: [] } },
    reviewHistory: slowHistory,
    unattendedReview: () => true,
  });
  for (let i = 0; i < 90 && slowHistory.read('gemini', slowRun)?.state !== 'closed'; i++) await wait(100);
  assert.equal(slowHistory.read('gemini', slowRun)?.state, 'closed');
  assert.equal(await slowPage.evaluate(() => window.clicks), 1);
  assert.deepEqual(slowNotices, []);
  await slowPage.evaluate(() => window.mount());
  for (let i = 0; i < 40 && (await slowPage.evaluate(() => window.clicks)) < 2 && !slowNotices.length; i++) await wait(100);
  slowRelay.stop();
  assert.equal(await slowPage.evaluate(() => window.clicks), 2);
  assert.deepEqual(slowNotices, []);
});

test('background-restored Muse and idle hidden React 19 SSR tabs wake via focus emulation without stealing foreground focus', { timeout: 60000 }, async t => {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));

  const museSsrHtml = `<!doctype html><meta charset="utf-8"><title>Muse SSR</title>
    <div id="B:4">loading skeleton</div>
    <div hidden id="S:4"><div id="app-shell"></div></div>
    <script>
      window.__clicks = [];
      requestAnimationFrame(function () { window.$RT = performance.now(); });
      window.$RB = [];
      window.$RV = function (a) {
        window.$RT = performance.now();
        for (var i = 0; i < a.length; i += 2) {
          var b = a[i], s = a[i + 1];
          if (s.parentNode) s.parentNode.removeChild(s);
          if (b.parentNode) {
            while (s.firstChild) b.parentNode.insertBefore(s.firstChild, b);
            b.parentNode.removeChild(b);
          }
        }
        a.length = 0;
        function mountBadge() {
          if (document.visibilityState !== 'visible' || window.__mounted) return;
          window.__mounted = true;
          const root = document.getElementById('app-shell');
          root.innerHTML = '<div data-hatch-composer-root="true">'
            + '<div data-testid="hatch-inline-approval-card" data-hatch-background-approval-surface="true">'
            + '<span>1 项任务需要审核</span><button type="button" id="open-review">查看</button>'
            + '</div></div>';
          document.getElementById('open-review').onclick = () => {
            window.__clicks.push('openReview');
            root.innerHTML += '<section data-testid="hatch-inline-approval-card" data-hatch-single-approval="true" data-hatch-approval-surface="panel">'
              + '<div data-testid="approval-panel-header"><h3>网络请求</h3></div>'
              + '<div role="button" aria-expanded="false"><span>查看详情</span><p>POST example.com</p></div>'
              + '<button type="button" id="deny">拒绝</button>'
              + '<button type="button" data-hatch-approval-primary-action="true" id="allow">允许一次</button>'
              + '</section>';
            const disc = root.querySelector('div[role=button][aria-expanded=false]');
            disc.onclick = () => {
              window.__clicks.push('expand');
              disc.setAttribute('aria-expanded', 'true');
            };
            document.getElementById('allow').onclick = () => {
              window.__clicks.push('allow');
              root.innerHTML = '';
            };
          };
        }
        mountBadge();
        document.addEventListener('visibilitychange', mountBadge);
      };
      window.$RC = function (a, b) {
        var s = document.getElementById(b), target = document.getElementById(a);
        if (!s || !target) return;
        window.$RB.push(target, s);
        if (window.$RB.length === 2) {
          if ('number' !== typeof window.$RT) requestAnimationFrame(window.$RV.bind(null, window.$RB));
          else setTimeout(window.$RV.bind(null, window.$RB), 0);
        }
      };
      window.$RC('B:4', 'S:4');
    </script>`;

  // Simulate a tab whose React 19 streaming SSR markers (B:0/S:0) stay
  // un-revealed after load until Emulation.setFocusEmulationEnabled fires.
  const dotsStalledSsrHtml = `<!doctype html><meta charset="utf-8"><title>Dots SSR</title>
    <div id="B:0">loading skeleton</div>
    <div hidden id="S:0"><div id="dots-shell"></div></div>
    <script>
      window.__clicks = 0;
      window.__revealAfterWake = () => {
        const b = document.getElementById('B:0'), s = document.getElementById('S:0');
        if (s && b) {
          s.remove();
          while (s.firstChild) b.parentNode.insertBefore(s.firstChild, b);
          b.remove();
        }
        const shell = document.getElementById('dots-shell');
        shell.innerHTML = '<article data-talvt-turn-state="in_progress"><div data-codex-approval-surface="true" data-composer-request-card>'
          + '<bdi>WEB Companions</bdi><p>Read status</p><form><button type="button">Deny</button>'
          + '<button type="button" id="allow">Allow once</button></form></div></article>';
        document.getElementById('allow').onclick = () => { window.__clicks++; shell.innerHTML = ''; };
      };
    </script>`;

  const cloud = await chromium.launchPersistentContext('', {
    executablePath: process.env.CWEB_CHROMIUM_PATH,
    args: ['--no-sandbox', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port],
    serviceWorkers: 'block',
  });
  t.after(() => cloud.close());
  cloud.setDefaultTimeout(8000);
  await cloud.route('**/*', route => {
    const u = route.request().url();
    if (u === 'https://muse.ai/') return route.fulfill({ contentType: 'text/html', body: museSsrHtml });
    if (u === 'https://chatgpt.com/dots/ssr~idle') return route.fulfill({ contentType: 'text/html', body: dotsStalledSsrHtml });
    if (u === 'https://chatgpt.com/dots/clean~idle') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Dots Clean</title><main>idle</main>' });
    return route.abort();
  });

  const personal = cloud.pages()[0];
  await personal.setContent('<title>Personal tab</title><script>window.__blurs=0;window.addEventListener("blur",()=>window.__blurs++);document.addEventListener("visibilitychange",()=>{if(document.hidden)window.__blurs++;});</script>');
  await personal.bringToFront();

  const focusCalls = [];
  const RealSocket = globalThis.WebSocket;
  let onFocusEmulated = null;
  class SpySocket extends RealSocket {
    constructor(url, ...rest) {
      super(url, ...rest);
      this._url = String(url);
      this._focusIds = new Set();
      this.addEventListener('message', ({ data }) => {
        try {
          const pkt = JSON.parse(data);
          if (this._focusIds.has(pkt.id)) {
            const rec = focusCalls.find(c => c.url === this._url && c.id === pkt.id);
            if (rec) rec.ok = !pkt.error;
            if (!pkt.error && onFocusEmulated) onFocusEmulated(this._url);
          }
        } catch {}
      });
    }
    send(payload) {
      try {
        const pkt = JSON.parse(payload);
        if (pkt.method === 'Emulation.setFocusEmulationEnabled') {
          this._focusIds.add(pkt.id);
          focusCalls.push({ url: this._url, id: pkt.id, enabled: pkt.params?.enabled, ok: null });
        }
      } catch {}
      return super.send(payload);
    }
  }

  const visit = createReviewSurface({ cloudBrowserRawCdpPort: port, cloudBrowserCompanionPaths: { dots: '/dots/ssr~idle' } }, { Socket: SpySocket });

  // Scenario A: Active Muse turn opens https://muse.ai/ via Target.createTarget({ background: true }).
  // Focus emulation must be sent & accepted by Chromium on the restored Muse tab, unblocking
  // badge openReview -> detail expand -> allow while Personal tab stays undisturbed.
  const museRun = { thread_id: 'main', turn_id: 'turn_muse_ssr_bg', status: 'waiting_hook' };
  const museState = {
    runs: { main: museRun },
    messages: [{ role: 'user', thread_id: 'main', turn_id: 'turn_muse_ssr_bg', turn_status: 'pending' }],
    interactions: [],
  };
  const museHistory = createReviewHistory();
  const museNotices = [];
  const museRelay = createReviewRelay({ visit, interval: 250, notify: (_, __, c) => { if (c) museNotices.push(c); } });
  t.after(museRelay.stop);
  const newPagePromise = cloud.waitForEvent('page');
  museRelay.reconcile({
    muse: { enabled: true },
    museStore: { state: museState },
    reviewHistory: museHistory,
    unattendedReview: () => true,
  });
  const restoredMuse = await newPagePromise;
  for (let i = 0; i < 80 && museHistory.read('muse', museRun)?.state !== 'closed'; i++) await wait(100);
  assert.equal(museHistory.read('muse', museRun)?.state, 'closed', 'background-restored Muse SSR tab must auto-allow to closed');
  assert.deepEqual(await restoredMuse.evaluate(() => window.__clicks), ['openReview', 'expand', 'allow']);
  assert.deepEqual(museNotices, []);
  assert.ok(focusCalls.some(c => c.enabled === true && c.ok === true),
    'Emulation.setFocusEmulationEnabled({ enabled: true }) must be sent and acknowledged by Chromium');
  assert.deepEqual(await personal.evaluate(() => ({ vis: document.visibilityState, blurs: window.__blurs })),
    { vis: 'visible', blurs: 0 }, 'foreground personal tab must never lose visibility or focus');
  museRelay.stop();
  await restoredMuse.close();

  // Scenario B: Idle site-auto on Muse keeps Muse awake via focus emulation without activating the tab.
  focusCalls.length = 0;
  const ver = await fetch('http://127.0.0.1:' + port + '/json/version').then(r => r.json());
  const ep = new URL(ver.webSocketDebuggerUrl);
  const bws = new WebSocket('ws://127.0.0.1:' + port + ep.pathname);
  await new Promise((resolve, reject) => { bws.onopen = resolve; bws.onerror = reject; });
  const bcall = (method, params = {}) => new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9);
    const onmsg = ({ data }) => {
      const m = JSON.parse(data);
      if (m.id === id) { bws.removeEventListener('message', onmsg); if (m.error) reject(m.error); else resolve(m.result); }
    };
    bws.addEventListener('message', onmsg);
    bws.send(JSON.stringify({ id, method, params }));
  });
  t.after(() => bws.close());

  const idleMusePageP = cloud.waitForEvent('page');
  await bcall('Target.createTarget', { url: 'https://muse.ai/', background: true });
  const idleMusePage = await idleMusePageP;
  await idleMusePage.waitForLoadState('load');
  const idleRelay = createReviewRelay({ visit, interval: 250 });
  t.after(idleRelay.stop);
  idleRelay.reconcile({
    muse: { enabled: true },
    museStore: { state: { runs: {}, messages: [], interactions: [] } },
    reviewHistory: createReviewHistory(),
    unattendedReview: () => true,
  });
  for (let i = 0; i < 80 && (await idleMusePage.evaluate(() => window.__clicks.length)) < 3; i++) await wait(100);
  assert.deepEqual(await idleMusePage.evaluate(() => window.__clicks), ['openReview', 'expand', 'allow']);
  assert.ok(focusCalls.some(c => c.enabled === true && c.ok === true), 'idle site-auto:muse must enable focus emulation');
  assert.equal(await personal.evaluate(() => window.__blurs), 0);
  idleRelay.stop();
  await idleMusePage.close();

  // Scenario C: Idle site-auto on Dots stays passive on normal hydrated tabs,
  // and only triggers focus emulation when stalled React 19 SSR markers (B:0/S:0) are detected on a hidden tab.
  focusCalls.length = 0;
  const cleanDotsPageP = cloud.waitForEvent('page');
  await bcall('Target.createTarget', { url: 'https://chatgpt.com/dots/clean~idle', background: true });
  const cleanDotsPage = await cleanDotsPageP;
  await cleanDotsPage.waitForLoadState('load');
  const cleanDotsRelay = createReviewRelay({ visit, interval: 250 });
  t.after(cleanDotsRelay.stop);
  cleanDotsRelay.reconcile({
    dots: { enabled: true },
    dotsStore: { state: { runs: {}, messages: [], interactions: [] } },
    reviewHistory: createReviewHistory(),
    unattendedReview: () => true,
  });
  await wait(450);
  assert.equal(focusCalls.length, 0, 'idle site-auto:dots on a normal hydrated tab must not force focus emulation');
  cleanDotsRelay.stop();
  await cleanDotsPage.close();

  const stalledDotsPageP = cloud.waitForEvent('page');
  await bcall('Target.createTarget', { url: 'https://chatgpt.com/dots/ssr~idle', background: true });
  const stalledDotsPage = await stalledDotsPageP;
  await stalledDotsPage.waitForLoadState('load');
  onFocusEmulated = () => { void stalledDotsPage.evaluate(() => window.__revealAfterWake?.()).catch(() => {}); };
  t.after(() => { onFocusEmulated = null; });
  const dotsRelay = createReviewRelay({ visit, interval: 250 });
  t.after(dotsRelay.stop);
  dotsRelay.reconcile({
    dots: { enabled: true },
    dotsStore: { state: { runs: {}, messages: [], interactions: [] } },
    reviewHistory: createReviewHistory(),
    unattendedReview: () => true,
  });
  for (let i = 0; i < 80 && (await stalledDotsPage.evaluate(() => window.__clicks)) < 1; i++) await wait(100);
  assert.ok(focusCalls.some(c => c.enabled === true && c.ok === true), 'stalled SSR on hidden Dots tab must trigger late wake');
  assert.equal(await stalledDotsPage.evaluate(() => window.__clicks), 1);
  assert.equal(await personal.evaluate(() => window.__blurs), 0);
  dotsRelay.stop();
  await stalledDotsPage.close();
});

test('Gemini parallel native cards learn distinct live pages then allow only their own turns', { timeout: 20000 }, async t => {
  const { createCompanionsHub } = await import('../../src/companions/hub.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { browser, config } = await environment(t);
  const root = await mkdtemp(join(tmpdir(), 'channel-review-'));
  const hub = createCompanionsHub({
    geminiSchedules: async () => [],
    config: { ...config, stateDir: root, geminiStateDir: join(root, 'gemini'),
      cloudBrowserCompanionPaths: { gemini: '/app/shared' } },
    unattendedReview: () => true,
    emailDoorbellTransport: async () => { throw Error('unexpected email'); },
  });
  await hub.init();
  const store = hub.geminiStore;
  const visit = createReviewSurface(config);
  const relay = createReviewRelay({ visit, interval: 300 });
  let unsubscribe;
  t.after(async () => {
    unsubscribe?.();
    relay.stop();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });
  const other = await upstream(browser, 'gemini', 'https://gemini.google.com/app/shared');
  const entries = [];
  for (const name of ['first', 'second']) {
    const r = store.channels.add({ title: name });
    const m = store.addUserMessage({ threadId: r.threadId, text: name });
    store.getPendingItems({ lane: r.id });
    const url = 'https://gemini.google.com/app/' + name;
    const page = await upstream(browser, 'gemini', url);
    await sharingPrompt(page);
    await page.evaluate(({ thread, turn }) => {
      const tail = document.querySelector('remy-confirmation-card-v2:last-of-type .detail-body > ul:last-child');
      tail.children[1].textContent = 'Thread id: ' + thread;
      tail.children[2].textContent = 'Turn id: ' + turn;
      document.getElementById('yes').onclick = () => {
        window.answers.push('yes');
        document.getElementById('yes').closest('remy-confirmation-card-v2').remove();
      };
    }, { thread: r.threadId, turn: m.turn_id });
    entries.push({ page, r, target: approvalSite('gemini', url).target });
  }
  unsubscribe = hub.gemini.subscribe(() => relay.reconcile(hub));
  for (let n = 0; n < 80; n++) {
    if ((await Promise.all(entries.map(e => e.page.evaluate(() => window.answers.length)))).every(Boolean)) break;
    await wait(100);
  }
  for (const { page, r, target } of entries) {
    assert.equal(store.state.runs[r.threadId].approval_target, target);
    assert.equal(store.channels.forThread(r.threadId).target, target);
    assert.deepEqual(await page.evaluate(() => window.answers), ['yes']);
    assert.doesNotMatch(JSON.stringify(hub.gemini.getSidebarState()), /\/app\//);
  }
  assert.deepEqual(await other.evaluate(() => window.answers), []);
});

test('unbound scoped Gemini channels auto-approve non-CWeb tool cards on unbound tabs and learn from collapsed CWeb cards without touching idle bound tabs', { timeout: 25000 }, async t => {
  const { createCompanionsHub } = await import('../../src/companions/hub.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { browser, config } = await environment(t);
  const root = await mkdtemp(join(tmpdir(), 'channel-unbound-auto-'));
  const hub = createCompanionsHub({
    geminiSchedules: async () => [],
    config: {
      ...config,
      stateDir: root,
      geminiStateDir: join(root, 'gemini'),
      geminiAgentMainDoorbellTag: '[CWEB-AGENT-DOORBELL]',
      cloudBrowserCompanionPaths: { gemini: '/app/shared' },
    },
    unattendedReview: () => true,
    emailDoorbellTransport: async () => { throw Error('unexpected email'); },
  });
  await hub.init();
  const store = hub.geminiStore;
  const visit = createReviewSurface(config, { geminiPath: hub.gemini.reviewPath });
  const relay = createReviewRelay({ visit, interval: 250 });
  let unsubscribe;
  t.after(async () => {
    unsubscribe?.();
    relay.stop();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });
  // 1. Bound idle shared tab has a card and must NOT be touched while unbound channels run.
  const other = await upstream(browser, 'gemini', 'https://gemini.google.com/app/shared');
  // 2. Unbound Gemini Agent (main) is running and its unbound tab pops a native non-CWeb tool card (no Thread/Turn id).
  store.addUserMessage({ threadId: 'main', text: 'browse example.com' });
  store.getPendingItems({ lane: 'agent' });
  const agentPage = await upstream(browser, 'gemini', 'https://gemini.google.com/app/agent-unbound');
  await agentPage.evaluate(() => {
    document.body.innerHTML = '<remy-confirmation-card-v2><h3>Cloud Browser</h3>'
      + '<div class="v2-body-content">Open https://www.example.com and read page title</div>'
      + '<div class="button-row"><button type="button" id="deny">不允许</button>'
      + '<button type="button" id="allow">允许</button></div></remy-confirmation-card-v2>';
    window.answers = [];
    for (const b of document.querySelectorAll('button')) b.onclick = () => {
      window.answers.push(b.id);
      b.closest('remy-confirmation-card-v2')?.remove();
    };
  });
  // 3. Unbound independent channel pops a COLLAPSED Cweb Chatgpt card hiding Thread/Turn behind a disclosure row.
  const ch = store.channels.add({ title: 'Collapsed' });
  const chMsg = store.addUserMessage({ threadId: ch.threadId, text: 'collapsed-card' });
  store.getPendingItems({ lane: ch.id });
  const collapsedUrl = 'https://gemini.google.com/app/collapsed-chat';
  const collapsedPage = await upstream(browser, 'gemini', collapsedUrl);
  await collapsedPage.evaluate(({ thread, turn }) => {
    window.answers = [];
    document.body.innerHTML = '<remy-confirmation-card-v2><gem-banner><section>'
      + '<div class="banner-title"><h3>Cweb Chatgpt ChatGPT Custom MCP Hub</h3></div>'
      + '<div class="v2-body-content"><div class="body-row"><p>要允许 Gemini 共享信息来完成任务吗？</p></div>'
      + '<div class="body-row body-row--disclosure" role="button" aria-expanded="false"><span>展开详情</span></div>'
      + '<div class="button-row"><button type="button" id="no">不允许</button><button type="button" id="yes">允许</button></div>'
      + '</div></section></gem-banner></remy-confirmation-card-v2>';
    const disclosure = document.querySelector('.body-row--disclosure');
    disclosure.onclick = () => {
      disclosure.setAttribute('aria-expanded', 'true');
      const details = document.createElement('div');
      details.className = 'detail-body';
      details.innerHTML = '<ul><li>工具：Post Reply or Proactive Alert</li><li>Companion: gemini</li>'
        + '<li>Content: done</li><li>Thread id: ' + thread + '</li><li>Turn id: ' + turn + '</li><li>Final: true</li></ul>';
      disclosure.after(details);
    };
    for (const b of document.querySelectorAll('button')) b.onclick = () => {
      window.answers.push(b.id);
      b.closest('remy-confirmation-card-v2')?.remove();
    };
  }, { thread: ch.threadId, turn: chMsg.turn_id });

  unsubscribe = hub.gemini.subscribe(() => relay.reconcile(hub));
  for (let n = 0; n < 80; n++) {
    const done = (await agentPage.evaluate(() => window.answers.length)) > 0
      && (await collapsedPage.evaluate(() => window.answers.length)) > 0;
    if (done) break;
    await wait(100);
  }
  assert.deepEqual(await agentPage.evaluate(() => window.answers), ['allow']);
  assert.deepEqual(await collapsedPage.evaluate(() => window.answers), ['yes']);
  const collapsedTarget = approvalSite('gemini', collapsedUrl).target;
  assert.equal(store.channels.forThread(ch.threadId).target, collapsedTarget);
  assert.equal(store.state.runs[ch.threadId].approval_target, collapsedTarget);
  assert.deepEqual(await other.evaluate(() => window.answers), []);
});

test('Gemini Agent and shared schedules credit their own auto approvals and leave an unrelated tab untouched', { timeout: 20000 }, async t => {
  const { createCompanionsHub } = await import('../../src/companions/hub.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { browser, config } = await environment(t);
  const root = await mkdtemp(join(tmpdir(), 'channel-pinned-'));
  const hub = createCompanionsHub({
    config: { ...config, stateDir: root, geminiStateDir: join(root, 'gemini'),
      geminiAgentMainDoorbellTag: '[CWEB-AGENT-DOORBELL]', cloudBrowserCompanionPaths: { gemini: '/app/ops' } },
    unattendedReview: () => true,
    geminiSchedules: async () => { throw Error('unexpected schedule lookup'); },
    emailDoorbellTransport: async () => { throw Error('unexpected email'); },
  });
  await hub.init();
  const store = hub.geminiStore;
  store.channels.bind('agent', '/app/agent');
  const visit = createReviewSurface(config, { geminiPath: hub.gemini.reviewPath });
  const relay = createReviewRelay({ visit, interval: 180 });
  let unsubscribe;
  t.after(async () => {
    unsubscribe?.();
    relay.stop();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });
  const entries = [];
  for (const [threadId, lane, chat] of [['main', 'agent', 'agent'], ['ops', 'scheduled', 'ops'], ['', '', 'other']]) {
    const url = 'https://gemini.google.com/app/' + chat;
    const page = await upstream(browser, 'gemini', url);
    await page.evaluate(name => {
      document.body.innerHTML = '<remy-confirmation-card-v2><h3>Cloud Browser</h3>'
        + '<div class="v2-body-content">Read example.com ' + name + '</div><div class="button-row">'
        + '<button type="button" id="no">不允许</button><button type="button" id="yes">允许</button></div></remy-confirmation-card-v2>';
      for (const b of document.querySelectorAll('button')) b.onclick = () => {
        window.answers.push(b.id);
        b.closest('remy-confirmation-card-v2').remove();
      };
    }, chat);
    if (threadId) {
      store.addUserMessage({ threadId, text: chat });
      store.getPendingItems({ lane });
      assert.equal(store.state.runs[threadId].approval_target, approvalSite('gemini', url).target);
    }
    entries.push({ page, run: store.state.runs[threadId] });
  }
  unsubscribe = hub.gemini.subscribe(() => relay.reconcile(hub));
  for (let i = 0; i < 80 && !entries.every(({ run }) => !run || hub.reviewHistory.read('gemini', run)?.auto_submitted === 1); i++) await wait(80);
  await wait(400);
  for (const { page, run } of entries) {
    assert.deepEqual(await page.evaluate(() => window.answers), run ? ['yes'] : []);
    if (run) assert.equal(hub.reviewHistory.read('gemini', run).auto_submitted, 1);
  }
});
