import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

let child, browser, origin;
before(async () => {
  child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, CWEB_UI_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [line] = await once(child.stdout, 'data');
  origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(origin);
  browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'] });
});
after(async () => {
  await browser?.close();
  if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); }
});

test('Chromium parses a dark launch background independently of the saved Web theme', { timeout: 60000 }, async () => {
  for (const colorScheme of ['light', 'dark']) {
    const theme = colorScheme === 'light' ? 'dark' : 'light';
    const context = await browser.newContext({ colorScheme, viewport: { width: 390, height: 844 } });
    try {
      await context.addInitScript(value => localStorage.setItem('cweb_theme', value), theme);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(`${origin}/?view=product`);
      const session = await context.newCDPSession(page);
      const result = await session.send('Page.getAppManifest');
      assert.ok(result.url, 'Chromium discovers the manifest from the actual page');
      assert.deepEqual(result.errors.filter(error => error.critical), []);
      const colors = await page.evaluate(manifest => {
        const ctx = document.createElement('canvas').getContext('2d');
        return [manifest.backgroundColor, manifest.themeColor].map(color => {
          ctx.fillStyle = '#ff00ff'; ctx.fillStyle = color; return ctx.fillStyle;
        });
      }, result.manifest);
      assert.deepEqual(colors, ['#191b18', '#191b18']);
      const metadata = await page.request.get(result.url);
      assert.match(metadata.headers()['content-type'], /^application\/json/);
      const { icons } = await metadata.json();
      const dimensions = await page.evaluate(async entries => {
        return Promise.all(entries.map(async icon => {
          const image = new Image(); image.src = icon.src; await image.decode();
          return [image.naturalWidth, image.naturalHeight];
        }));
      }, icons);
      assert.deepEqual(dimensions, [[192, 192], [512, 512]]);
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'),
        theme === 'dark' ? '#191b18' : '#fcfcfa');
      await page.evaluate(() => window.cwebTheme.setPreference('system'));
      assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
      assert.deepEqual(errors, []);
      await session.detach();
    } finally { await context.close(); }
  }
});
