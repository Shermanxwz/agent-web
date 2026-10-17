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

async function fixture(fn) {
  const state = { used: 31, reads: 0, writes: 0, hold: null };
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'GET') { state.writes++; res.writeHead(405).end(); return; }
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/api/usage') {
      state.reads++; const snapshot = usage(state.used);
      if (state.hold) await state.hold;
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ usage: snapshot })); return;
    }
    if (url.pathname === '/') {
      res.setHeader('content-type', 'text/html');
      res.end('<!doctype html><html><body><div id="sidebarUsage"></div><script type="module" src="/usage-meter.js"></script></body></html>'); return;
    }
    try {
      if (!['/usage-meter.js', '/usage-meter-core.js', '/usage-refresh.js'].includes(url.pathname)) throw Error();
      res.setHeader('content-type', 'text/javascript'); res.end(await fs.readFile(path.join(root, url.pathname)));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  try {
    await page.clock.install();
    await page.goto(`http://127.0.0.1:${server.address().port}`); await page.waitForLoadState('networkidle');
    await fn({ page, state });
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
}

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
