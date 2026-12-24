import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../../public/', import.meta.url));
const usage = used => ({ windows: [{ key: 'primary', usedPercent: used, windowDurationMins: 10080,
  resetsAt: Date.now() + 86400000 }], stale: false, at: Date.now() });

const colabModels = ['colab-max', 'colab-daily', 'colab-flash'].map(id => `custom/colab/${id}`);
const otherModels = ['gpt-6-astra', 'agy/gemini-4-argon', 'dsh/deepseek-flash', 'custom/other/qwen3.8-27b-cloud'];

async function fixture(fn, { modelControls = false } = {}) {
  const state = { used: 31, reads: 0, writes: 0, hold: null, platforms: null, colab: { state: 'stopped' }, powerActions: [] };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    if (req.method !== 'GET') {
      state.writes++;
      if (url.pathname === '/api/colab-power' && req.method === 'POST') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        state.powerActions.push(JSON.parse(Buffer.concat(chunks).toString()).action);
        state.colab = { state: 'stopped' };
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, ...state.colab })); return;
      }
      res.writeHead(405).end(); return;
    }
    if (url.pathname === '/api/colab-usage') {
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(state.colab)); return;
    }
    if (url.pathname === '/api/usage') {
      state.reads++; const snapshot = usage(state.used);
      if (state.hold) await state.hold;
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ usage: snapshot, platforms: state.platforms })); return;
    }
    if (url.pathname === '/api/billing-overview') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ at: Date.now(), usage: usage(state.used), platforms: state.platforms || {}, colab: state.colab, gcloud: null, deepseek: null }));
      return;
    }
    if (url.pathname === '/') {
      res.setHeader('content-type', 'text/html');
      const controls = modelControls
        ? `<select id="modelSelect">${[...otherModels, ...colabModels].map(model => `<option value="${model}">${model}</option>`).join('')}</select><div id="accountUsageModal"><button id="ubTabOverview" class="ub-tab is-active"></button><button id="ubTabCodex" class="ub-tab"></button><div id="ubPanelOverview" class="ub-panel is-active"></div><div id="ubPanelCodex" class="ub-panel hidden"></div></div><script type="module" src="/usage-billing.js"></script>`
        : '';
      res.end(`<!doctype html><html><body><div id="sidebarUsage"></div>${controls}<script type="module" src="/usage-meter.js"></script></body></html>`); return;
    }
    try {
      if (!['/usage-meter.js', '/usage-meter-core.js', '/usage-refresh.js', '/usage-billing.js', '/action-dialog.js', '/overlay-focus.js', '/colab-runtime.js', '/companion-identity.js', '/popover-layout.js'].includes(url.pathname)) throw Error();
      res.setHeader('content-type', 'text/javascript'); res.end(await fs.readFile(path.join(root, url.pathname)));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const page = await browser.newPage({ locale: 'en-US' });
  const pageErrors = [], failedModules = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('response', response => {
    if (new URL(response.url()).pathname.endsWith('.js') && response.status() >= 400) failedModules.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  try {
    await page.clock.install();
    await page.goto(`http://127.0.0.1:${server.address().port}`); await page.waitForLoadState('networkidle');
    assert.deepEqual(failedModules, [], 'quota fixture must serve all imported browser modules');
    assert.deepEqual(pageErrors, [], 'quota fixture must initialize without page errors');
    await fn({ page, state });
    assert.deepEqual(pageErrors, [], 'quota fixture must run without page errors');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
}

test('switching models never opens a Colab shutdown dialog or changes GPU power', { timeout: 60000 }, async () => {
  await fixture(async ({ page, state }) => {
    const restore = model => page.evaluate(model => {
      document.getElementById('modelSelect').value = model;
      window.dispatchEvent(new Event('cweb:models-rendered'));
    }, model);
    const setColab = async (mode, status = 'running') => {
      await page.waitForLoadState('networkidle');
      state.colab = { state: status, mode, balance: 100, gpuName: 'A100 80GB' };
      await page.evaluate(data => window.dispatchEvent(new CustomEvent('cweb:colab-status', { detail: data })), state.colab);
      await page.waitForLoadState('networkidle');
    };
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      for (const [index, mode] of ['max', 'daily', 'flash'].entries()) {
        await setColab(mode, mode === 'daily' ? 'booting' : 'running');
        await restore(colabModels[index]);
        for (const nextModel of [...otherModels, ...colabModels]) {
          await page.selectOption('#modelSelect', nextModel);
          assert.equal(await page.locator('.action-dialog').count(), 0, `switching ${colabModels[index]} -> ${nextModel} must not prompt`);
        }
      }
    }
    assert.equal(state.writes, 0, 'model switches must never call /api/colab-power');
    assert.deepEqual(state.powerActions, []);
  }, { modelControls: true });
});

test('Colab recovery stays distinct from GPU allocation across sidebar and Usage & Billing Colab card', { timeout: 60000 }, async () => {
  await fixture(async ({ page, state }) => {
    await page.evaluate(model => {
      localStorage.setItem('cweb_lang', 'zh');
      document.getElementById('modelSelect').value = model;
      window.dispatchEvent(new Event('cweb:models-rendered'));
    }, colabModels[2]);
    await page.evaluate(snapshot => window.dispatchEvent(new CustomEvent('cweb:rate-limits', { detail: snapshot })), usage(31));
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const now = Date.now() / 1000;
      state.colab = { state: 'booting', ready: false, mode: 'flash', balance: 850,
        gpuName: 'G4 96GB', bootStage: 'recovering', serverNow: now, bootStartedAt: now - 30 };
      await page.evaluate(data => window.dispatchEvent(new CustomEvent('cweb:colab-status', { detail: data })), state.colab);
      await page.waitForFunction(() => document.getElementById('ubColabStateBadge')?.textContent?.includes('模型恢复中'));
      assert.match(await page.locator('#ubColabStatusLine').textContent(), /设备仍在线/);
      assert.doesNotMatch(await page.locator('#ubColabStatusLine').textContent(), /分配/);
      assert.match(await page.locator('#ubColabPrimaryAction').textContent(), /模型恢复中/);
      assert.match(await page.locator('#ubColabModelFlash').textContent(), /模型恢复中/);
      assert.match(await page.locator('#sidebarUsage').textContent(), /模型恢复中/);
      assert.equal(await page.locator('#ubColabPrimaryAction').isDisabled(), true);
      assert.equal(await page.locator('#ubColabBtnStop').isDisabled(), false);
      state.colab = { ...state.colab, state: 'running', bootStage: null, ctxSize: 131072 };
      delete state.colab.ready; // Full billing responses omit the readiness-only flag.
      await page.evaluate(data => window.dispatchEvent(new CustomEvent('cweb:colab-status', { detail: data })), state.colab);
      await page.waitForFunction(() => document.getElementById('ubColabStatusLine')?.textContent?.includes('128K'));
      assert.match(await page.locator('#ubColabStatusLine').textContent(), /运行中/);
      assert.doesNotMatch(await page.locator('#sidebarUsage').textContent(), /恢复中/);
    }
    assert.deepEqual(state.powerActions, [], 'status changes must never allocate or stop a GPU');
  }, { modelControls: true });
});

test('entry and foreground get official current-account quota; visible pages keep it synchronized', { timeout: 60000 }, async () => {
  await fixture(async ({ page, state }) => {
    assert.equal(state.reads, 0, 'no unauthenticated startup quota request');
    await page.evaluate(() => window.dispatchEvent(new Event('cweb:app-ready')));
    await page.getByRole('button', { name: /69% left/ }).waitFor();
    state.used = 49; await page.clock.runFor(30001);
    await page.getByRole('button', { name: /51% left/ }).waitFor();
    await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }));
    const reads = state.reads; state.used = 57; await page.clock.runFor(30001); assert.equal(state.reads, reads);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.getByRole('button', { name: /43% left/ }).waitFor();
    assert.equal(state.writes, 0);
  });
});

