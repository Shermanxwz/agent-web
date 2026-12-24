import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';

for (const profile of ['absent', 'configured', 'muse', 'dots', 'gemini']) {
  const enabled = profile === 'configured';
  const companions = Object.fromEntries(['dots', 'muse', 'gemini'].map(key => [key, enabled || profile === key]));
  test(`fresh workspace with optional integrations ${profile}`, { timeout: 45000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'agent-web-plugins-'));
    const cleanup = [() => rm(root, { recursive: true, force: true })];
    t.after(async () => {
      const errors = [];
      for (const close of cleanup.reverse()) {
        try { await close(); } catch (err) { errors.push(err); }
      }
      if (errors.length) throw new AggregateError(errors);
    });
    const summary = join(root, 'summary.env');
    await writeFile(summary, '# fixture\n', { mode: 0o600 });
    const upstreamRequests = [];
    const upstream = createServer((req, res) => {
      upstreamRequests.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, credits: 12, tags: [], result: { points_count: 0 } }));
    }).listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    cleanup.push(() => { upstream.closeAllConnections(); upstream.close(); });
    const base = 'http://127.0.0.1:' + upstream.address().port;
    const token = randomUUID();
    const env = {
      PATH: process.env.PATH, HOME: root, CWEB_HOST: '127.0.0.1', CWEB_PORT: '0',
      CWEB_TOKEN: token, CWEB_REQUIRE_AUTH: '1', CWEB_DISABLE_CODEX: '1',
      CWEB_AGY_BIN: '/nonexistent', CWEB_DSH_BIN: '/nonexistent', CWEB_WORKSPACE: root,
      CWEB_STATE_DIR: join(root, 'state'), CWEB_CHATGPT_UPSTREAMS_FILE: join(root, 'none'),
    };
    for (const [key, active] of Object.entries(companions)) {
      if (active) env['CWEB_' + key.toUpperCase() + '_STATE_DIR'] = join(root, key);
    }
    if (enabled) Object.assign(env, {
      CWEB_CLOUD_BROWSER_URL: base,
      CWEB_FLOW_MCP_URL: base, CWEB_MEMORYBRIDGE_SUMMARY_ENV_FILE: summary,
      CWEB_MEMORYBRIDGE_QDRANT_URL: base, CWEB_MEMORYBRIDGE_OLLAMA_URL: base,
    });
    const child = spawn(process.execPath, ['src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', errors = '';
    child.stdout.on('data', b => { stdout += b; });
    child.stderr.on('data', b => { errors += b; });
    cleanup.push(async () => {
      if (child.exitCode === null && !child.signalCode) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
    });
    const address = /listening on (http:\/\/127\.0\.0\.1:\d+)/;
    for (let i = 0; i < 200 && !address.test(stdout) && child.exitCode === null; i++) await wait(50);
    const origin = stdout.match(address)?.[1];
    assert.ok(origin, errors || 'No loopback listener');
    const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
    cleanup.push(() => browser.close());
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1536, height: 960 } });
    const api = context.request;
    const login = await api.post(origin + '/api/login', { data: { token }, headers: { Origin: origin } });
    assert.equal(login.status(), 200);
    const meta = await (await api.get(origin + '/api/meta')).json();
    assert.deepEqual(meta.plugins, {
      companions,
      memory: enabled, browser: enabled, flow: enabled, googleMonitor: false,
    });
    const requests = [], exceptions = [];
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const page = await context.newPage();
    page.on('pageerror', e => exceptions.push(e.message));
    page.on('request', r => requests.push(new URL(r.url()).pathname));
    page.setDefaultTimeout(9000);
    await page.goto(origin);
    await page.waitForFunction(() => window.__cwebAppBridge?.getState()?.eventSource?.readyState === 1);
    const ids = ['openDots', 'openJarvis', 'openGemini', 'openCloudBrowserTop', 'flowCreditsWrap',
      'memoryBridgeRoutingSection', 'settingsNavCompanions'];
    if (enabled) {
      for (const id of ids) {
        await page.waitForFunction(id => document.getElementById(id)?.hidden === false, id);
      }
      for (const id of ids.slice(0, 5)) assert.ok(await page.locator('#' + id).isVisible(), id);
      assert.equal(await page.locator('#openDots').getAttribute('data-bound'), 'false');
      assert.ok(upstreamRequests.includes('/status'), 'Flow status should use the local fixture');
    } else {
      // Wait for each settings module to finish registering its listeners.
      await page.locator('#openAppSettings').click();
      await page.waitForLoadState('load');
      const expected = [companions.dots, companions.muse, companions.gemini, false, false, false, profile !== 'absent'];
      for (const [index, id] of ids.entries()) {
        if (expected[index]) {
          await page.waitForFunction(id => document.getElementById(id)?.hidden === false, id);
        }
        assert.equal(await page.locator('#' + id).evaluate(el => el.hidden), !expected[index], id);
      }
      assert.deepEqual(requests.filter(path => /^\/api\/(flow\/credits|memorybridge-routing)/.test(path)), []);
      assert.equal((await api.get(origin + '/api/memorybridge-routing')).status(), 404);
      assert.deepEqual(upstreamRequests, []);
    }
    assert.deepEqual(requests.filter(path => /^\/api\/(colab-usage|gcloud-usage)/.test(path)), []);
    const overview = page.waitForResponse(r => new URL(r.url()).pathname === '/api/billing-overview');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('cweb:open-usage')));
    assert.equal((await overview).status(), 200);
    await page.locator('#multiPlatformUsageSection').waitFor({ state: 'attached' });
    for (const selector of ['#ubColabCard', '#ubGcloudCard', '#ubVercelCard', '#ubDeepSeekCard']) {
      assert.equal(await page.locator(selector).count(), 0, selector);
    }
    assert.deepEqual(exceptions, []);
  });
}
