import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

let child, browser, origin;
const output = process.env.CWEB_UI_ARTIFACT_DIR || await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-runtime-ui-'));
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
  console.log('Runtime UI artifacts:', output);
});

async function prepare(page) {
  await page.goto(origin + '/?view=product');
  await page.evaluate(() => {
    const original = window.__cwebAppBridge.api;
    window.__runtimeCalls = 0; window.__runtimeMode = 'ok'; window.__runtimeResolvers = [];
    window.__runtimeBody = { workspace: '/home/tester/projects/跨平台工作区/long-directory-name/runtime', engines:
      [['codex', '0.169.0'], ['agy', '1.5.10'], ['dsh', '0.2.2-rc.1']].map(([id,version]) => ({ id, version, status: 'available', source: 'cli-version', checkedAt: 1794900000000 })) };
    window.__cwebAppBridge.api = async (...args) => {
      if (args[0] !== '/api/runtime-details') return original(...args);
      window.__runtimeCalls++;
      if (window.__runtimeMode === 'fail') throw Error('offline');
      if (window.__runtimeMode === 'defer') return new Promise(resolve => window.__runtimeResolvers.push(resolve));
      return window.__runtimeBody;
    };
  });
}
async function openSettings(page) {
  await page.evaluate(() => document.getElementById('openAppSettings').click());
  await page.locator('#appSettingsModal').waitFor({ state: 'visible' });
}

test('runtime versions are lazy, legible and aligned on desktop/mobile in both themes', { timeout: 90000 }, async () => {
  for (const [width,height] of [[1440,1000],[390,844],[320,568]]) for (const theme of ['dark','light']) {
    const context = await browser.newContext({ viewport: { width,height }, colorScheme: theme, isMobile: width < 760, hasTouch: width < 760 });
    try {
      await context.addInitScript(value => localStorage.setItem('cweb_theme',value),theme);
      const page = await context.newPage(), errors=[]; page.on('pageerror',e=>errors.push(e.message));
      await prepare(page); await openSettings(page);
      assert.equal(await page.evaluate(()=>window.__runtimeCalls),0,'opening settings alone does not spawn version probes');
      await page.locator('#settingsNavWorkspace').focus(); await page.keyboard.press('Enter');
      await page.locator('.runtime-engine[data-status="available"]').first().waitFor();
      assert.equal(await page.locator('.runtime-engine').count(),3);
      assert.equal(await page.locator('.runtime-engine[data-engine="dsh"] .runtime-engine-version').textContent(),'0.2.2-rc.1');
      const measure = await page.locator('#settingsEnvironment').evaluate(root => ({
        overflow: root.scrollWidth > root.clientWidth,
        rows: [...root.querySelectorAll('.runtime-engine')].map(row => {
          const label=row.querySelector('.runtime-engine-identity'),version=row.querySelector('.runtime-engine-version'),image=row.querySelector('img');
          return { labelRight:label.getBoundingClientRect().right, versionLeft:version.getBoundingClientRect().left,
            clipped: version.scrollWidth > version.clientWidth + 1 || label.scrollWidth > label.clientWidth + 1,
            image: image.complete && image.naturalWidth > 0 };
        }),
      }));
      assert.equal(measure.overflow,false);
      for (const row of measure.rows) { assert.ok(row.labelRight <= row.versionLeft); assert.equal(row.clipped,false);assert.ok(row.image); }
      await page.locator('#settingsEnvironment').screenshot({ path:path.join(output,`runtime-${width}-${theme}.png`) });
      await page.evaluate(()=>{document.documentElement.lang='en';});
      await page.waitForFunction(()=>document.getElementById('runtimeDetailsStatus').textContent.includes('native CLI'));
      assert.equal(await page.locator('.runtime-engine img').count(),3,'translation preserves platform icons');
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
});

test('runtime read errors retry; close/reopen and scope switches discard late replies', { timeout: 60000 }, async () => {
  const context=await browser.newContext({viewport:{width:390,height:844}});
  try {
    const page=await context.newPage();await prepare(page);
    await page.evaluate(()=>{window.__runtimeMode='fail'});await openSettings(page);
    await page.locator('#settingsNavWorkspace').click();await page.locator('#retryRuntimeDetails').waitFor({state:'visible'});
    assert.equal(await page.locator('.runtime-engine-version').first().textContent(),'读取失败');
    await page.evaluate(()=>{window.__runtimeMode='ok'});await page.locator('#retryRuntimeDetails').click();await page.locator('.runtime-engine[data-status="available"]').first().waitFor();
    await page.locator('#closeAppSettings').click();await page.evaluate(()=>{window.__runtimeMode='defer'});await openSettings(page);
    await page.waitForFunction(()=>window.__runtimeResolvers.length===1);
    await page.locator('#closeAppSettings').click();await page.evaluate(()=>{window.__runtimeMode='ok'});await openSettings(page);
    await page.locator('.runtime-engine[data-status="available"]').first().waitFor();
    await page.evaluate(()=>window.__runtimeResolvers.shift()({...window.__runtimeBody,workspace:'/stale'}));
    assert.notEqual(await page.locator('#settingsWorkspace').textContent(),'/stale');
    await page.locator('#closeAppSettings').click();await page.evaluate(()=>{window.__runtimeMode='defer'});await openSettings(page);
    await page.waitForFunction(()=>window.__runtimeResolvers.length===1);
    await page.evaluate(()=>{
      window.__runtimeMode='ok';window.__cwebAppBridge.getScope=()=>({collection:'remote'});
      window.__runtimeBody={workspace:'/remote/project',engines:[
        {id:'codex',status:'available',version:'0.170.0'}, {id:'agy',status:'disabled'},
        {id:'dsh',status:'unavailable',reason:'timeout'},
      ]};
      window.dispatchEvent(new CustomEvent('cweb:app-ready',{detail:{meta:{workspace:'/remote/project'}}}));
    });
    await page.waitForFunction(()=>document.querySelector('[data-engine="codex"] .runtime-engine-version').textContent==='0.170.0');
    await page.evaluate(()=>window.__runtimeResolvers.shift()({workspace:'/old-host',engines:[]}));
    assert.equal(await page.locator('#settingsWorkspace').textContent(),'/remote/project');
    assert.deepEqual(await page.locator('.runtime-engine-version').allTextContents(),['0.170.0','未启用','读取超时']);
  } finally {await context.close();}
});
