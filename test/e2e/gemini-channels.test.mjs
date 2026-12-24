import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createCompanionsHub } from '../../src/companions/hub.mjs';
import { approvalSite } from '../../src/companions/approval.mjs';
import { readGeminiScheduleRows } from '../../src/companions/gemini-schedule-pages.mjs';

test('desktop and mobile Gemini picker manages independent chats, synced tab titles and reversible upgrades without redundant menu actions', { timeout: 35000 }, async t => {
  const child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], { env: { ...process.env, CWEB_UI_FIXTURE: '1' } });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } });
  const [line] = await once(child.stdout, 'data');
  const origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  for (const width of [390, 1440]) {
    const stateDir = await mkdtemp(join(tmpdir(), 'channels-ui-'));
    const agent = { title: 'Auto response', path: '/app/agent', target: approvalSite('gemini', 'https://gemini.google.com/app/agent').target };
    const tabs = [agent];
    const hub = createCompanionsHub({
      config: { stateDir, geminiStateDir: join(stateDir, 'gm'), geminiAgentMainDoorbellTag: '[CWEB-AGENT-DOORBELL]',
        cloudBrowserCompanionPaths: { gemini: '/app/ops' },
        companionsPublicMcpUrl: 'https://test.invalid/companions/mcp' },
      emailDoorbellTransport: async () => { throw Error('unexpected mail'); },
      geminiTabs: async () => tabs,
      geminiSchedules: async () => [{ tag: '[CWEB-AGENT-DOORBELL]', url: 'https://gemini.google.com/app/agent' }],
    });
    await hub.init();
    t.after(async () => { await hub.close(); await rm(stateDir, { recursive: true, force: true }); });
    hub.geminiStore.createThread('Old');
    const page = await browser.newPage({ viewport: { width, height: 840 }, isMobile: width === 390 });
    page.setDefaultTimeout(4500);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async s => { window.copiedRule = s; },
    } }));
    await page.route('**/api/gemini/**', async route => {
      const req = route.request(), url = new URL(req.url());
      const result = url.pathname.endsWith('/config') ? { status: 200, data: { enabled: true, snapshot: hub.gemini.getSidebarState() } }
        : await hub.gemini.request(url.pathname.replace('/api/', '/v1/') + url.search, { method: req.method(), body: req.postDataJSON() || {} });
      return route.fulfill({ status: result.status, json: result.data });
    });
    await page.goto(origin + '/#gemini');
    // Redundant manual refresh & setup guide buttons are removed from all 3 companion topic menus.
    for (const removed of ['#jarvisMenuSync', '#dotsMenuSync', '#dotsMenuSetupGuide', '#geminiMenuSync', '#geminiMenuSetupGuide']) {
      assert.equal(await page.locator(removed).count(), 0, `${removed} should be removed`);
    }
    await page.click('#geminiScopePill');
    await page.locator('#geminiMenuThreadList [data-thread-id="main"]').waitFor();
    assert.equal(await page.locator('.topic-group-heading').count(), 2);
    await page.click('#geminiNewIndependent');
    const box = page.locator('dialog.gemini-channels');
    const shared = box.locator('[data-channel-id="scheduled"]');
    const main = box.locator('[data-channel-id="agent"]');
    const ops = hub.geminiStore.channels.byId.get('scheduled').target;
    await shared.locator('.gm-actions button').filter({ hasText: /更换审核页|Relink tab/ }).click();
    const sharedPicker = shared.locator('.gm-tab-picker select');
    assert.equal(await sharedPicker.inputValue(), ops);
    assert.match(await sharedPicker.locator('option:checked').textContent(), /未打开|Closed/);
    assert.equal(await shared.locator('.gm-tab-picker .gm-btn-primary').isDisabled(), true);
    await main.locator('button').filter({ hasText: /按信标匹配|Match by beacon/ }).click();
    await main.locator('.gm-review-pill.is-linked').waitFor();
    const seen = [];
    await page.route('**/api/cloud-browser/approval?*', route => {
      seen.push(new URL(route.request().url()).searchParams.get('target'));
      return route.fulfill({ json: { ok: true, mode: 'activated', url: 'https://viewer.invalid/' } });
    });
    await page.route('https://viewer.invalid/**', route => route.fulfill({ body: 'viewer' }));
    for (const [row, expected] of [[shared, ops], [main, agent.target]]) {
      await row.locator('.gm-actions button').filter({ hasText: /更换审核页|Relink tab/ }).click();
      const picker = row.locator('.gm-tab-picker select');
      assert.equal(await picker.inputValue(), expected);
      assert.equal(await picker.locator('option').count(), 1);
      assert.equal(await picker.isDisabled(), true);
      assert.ok((await row.locator('.gm-review-pill').textContent()).includes(expected.slice(-6)));
      await row.locator('.gm-view-page').click();
      await page.locator('dialog.companion-review iframe').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('dialog.companion-review').waitFor({ state: 'detached' });
    }
    assert.deepEqual(seen, [ops, agent.target]);
    tabs.push({ title: 'Link me', path: '/app/abc', target: approvalSite('gemini', 'https://gemini.google.com/app/abc').target });
    await box.locator('.gm-input').fill('Channel ' + width);
    await box.locator('.gm-input').press('Enter');
    await box.locator('.gm-tag').filter({ hasText: '[CWEB-GM-ch_' }).waitFor();
    const first = hub.geminiStore.state.channels[0];
    // Auto-copied on creation, with unique channel_id & onboarding steps shown.
    await page.waitForFunction(id => String(window.copiedRule || '').includes(id), first.id);
    const copied = await page.evaluate(() => window.copiedRule);
    assert.ok(copied.includes(first.id) && copied.includes('channel_id'));
    const card = box.locator(`.gm-card[data-channel-id="${first.id}"]`);
    assert.equal(await card.locator('.gm-steps').count(), 1);
    // Bind open tab and verify synced tab title appears on the card.
    await card.locator('.gm-actions button').filter({ hasText: /绑定审核页|Link tab/ }).click();
    assert.equal(await card.locator('.gm-tab-picker select').inputValue(), '');
    assert.equal(await card.locator('.gm-tab-picker .gm-btn-primary').isDisabled(), true);
    await card.locator('.gm-tab-picker select').selectOption(tabs[1].target);
    await card.locator('.gm-tab-picker button').first().click();
    await card.locator('.gm-review-pill.is-linked').waitFor();
    assert.match(await card.locator('.gm-card-sub').textContent(), /Link me/);
    assert.equal(hub.geminiStore.channels.byId.get(first.id).path, '/app/abc');
    // Verify no horizontal overflow on desktop and mobile bottom sheet.
    assert.equal(await box.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1), true);
    await box.locator('.gm-close').click();
    assert.equal(await page.textContent('#geminiScopeLabel'), 'Channel ' + width);
    if (width > 700) {
      await page.goto(origin + '/?view=product');
      await page.evaluate(meta => {
        document.documentElement.lang = 'zh-CN';
        document.getElementById('modelSelect').replaceChildren(new Option('Gemini', meta.model));
        window.__cwebAppBridge.api = async route => {
          if (route.includes('targets=1')) return { targets: meta.threads, companion: 'gemini', companionMeta: meta };
          if (route.includes('preview=1')) return { ok: true, nextRuns: [Date.now() + 60000] };
          return { jobs: [], catalog: [{ engine: 'gemini', companion: true, label: 'Gemini',
            models: [{ id: meta.model, shortLabel: 'Gemini', ready: true }] }],
            companions: { gemini: { ...meta, online: true } }, writable: true, workspace: '' };
        };
        document.getElementById('openSchedules').click();
      }, hub.gemini.getScheduleMeta());
      const panel = page.locator('#schedulePanel');
      await page.locator('#newSchedule').click();
      await panel.getByText(/已同步 3 个实时会话/).waitFor();
      await panel.locator('.schedule-target-picker .sched-picker-trigger').click();
      assert.equal(await panel.locator('.sched-picker-group').count(), 2);
      assert.equal(await panel.getByRole('option').count(), 3);
      await panel.getByRole('option', { name: /Channel 1440/ }).click();
      assert.equal(await panel.locator('.schedule-target-picker .sched-picker-trigger').evaluate(b => b.value), 'gemini:' + first.threadId);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('Gemini schedule reader pairs enabled rows with their own trigger, ignoring prompt text and disabled rules', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const row = (chat, name) => '<div class="schedules-list-item">'
    + '<button type="button" class="schedules-list-item-primary-action"><span class="schedules-list-item-title">'
    + name + '</span></button><a class="go-to-thread-button" href="/app/' + chat + '"></a></div>';
  await page.route('**/*', r => r.fulfill({ contentType: 'text/html', body: '<meta charset="utf-8">'
    + '<section class="tasks-section"><h2 class="section-title">已启用</h2>'
    + row('ops', 'Operations') + row('auto', 'Auto response') + row('bad', 'Two filters') + '</section>'
    + '<section class="tasks-section"><h2 class="section-title">Paused</h2>' + row('paused', 'Old') + '</section>' }));
  await page.goto('https://gemini.google.com/scheduled');
  await page.evaluate(() => {
    const filters = ['subject:"[CWEB-GEMINI-DOORBELL]"', 'in:all subject:"[CWEB-AGENT-DOORBELL]"',
      'subject:"[CWEB-GM-ch_a]" OR subject:"[CWEB-GM-ch_b]"'];
    document.querySelectorAll('button').forEach((b, i) => {
      b.onclick = () => {
        const panel = document.createElement('scheduled-tasks-side-pane');
        panel.className = 'is-open';
        panel.innerHTML = '<input class="title-input"><div>subject:"[CWEB-GM-ch_spoof]"</div>'
          + '<div class="frequency-card"><div class="event-trigger-info"></div></div>'
          + '<span class="close-button"><button type="button">Close</button></span>';
        panel.querySelector('input').value = b.innerText;
        panel.querySelector('.event-trigger-info').textContent = filters[i];
        panel.querySelector('button').onclick = () => panel.remove();
        queueMicrotask(() => document.body.append(panel));
      };
    });
  });
  assert.deepEqual(await page.evaluate(readGeminiScheduleRows), [
    { tag: '[CWEB-GEMINI-DOORBELL]', url: 'https://gemini.google.com/app/ops' },
    { tag: '[CWEB-AGENT-DOORBELL]', url: 'https://gemini.google.com/app/auto' },
    { tag: '', url: 'https://gemini.google.com/app/bad' },
  ]);
  await page.goto('https://gemini.google.com/app/auto');
  assert.equal(await page.evaluate(readGeminiScheduleRows), null);
});
