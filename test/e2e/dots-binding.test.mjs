import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { DotsStore } from '../../src/companions/dots-store.mjs';

test('Dots settings disconnect marks setup as unbound across browsers, preserves history and accepts a fresh subscription', { timeout: 50000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'oweb-dots-binding-'));
  const portProbe = createServer().listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const store = new DotsStore({ stateDir: join(root, 'dots') });
  await store.init();
  const msg = store.addUserMessage({ text: 'local history marker' });
  store.upsertAssistantReply({ turnId: msg.turn_id, content: 'remains accessible', final: true });
  for (const name of ['message.created', 'interaction.responded']) {
    store.upsertSubscription({ principal:'fixture', name, callbackUrl: 'https://binding.invalid/endpoint', secret: randomUUID() });
  }
  await store.flush({ verify: true });
  const token = randomUUID();
  const child = spawn(process.execPath, ['src/server.mjs'], { env: {
    PATH: process.env.PATH, HOME: root, CWEB_HOST: '127.0.0.1', CWEB_PORT: String(port),
    CWEB_PUBLIC_ORIGIN: origin, CWEB_TOKEN: token, CWEB_REQUIRE_AUTH: '1',
    CWEB_DISABLE_CODEX: '1', CWEB_AGY_BIN: '/nonexistent', CWEB_DSH_BIN: '/nonexistent',
    CWEB_STATE_DIR: join(root, 'state'), CWEB_WORKSPACE: root,
    CWEB_CHATGPT_UPSTREAMS_FILE: join(root, 'none'),
    CWEB_DOTS_STATE_DIR: store.stateDir, CWEB_GEMINI_STATE_DIR: join(root, 'gemini'), CWEB_MUSE_STATE_DIR: join(root, 'muse'),
  }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '', browser;
  child.stderr.on('data', b => { errors += b; });
  t.after(async () => {
    await browser?.close();
    if (child.exitCode === null && !child.signalCode) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    await rm(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) assert.fail(errors);
    if ((await fetch(origin + '/api/session').catch(() => null))?.ok) break;
    await wait(100);
  }
  browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' });
  const url = origin + '/api/companions/dots/unbind';
  const api = context.request;
  const headers = { Origin: origin };
  assert.equal((await api.post(url, { headers })).status(), 401);
  assert.ok((await api.post(origin + '/api/login', { data: { token }, headers })).ok());
  assert.equal((await api.post(url, { headers: { Origin: 'https://other.invalid' } })).status(), 403);
  await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  const owner = await context.newPage(), other = await context.newPage();
  const pageErrors = [];
  for (const page of [owner, other]) {
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => pageErrors.push(e.message));
    await page.goto(origin);
    await page.locator('#openDots').waitFor();
    await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.eventSource?.readyState === 1);
  }
  const card = owner.locator('#companionCardDots');
  const disconnect = owner.locator('#companionDotsUnbindBtn');
  await owner.locator('#openAppSettings').click();
  await owner.locator('#settingsNavCompanions').click();
  await disconnect.waitFor();
  const writes = [];
  owner.on('request', r => { if (r.url() === url) writes.push(r.postDataJSON()); });
  for (const width of [1440, 320, 390]) {
    await owner.setViewportSize({ width, height: 840 });
    await disconnect.click();
    await owner.locator('#dotsDisconnectApply').waitFor();
    assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1));
    await owner.locator('#dotsDisconnectCancel').click();
  }
  assert.equal(writes.length, 0);
  // A foreground refresh started before the other window confirms must not
  // restore the former shortcut when the server event wins the race.
  const stale = await other.evaluate(async () => {
    const binding = await import('/dots-binding.js');
    const version = binding.dotsVersion;
    const { subscriptions } = await (await fetch('/api/dots/status')).json();
    return { version, subscriptions };
  });
  assert.equal(stale.subscriptions.bound, true);
  await disconnect.click();
  await owner.locator('#dotsDisconnectApply').click();
  await other.locator('#openDots[data-bound="false"]').waitFor();
  await other.evaluate(async ({ version, subscriptions }) => {
    const binding = await import('/dots-binding.js');
    binding.acceptDotsSubscriptions(subscriptions, version);
  }, stale);
  assert.equal(await other.locator('#openDots').isVisible(), true);
  assert.equal(await other.locator('#openDots').getAttribute('data-bound'), 'false');
  await disconnect.waitFor({ state: 'hidden' });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].confirm, true);
  assert.match(await owner.locator('#companionDotsBadge').innerText(), /未绑定|Unbound/);
  assert.equal(await owner.locator('#companionDotsPromptBtn').isVisible(), true);
  assert.equal(await other.locator('#openJarvis').isVisible(), true);
  assert.equal(await other.locator('#openGemini').isVisible(), true);
  await owner.locator('#companionDotsOpenBtn').click();
  await owner.locator('#dotsWorkspace').waitFor();
  await owner.getByText('remains accessible').waitFor();
  assert.ok(await owner.locator('#dotsSetupCard').isVisible());
  const saved = JSON.parse(await readFile(store.statePath, 'utf8'));
  assert.equal(saved.subscriptions.length, 0);
  assert.equal(saved.messages.length, 2);
  await other.evaluate(() => { localStorage.setItem('cweb_last_workspace', 'dots'); });
  await other.reload({ waitUntil: 'domcontentloaded' });
  await other.waitForFunction(() => window.__cwebAppBridge?.getState()?.eventSource?.readyState === 1
    && !localStorage.getItem('cweb_last_workspace')?.startsWith('dots'));
  await other.locator('#openGemini').waitFor();
  assert.equal(await other.locator('#openDots').isVisible(), true);
  assert.equal(await other.locator('#openDots').getAttribute('data-bound'), 'false');
  assert.equal(await other.locator('#dotsWorkspace').isVisible(), false);
  await other.evaluate(() => window.dispatchEvent(new CustomEvent('cweb:dots-event', {
    detail: { type: 'subscription', subscriptions: { activeCount: 1, events: ['interaction.responded'] } },
  })));
  assert.equal(await other.locator('#openDots').isVisible(), true);
  assert.equal(await other.locator('#openDots').getAttribute('data-bound'), 'false');
  await other.evaluate(() => window.dispatchEvent(new CustomEvent('cweb:dots-event', {
    detail: { type: 'subscription', subscriptions: { activeCount: 1, events: ['message.created'] } },
  })));
  await other.locator('#openDots[data-bound="true"]').waitFor();
  assert.deepEqual(pageErrors, []);
});