test('an SSE quota notification is not overwritten by an older HTTP response', { timeout: 60000 }, async () => {
  await fixture(async ({ page, state }) => {
    let release;
    state.hold = new Promise(resolve => { release = resolve; });
    const request = page.waitForRequest(request => request.url().includes('/api/usage?refresh=1'));
    await page.evaluate(() => window.dispatchEvent(new Event('cweb:app-ready')));
    await request;
    await page.evaluate(snapshot => window.dispatchEvent(new CustomEvent('cweb:rate-limits', { detail: snapshot })), usage(83));
    await page.getByRole('button', { name: /17% left/ }).waitFor();
    const response = page.waitForResponse(response => response.url().includes('/api/usage?refresh=1'));
    release(); await response;
    await page.clock.runFor(1);
    await page.getByRole('button', { name: /17% left/ }).waitFor();
    assert.equal(state.writes, 0);
  });
});

test('Codex notification does not discard other platform refreshes', { timeout: 60000 }, async () => {
  await fixture(async ({ page, state }) => {
    let release;
    state.hold = new Promise(resolve => { release = resolve; });
    state.platforms = { at: Date.now(), agy: { ...usage(50), stale: false } };
    const request = page.waitForRequest(request => request.url().includes('/api/usage?refresh=1'));
    await page.evaluate(() => window.dispatchEvent(new Event('cweb:app-ready')));
    await request;
    await page.evaluate(snapshot => window.dispatchEvent(new CustomEvent('cweb:rate-limits', { detail: snapshot })), usage(83));
    const response = page.waitForResponse(response => response.url().includes('/api/usage?refresh=1'));
    release(); await response;
    await page.locator('.usage-mobile-toggle', { hasText: 'More' }).waitFor();
    assert.equal(await page.locator('.usage-mobile-grid').count(), 1, 'desktop multi-platform meter starts collapsed');
    await page.locator('.usage-mobile-toggle').click();
    await page.getByText('50% left', { exact: false }).waitFor();
    await page.getByText('17% left', { exact: false }).waitFor();
  });
});

