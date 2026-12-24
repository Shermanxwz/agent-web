import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright-core';

const native = ['/usr/bin/dsh', '/usr/local/bin/dsh'].find(existsSync);
test('models panel uses the authenticated gateway, protects keys and reads real HTTP model metadata', { timeout: 75000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-provider-ui-'));
  const key = 'fixture-' + randomUUID();
  const fixture = createServer((req, res) => {
    if (req.url !== '/v1/models' || req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(401).end('private error body'); return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: Array.from({ length: 90 }, (_, i) => ({
      id: 'example/test-' + i, context_window: 234567, max_output_tokens: 4500,
      custom_beta: { a: 'text-only <script> example', b: 2026 }, input_modalities: ['text', 'image'],
    })) }));
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const upstream = 'http://127.0.0.1:' + fixture.address().port + '/v1';
  const temporary = createServer().listen(0, '127.0.0.1');
  await once(temporary, 'listening');
  const port = temporary.address().port;
  await new Promise(resolve => temporary.close(resolve));
  const token = randomUUID(), origin = 'http://127.0.0.1:' + port;
  const state = path.join(dir, 'state');
  await mkdir(state, { mode: 0o700 });
  const child = spawn(process.execPath, ['src/server.mjs'], {
    env: { PATH: process.env.PATH, HOME: dir, CWEB_HOST: '127.0.0.1', CWEB_PORT: String(port), CWEB_PUBLIC_ORIGIN: origin,
      CWEB_TOKEN: token, CWEB_REQUIRE_AUTH: '1', CWEB_STATE_DIR: state, CWEB_WORKSPACE: dir,
      CWEB_CHATGPT_UPSTREAMS_FILE: path.join(dir, 'not-installed'), CWEB_DISABLE_CODEX: '1',
      CWEB_AGY_BIN: '/nonexistent', CWEB_DSH_BIN: native || '/nonexistent', CWEB_SHARED_MCP: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let browser, log = '';
  child.stdout.on('data', b => { log += b; });
  child.stderr.on('data', b => { log += b; });
  t.after(async () => {
    await browser?.close();
    if (child.exitCode == null) { child.kill('SIGTERM'); await once(child, 'exit'); }
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 120; i++) {
    if ((await fetch(origin + '/api/session').catch(() => null))?.ok) break;
    assert.equal(child.exitCode, null, log);
    await delay(100);
  }
  browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 920 }, serviceWorkers: 'block' });
  await ctx.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort());
  const api = ctx.request;
  const route = origin + '/api/custom-providers';
  const headers = { Origin: origin };
  assert.equal((await api.get(route)).status(), 401);
  assert.ok((await api.post(origin + '/api/login', { data: { token }, headers })).ok());
  const initial = await api.get(route);
  assert.match(initial.headers()['cache-control'], /no-store/);
  assert((await initial.json()).presets.some(p => p.id === 'deepseek'));
  assert.equal((await api.post(route, { data: { action: 'delete', id: 'colab' }, headers: { Origin: 'https://foreign.invalid' } })).status(), 403);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.controlLoaded);
  await page.evaluate(() => document.getElementById('openAppSettings').click());
  await page.locator('#settingsNavModels').click();
  await page.locator('#customProviderAddBtn').click();
  const form = page.locator('#customProviderForm');
  const picker = form.locator('#customProviderPreset');
  await picker.selectOption('deepseek');
  assert(await form.locator('#customProviderBaseUrl').isHidden());
  assert.match(await form.locator('#customProviderRoute').innerText(), /api\.deepseek\.com/);
  await form.locator('#customProviderKey').fill('reset-on-change');
  await picker.selectOption('');
  assert.equal(await form.locator('#customProviderKey').inputValue(), '');
  await form.locator('#customProviderId').fill('local');
  await form.locator('#customProviderName').fill('测试接口');
  await form.locator('#customProviderBaseUrl').fill(upstream);
  await form.locator('#customProviderKey').fill(key);
  await form.locator('#customProviderSaveBtn').click();
  const card = page.locator('[data-provider="local"].custom-provider-card');
  await card.waitFor();
  assert.equal(await form.locator('#customProviderKey').inputValue(), '');
  assert.equal(await card.locator('.custom-provider-model').count(), 75);
  await card.getByRole('searchbox').fill('test-89');
  const row = card.locator('[data-model-id="example/test-89"]');
  await row.getByRole('button', { name: '详情' }).click();
  await row.locator('pre').waitFor();
  assert.match(await row.locator('pre').innerText(), /custom_beta/);
  assert.match(await row.locator('pre').innerText(), /<script>/);
  assert.equal(await row.locator('script').count(), 0);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForFunction(() => {
      const tab = document.querySelector('#settingsNavModels').getBoundingClientRect();
      const nav = document.querySelector('#appSettingsNav').getBoundingClientRect();
      return tab.left >= nav.left - 1 && tab.right <= nav.right + 1;
    });
    assert(await card.locator('.platform-auth-tag').isVisible());
    const fits = await page.evaluate(() => ['.app-settings-card', '#stPaneModels', '.custom-provider-card', '.custom-provider-models']
      .every(x => { const el = document.querySelector(x); return el.scrollWidth <= el.clientWidth + 1; }));
    assert(fits, 'no overflow at ' + width);
    if (process.env.CWEB_UI_ARTIFACT_DIR) await page.locator('#appSettingsModal .app-settings-card').screenshot({
      path: path.join(process.env.CWEB_UI_ARTIFACT_DIR, 'direct-' + width + '.png') });
  }
  await row.getByRole('checkbox').uncheck();
  await card.getByRole('button', { name: '保存模型' }).click();
  await page.waitForFunction(() => document.querySelector('.custom-provider-card .platform-auth-status')?.textContent.includes('89 / 90'));
  const snapshot = await (await api.get(route)).json();
  assert(!JSON.stringify(snapshot).includes(key));
  assert.equal(snapshot.providers[0].models.at(-1).enabled, false);
  assert(!snapshot.providers[0].models.at(-1).upstream);
  if (native) {
    await page.waitForFunction(() => document.querySelector('#modelSelect option[value="custom/local/example/test-1"]'));
    assert.equal(await page.locator('#modelSelect option[value="custom/local/example/test-89"]').count(), 0);
  }
  await card.getByRole('button', { name: '编辑' }).click();
  await form.locator('#customProviderKey').fill('invalid-key');
  await form.locator('#customProviderSaveBtn').click();
  await page.locator('#customProviderFeedback.is-error').waitFor();
  assert.match(await page.locator('#customProviderFeedback').innerText(), /401/);
  assert.equal(await form.locator('#customProviderKey').inputValue(), '');
  assert((await readFile(path.join(state, 'custom-providers.json'), 'utf8')).includes(key));
  assert.equal(log.includes(key), false);
  await form.locator('#customProviderCancelBtn').click();
  await page.locator('#customProviderAddBtn').click();
  await picker.selectOption('');
  await form.locator('#customProviderId').fill('manual');
  await form.locator('#customProviderBaseUrl').fill(upstream);
  await form.locator('#customProviderManual').fill('example/model-a,example/model-b');
  await form.locator('#customProviderKey').fill('no-discovery');
  await form.locator('#customProviderSaveBtn').click();
  await page.locator('[data-provider="manual"].custom-provider-card').waitFor();
  const manual = (await (await api.get(route)).json()).providers.find(p => p.id === 'manual');
  assert.deepEqual(manual.models.map(m => m.id), ['example/model-a', 'example/model-b']);
  assert.equal(manual.source, 'manual');
  await page.locator('#customProviderAddBtn').click();
  await form.locator('#customProviderKey').fill('unused-test-key');
  await page.locator('#closeAppSettings').click();
  assert.equal(await form.locator('#customProviderKey').inputValue(), '');
  assert.deepEqual(errors, []);
});
