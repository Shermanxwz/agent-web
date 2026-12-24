import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { DotsStore } from '../../src/companions/dots-store.mjs';
import { GeminiStore } from '../../src/companions/gemini-store.mjs';
import { MuseStore } from '../../src/companions/muse-store.mjs';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

// Full local gateway + disposable CDP browser. The companion pages are
// fulfilled locally, and the temporary push database has no subscribers.
test('the OWeb switch controls all three workers, with silent success and one push per stuck card', { timeout: 80000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'oweb-review-settings-'));
  const port = await freePort();
  const cdp = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const token = randomUUID();
  const home = join(root, 'home');
  const stateDir = join(root, 'state');
  const sites = {
    dots: [DotsStore, 'https://chatgpt.com/dots/test~owner'],
    muse: [MuseStore, 'https://muse.ai/chats/test'],
    gemini: [GeminiStore, 'https://gemini.google.com/app/test'],
  };
  const admin = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ running: true, activeViewers: 0 }));
  }).listen(0, '127.0.0.1');
  await once(admin, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH,
    args: ['--no-sandbox', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + cdp,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  let child, db;
  const stop = async () => {
    if (child && child.exitCode === null && !child.signalCode) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
  };
  t.after(async () => {
    db?.close();
    await browser.close();
    await stop();
    admin.close();
    await rm(root, { recursive: true, force: true });
  });
  const env = {
    HOME: home, PATH: process.env.PATH, CWEB_HOST: '127.0.0.1', CWEB_PORT: String(port),
    CWEB_PUBLIC_ORIGIN: origin, CWEB_REQUIRE_AUTH: '1', CWEB_TOKEN: token,
    CWEB_DISABLE_CODEX: '1', CWEB_AGY_BIN: '/nonexistent/agy', CWEB_DSH_BIN: '/nonexistent/dsh',
    CWEB_CHATGPT_UPSTREAMS_FILE: join(root, 'unconfigured'),
    CWEB_STATE_DIR: stateDir, CWEB_WORKSPACE: root, CWEB_CLOUD_BROWSER_URL: 'https://viewer.invalid',
    CWEB_CLOUD_BROWSER_ADMIN_URL: 'http://127.0.0.1:' + admin.address().port,
    CWEB_CLOUD_BROWSER_ADMIN_TOKEN: 'fixture', CWEB_CLOUD_BROWSER_RAW_CDP_PORT: String(cdp),
  };
  const pages = {}, turns = {};
  for (const [provider, [Store, url]] of Object.entries(sites)) {
    const dir = join(root, provider);
    env['CWEB_' + provider.toUpperCase() + '_STATE_DIR'] = dir;
    const store = new Store({ stateDir: dir });
    await store.init();
    const message = store.addUserMessage({ threadId: 'worker', text: 'Test', origin: 'mcp_worker', taskId: 'test' });
    turns[provider] = message.turn_id;
    store.updateRunStatus({ threadId: 'worker', turnId: message.turn_id });
    await store.flush();
    const page = pages[provider] = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/*', r => r.request().url() === url
      ? r.fulfill({ contentType: 'text/html', body: '<!doctype html><body><script>window.clicks=[]</script></body>' })
      : r.abort());
    await page.goto(url);
  }

  let log = '';
  const start = async () => {
    child = spawn(process.execPath, ['src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', b => { log += b; });
    child.stderr.on('data', b => { log += b; });
    for (let n = 0; n < 100; ++n) {
      if (child.exitCode !== null) break;
      if ((await fetch(origin + '/api/session').catch(() => null))?.ok) return;
      await wait(100);
    }
    assert.fail(log);
  };
  await start();
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 }, locale: 'zh-CN', serviceWorkers: 'block' });
  await context.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort());
  const api = context.request;
  const post = (patch, headers = {}) => api.post(origin + '/api/control', { data: patch, headers: { Origin: origin, ...headers } });
  const get = async () => (await (await api.get(origin + '/api/control')).json()).control;
  const patch = { companionAutoAllow: true };
  const headers = { 'Sec-Fetch-Site': 'same-origin', 'X-OWeb-Review': '1' };
  assert.equal((await post(patch, headers)).status(), 401);
  assert.ok((await api.post(origin + '/api/login', { data: { token }, headers: { Origin: origin } })).ok());
  assert.equal((await get()).companionAutoAllow, false);
  assert.equal((await post(patch)).status(), 403);
  assert.equal((await post(patch, { ...headers, Origin: 'https://another.invalid' })).status(), 403);
  assert.equal((await post({ companionAutoAllow: 'true' }, headers)).status(), 400);
  assert.equal((await post({ webWriteEnabled: false })).status(), 200);
  assert.equal((await post(patch, headers)).status(), 409);
  assert.equal((await post({ webWriteEnabled: true })).status(), 200);
  const owner = await context.newPage();
  const second = await context.newPage();
  await second.addInitScript(() => localStorage.setItem('cweb_lang', 'en'));
  owner.setDefaultTimeout(8000);
  const errors = [];
  owner.on('pageerror', e => errors.push(e.message));
  await owner.goto(origin, { waitUntil: 'domcontentloaded' });
  await owner.waitForFunction(() => window.__cwebAppBridge?.getState()?.controlLoaded);
  await owner.locator('#openAppSettings').click();
  await owner.locator('#settingsNavCompanions').click();
  await second.goto(origin, { waitUntil: 'domcontentloaded' });
  await second.waitForFunction(() => window.__cwebAppBridge?.getState()?.controlLoaded);
  await second.locator('#openAppSettings').click();
  await second.locator('#settingsNavCompanions').click();
  assert.match(await second.locator('#companionAutoAllowNote').innerText(), /workers/);
  const toggle = owner.locator('#companionAutoAllowToggle');
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  assert.ok(await toggle.isEnabled());
  for (const width of [1440, 320, 390]) {
    await owner.setViewportSize({ width, height: 780 });
    await toggle.scrollIntoViewIfNeeded();
    assert.ok(await toggle.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth + 1 && r.height >= 42 && el.scrollWidth <= el.clientWidth + 1;
    }), 'switch fits at ' + width);
  }
  await toggle.click();
  await owner.waitForFunction(() => document.querySelector('#companionAutoAllowToggle').getAttribute('aria-checked') === 'true');
  await second.waitForFunction(() => document.querySelector('#companionAutoAllowToggle').getAttribute('aria-checked') === 'true');
  if (process.env.CWEB_UI_ARTIFACT_DIR) {
    await mkdir(process.env.CWEB_UI_ARTIFACT_DIR, { recursive: true });
    await owner.screenshot({ path: join(process.env.CWEB_UI_ARTIFACT_DIR, 'companion-review-phone.png') });
    await second.screenshot({ path: join(process.env.CWEB_UI_ARTIFACT_DIR, 'companion-review-desktop.png') });
  }
  await second.close();
  // Leave no OWeb UI running during either request. Reading a gateway
  // snapshot is optional and never starts a background decision.
  await owner.goto('about:blank');
  assert.equal((await get()).effectiveCompanionAutoAllow, true);
  assert.equal((await get()).autonomousMode, false);
  assert.equal(JSON.parse(await readFile(join(stateDir, 'control.json'), 'utf8')).companionAutoAllow, true);
  db = new DatabaseSync(join(stateDir, 'task-notifications.sqlite'), { readOnly: true });
  const alerts = () => db.prepare("SELECT thread, name FROM events WHERE status IN ('approval', 'completed') ORDER BY thread").all();
  const show = mode => Promise.all(Object.entries(pages).map(([provider, page]) => page.evaluate(({ mode, provider }) => {
    const tag = provider === 'gemini' ? 'remy-confirmation-card-v2' : 'section';
    document.body.innerHTML = '<' + tag + ' data-testid="mcp-approval" data-request-id="' + mode + '">'
      + '<h3>Cweb Chatgpt</h3><div class="v2-body-content">Read status ' + mode + '</div>'
      + '<button id="no">Deny</button><button id="yes">Allow</button></' + tag + '>';
    for (const b of document.querySelectorAll('button')) b.onclick = () => {
      window.clicks.push(b.id);
      // A disabled card is still pending. Simulate the website removing it
      // after a successful submission, while a stuck card remains visible.
      if (mode === 'ok') {
        const card = b.parentElement;
        for (const btn of card.querySelectorAll('button')) btn.disabled = true;
        setTimeout(() => card.remove(), 100);
      }
    };
  }, { provider, mode })));
  const check = async () => Promise.all(Object.keys(sites).map(async provider => {
    const res = await api.post(origin + '/api/cloud-browser/review', {
      data: { provider, threadId: 'worker', turnId: turns[provider] }, headers: { ...headers, Origin: origin },
    });
    assert.equal(res.status(), 200);
    return res.json();
  }));
  const waitForState = async state => {
    let reviews;
    for (let n = 0; n < 70; ++n) {
      reviews = await check();
      if (reviews.every(r => r.nativeReview?.state === state)) return;
      await wait(200);
    }
    assert.fail(JSON.stringify({ state, reviews, alerts: alerts(), log: log.slice(-1200) }));
  };
  await show('ok');
  await Promise.all(Object.values(pages).map(p => p.waitForFunction(() => window.clicks.length === 1)));
  await waitForState('closed');
  assert.deepEqual(alerts(), []);
  await show('stuck');
  await waitForState('still_open');
  await wait(10500); // also allow the independent Gemini fallback timer to fire
  assert.deepEqual(alerts().map(x => x.thread), ['dots:worker', 'gemini:worker', 'jarvis:worker']);
  assert.ok(alerts().every(x => !x.name.includes('Read status')));
  for (const page of Object.values(pages)) assert.deepEqual(await page.evaluate(() => window.clicks), ['yes', 'yes']);
  assert.equal((await post({ webWriteEnabled: false })).status(), 200);
  assert.equal((await get()).effectiveCompanionAutoAllow, false);
  assert.equal((await get()).companionAutoAllow, true);
  assert.equal((await post({ webWriteEnabled: true })).status(), 200);
  await owner.setViewportSize({ width: 1440, height: 950 });
  await owner.goto(origin, { waitUntil: 'domcontentloaded' });
  await owner.waitForFunction(() => window.__cwebAppBridge?.getState()?.controlLoaded);
  await owner.locator('#openAppSettings').click();
  await owner.locator('#settingsNavCompanions').click();
  await toggle.click();
  await owner.waitForFunction(() => document.querySelector('#companionAutoAllowToggle').getAttribute('aria-checked') === 'false');
  assert.equal((await get()).effectiveCompanionAutoAllow, false);
  assert.deepEqual(errors, []);
  await owner.close();
  assert.equal((await post(patch, headers)).status(), 200);
  await stop();
  await start();
  assert.equal((await get()).effectiveCompanionAutoAllow, true);
  await show('stuck');
  await waitForState('still_open');
  await wait(5600);
  assert.ok((await check()).every(r => r.reason === 'still_open' && !r.ticket));
  assert.deepEqual(alerts().map(x => x.thread), ['dots:worker', 'gemini:worker', 'jarvis:worker']);
  for (const page of Object.values(pages)) assert.deepEqual(await page.evaluate(() => window.clicks), ['yes', 'yes']);
  assert.equal((await post({ companionAutoAllow: false }, headers)).status(), 200);
});
