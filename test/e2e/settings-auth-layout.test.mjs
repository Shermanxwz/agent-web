import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

let child, browser, origin;
const output = process.env.CWEB_UI_ARTIFACT_DIR || await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-auth-layout-'));
before(async () => {
  await fs.mkdir(output, { recursive: true });
  child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], { cwd: new URL('../../', import.meta.url),
    env: { ...process.env, CWEB_UI_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const [line] = await once(child.stdout, 'data'); origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]; assert.ok(origin);
  browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
});
after(async () => {
  await browser?.close();
  if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  console.log('Settings auth layout artifacts:', output);
});

test('account controls never cover names or statuses across OAuth states and phone/desktop sizes', { timeout: 120000 }, async () => {
  for (const width of [320, 390, 600, 1440]) for (const theme of ['dark', 'light']) {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme: theme, isMobile: width <= 600, hasTouch: width <= 600 });
    try {
      const page = await context.newPage(), errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await context.addInitScript(value => localStorage.setItem('cweb_theme', value), theme);
      // Load the actual account/provider renderers after the in-memory bridge is ready.
      await page.route(/\/(context-preferences|custom-providers|reasoning-visibility|colab-runtime|popover-layout)\.js(?:\?.*)?$/, async route => {
        const url = new URL(route.request().url());
        const entry = /context-preferences|custom-providers/.test(url.pathname);
        const body = entry && !url.search ? '' : await fs.readFile(new URL('../../public' + url.pathname, import.meta.url), 'utf8');
        await route.fulfill({ contentType: 'text/javascript', body });
      });
      await page.goto(origin + '/?view=product');
      await page.evaluate(async () => {
        const original = window.__cwebAppBridge.api;
        window.__authLayoutState = {
          codex: { authenticated: true, planType: 'pro', email: 'tester@example.com' },
          agy: { installed: true, authenticated: true, email: 'tester@long-account-domain.example.com' },
          models: [],
        };
        window.__cwebAppBridge.api = async (url, options) => {
          if (url.startsWith('/api/external-auth')) { if (options?.method === 'POST') throw Error('No real auth mutations in layout tests'); return window.__authLayoutState; }
          if (url === '/api/custom-providers') return { runnerInstalled: true, providers: [{ id: 'fixture', name: 'Harness', baseUrl: 'http://127.0.0.1:18812/v1', apiFormat: 'openai-responses', models: [{ id: 'example-model', enabled: true, efforts: ['low', 'high'] }] }] };
          return original(url, options);
        };
        await import('/context-preferences.js?layout'); await import('/custom-providers.js?layout');
        window.dispatchEvent(new CustomEvent('cweb:app-ready'));
        document.getElementById('openAppSettings').click();
      });
      await page.locator('#settingsNavModels').click();
      await page.locator('.custom-provider-card').waitFor();
      for (const language of ['zh', 'en']) {
        await page.evaluate(lang => { document.documentElement.lang = lang; }, language);
        for (const state of ['signed-out', 'pending', 'signed-in']) {
          await page.evaluate(state => {
            window.__authLayoutState.agy = { installed: true, authenticated: state === 'signed-in', pendingLogin: state === 'pending', authUrl: 'https://example.com/oauth', email: 'tester@long-account-domain.example.com' };
            window.__authLayoutState.codex.authenticated = state !== 'pending';
            document.getElementById('codexOAuthUrlLink').hidden = state !== 'pending';
            document.getElementById('refreshPlatformAuth').click();
          }, state);
          await page.waitForFunction(state => {
            const hidden = id => document.getElementById(id).hidden;
            return hidden('agyOAuthFlowBox') === (state !== 'pending') && hidden('agyOAuthLogoutBtn') === (state === 'signed-out');
          }, state);
          for (const [tab, selector] of [['Accounts', '#platformAuthSection .platform-auth-card'], ['Models', '.custom-provider-card']]) {
            await page.locator('#settingsNav' + tab).click();
            await page.locator(selector).first().waitFor({ state: 'visible' });
            const issues = await page.evaluate(selector => {
              const issues = [], box = node => node.getBoundingClientRect();
              for (const card of document.querySelectorAll(selector)) {
                const bounds = box(card), labels = [...card.querySelectorAll('.platform-auth-name, .platform-auth-status')].map(box);
                if (box(card.querySelector('.platform-auth-title-line')).width < Math.min(140, card.clientWidth - 24)) issues.push('squeezed name: ' + card.id);
                for (const node of card.querySelectorAll('.platform-auth-name, .platform-auth-status, button, select, input')) {
                  const rect = box(node); if (!rect.width || !rect.height) continue;
                  const name = node.id || node.className;
                  if (rect.left < bounds.left || rect.right > bounds.right + 1 || node.scrollWidth > node.clientWidth + 1) issues.push('clipped: ' + name);
                  if (node.matches('button, select')) {
                    if (labels.some(meta => rect.left < meta.right - 1 && rect.right > meta.left + 1 && rect.top < meta.bottom - 1 && rect.bottom > meta.top + 1)) issues.push('overlap: ' + name);
                    if (innerWidth <= 600 && rect.height < 44) issues.push('small target: ' + name);
                  }
                }
              }
              const modal = document.querySelector('.app-settings-card');
              if (modal.scrollWidth > modal.clientWidth + 1) issues.push('modal overflow');
              return issues;
            }, selector);
            assert.deepEqual(issues, [], `${width}/${theme}/${language}/${state}`);
          }
          if (language === 'zh' && state === 'signed-out') {
            await page.locator('#settingsNavAccounts').click();
            await page.locator('#platformAuthSection').scrollIntoViewIfNeeded();
            await page.locator('#platformAuthSection').screenshot({ path: path.join(output, `accounts-${width}-${theme}.png`) });
            await page.locator('#settingsNavModels').click();
            await page.locator('.custom-provider-card').screenshot({ path: path.join(output, `provider-${width}-${theme}.png`) });
          }
        }
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});