test('Antigravity shows Gemini and Claude quota families under their own sub-headings', { timeout: 60000 }, async () => {
  await fixture(async ({ page, state }) => {
    const reset = Date.now() + 3600000;
    state.platforms = { at: Date.now(), agy: { authenticated: true, stale: false, at: Date.now(), windows: [
      { key: 'primary', group: 'gemini', groupLabel: 'Gemini', usedPercent: 1, windowDurationMins: 300, resetsAt: reset },
      { key: 'secondary', group: 'gemini', groupLabel: 'Gemini', usedPercent: 0, windowDurationMins: 10080, resetsAt: reset },
      { key: 'claude-primary', group: 'claude', groupLabel: 'Claude', groupDescription: 'Claude Opus, Claude Sonnet, GPT-OSS', usedPercent: 72, windowDurationMins: 300, resetsAt: reset },
      { key: 'claude-secondary', group: 'claude', groupLabel: 'Claude', usedPercent: 11, windowDurationMins: 10080, resetsAt: reset },
    ] } };
    await page.evaluate(() => {
      window.__openedUsageCount = 0;
      window.addEventListener('cweb:open-usage', () => { window.__openedUsageCount += 1; });
      window.dispatchEvent(new Event('cweb:app-ready'));
    });
    await page.getByRole('button', { name: /Claude 5 h 28% left/ }).waitFor();
    // Desktop starts collapsed in compact grid mode just like mobile; clicking toggle expands without opening modal.
    assert.equal(await page.locator('.usage-mobile-grid').count(), 1);
    assert.equal(await page.locator('.usage-subgroup-title').count(), 0);
    await page.locator('.usage-mobile-toggle', { hasText: 'More' }).click();
    assert.equal(await page.evaluate(() => window.__openedUsageCount), 0, 'toggling expand must not open usage modal');
    const text = await page.locator('#sidebarUsage').innerText();
    const order = ['OpenAI Codex', 'Google Antigravity', 'Gemini', '99% left', '100% left', 'Claude', '28% left', '89% left'];
    let at = -1;
    for (const part of order) { const next = text.indexOf(part, at + 1); assert.ok(next > at, `${part} after position ${at} in ${JSON.stringify(text)}`); at = next; }
    assert.equal(await page.locator('.usage-subgroup-title').count(), 2);
    assert.equal(await page.locator('.usage-subgroup-title').nth(1).getAttribute('title'), 'Claude Opus, Claude Sonnet, GPT-OSS');
    assert.equal(await page.locator('.is-warning').count(), 1);
    await page.locator('.usage-mobile-toggle', { hasText: 'Less' }).click();
    assert.equal(await page.locator('.usage-mobile-grid').count(), 1, 'clicking Less collapses back to compact grid');
    assert.equal(await page.evaluate(() => window.__openedUsageCount), 0, 'toggling collapse must not open usage modal');
    assert.equal(state.writes, 0);
  });
});
