import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('scheduled tasks and collection disclosure work at desktop and narrow touch widths', {timeout:60000}, async t=>{
  const child=spawn(process.execPath,['scripts/ui-fixture.mjs'],{env:{...process.env,CWEB_UI_FIXTURE:'1'},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}});
  const [chunk]=await once(child.stdout,'data'), origin=String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser=await chromium.launch({executablePath:process.env.CWEB_CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(()=>browser.close());
  for(const [width,height,theme] of [[1280,800,'light'],[390,844,'dark'],[320,600,'light']]){
    const page=await browser.newPage({viewport:{width,height},isMobile:width<700,hasTouch:width<700,colorScheme:theme});
    await page.goto(origin+'/?view=product');
    await page.evaluate(width=>{
      const jobs=[];window.__cwebAppBridge.api=async (route,options={})=>{
        if(route.endsWith('/history'))return {job:jobs[0],runs:[]};
        if(options.method==='POST')jobs.push({...JSON.parse(options.body),id:'job-one',scope:'',enabled:1,next:Date.now()+60000,rev:1});
        if(options.method==='PATCH') {
          const change=JSON.parse(options.body);
          Object.assign(jobs[0],change.action==='pause'?{enabled:0,next:null}:change,{rev:jobs[0].rev+1});
        }
        if(options.method==='DELETE')jobs.length=0;
        return {jobs,writable:true,projects:width===320?[{id:'p1',name:'第一个项目'},{id:'p2',name:'第二个项目'}]:[]};
      };
      document.documentElement.lang='zh-CN';
      document.getElementById('modelSelect').replaceChildren(width===390?new Option('正在读取…',''):new Option('Antigravity · Gemini','agy/test'));
    },width);
    if(width<700)await page.locator('#menuToggle').click();
    const nav=page.locator('#collectionNavigation');
    assert.equal(await nav.evaluate(n=>n.open),false);
    await page.locator('#toolkitQuickCollections').click();assert.equal(await nav.evaluate(n=>n.open),true);
    await page.locator('#toolkitQuickCollections').click();assert.equal(await nav.evaluate(n=>n.open),false);
    await page.locator('#openSchedules').click();
    const panel=page.locator('#schedulePanel');
    await panel.getByText('＋ 新建任务').click();
    if (width===390) {
      await page.evaluate(()=>{
        document.getElementById('modelSelect').replaceChildren(new Option('Antigravity · Gemini','agy/test'));
        window.dispatchEvent(new Event('cweb:models-rendered'));
      });
      assert.equal(await panel.getByRole('button',{name:'执行模型'}).evaluate(n=>n.value),'agy/test');
    }
    await panel.getByLabel('任务名称').fill('发布检查');
    await panel.getByLabel('执行指令').fill('检查项目测试结果并汇报');
    if(width===320) {
      const project=panel.getByRole('button',{name:'执行项目'});
      assert.equal(await project.evaluate(n=>n.value),'');
      await project.click();
      await panel.getByRole('option',{ name: /第二个项目/ }).click();
    }
    await panel.getByRole('button',{name:'每周',exact:true}).click();
    await panel.getByTitle('周一',{exact:true}).click();
    await panel.getByLabel('执行时间', {exact:true}).fill('09:00');
    assert.ok(await panel.evaluate(n=>n.scrollWidth<=n.clientWidth));
    const box=await panel.boundingBox();assert.ok(box.x>=0 && box.x+box.width<=width+1);
    await panel.getByRole('button',{name:'创建定时任务'}).click();
    await panel.locator('.schedule-row').click();
    await panel.getByText('尚未执行').waitFor();
    assert.match(await panel.innerText(),/周一 09:00/);
    if(width===320) await panel.getByText('项目 · 第二个项目').waitFor();
    await panel.getByRole('button',{name:'编辑',exact:true}).click();
    await panel.getByLabel('任务名称').fill('每周发布检查');
    await panel.getByText('保存修改').click();
    await panel.getByText('每周发布检查',{exact:true}).click();
    await panel.getByRole('button',{name:'暂停',exact:true}).click();
    await panel.getByText('已暂停').waitFor();
    await panel.getByRole('button',{name:'启用',exact:true}).waitFor();
    await panel.getByText('删除',{exact:true}).click();await panel.getByRole('button',{name:'确认删除',exact:true}).click();
    await panel.getByText('这里还没有定时任务。点击右上角新建').waitFor();
    await page.keyboard.press('Escape');assert.equal(await panel.evaluate(n=>n.open),false);
    await page.close();
  }
});

test('schedule run history paginates cleanly and displays deleted conversations honestly across desktop and mobile', {timeout:60000}, async t=>{
  const child=spawn(process.execPath,['scripts/ui-fixture.mjs'],{env:{...process.env,CWEB_UI_FIXTURE:'1'},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}});
  const [chunk]=await once(child.stdout,'data'), origin=String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser=await chromium.launch({executablePath:process.env.CWEB_CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(()=>browser.close());
  for(const [width,height,theme] of [[1280,800,'light'],[390,844,'dark'],[320,600,'light']]){
    const page=await browser.newPage({viewport:{width,height},isMobile:width<700,hasTouch:width<700,colorScheme:theme});
    await page.goto(origin+'/?view=product');
    await page.evaluate(()=>{
      const setIntervalOrig=window.setInterval.bind(window);
      window.setInterval=(fn,ms,...args)=>{if(ms===5000)window.schedulePoll=fn;return setIntervalOrig(fn,ms,...args);};
      const now=Date.now();
      const runs15=Array.from({length:15},(_,idx)=>({
        id:'run-'+(idx+1),
        job:'job-many',
        due:now-(idx+1)*3600_000,
        started:now-(idx+1)*3600_000,
        finished:now-(idx+1)*3600_000+45_000,
        model:'dots/openai-dot',
        status:'completed',
        detail:'第 '+(idx+1)+' 次复核完成',
        thread:idx<3?'dots:project-live':'01a00000-deleted-thread',
        threadExists:idx<3,
      }));
      const runsShort=runs15.slice(0,3).map((r,i)=>({...r,id:'short-'+(i+1),job:'job-short',thread:'t-alive',threadExists:true}));
      const jobMany={
        id:'job-many',name:'studioalpha · 广告复核',prompt:'检查广告',model:'dots/openai-dot',
        scope:'',project:'',kind:'cron',cron:'25 0 * * *',zone:'Asia/Shanghai',
        enabled:1,rev:1,next:now+3600_000,
        targetThreadId:'01a00000-deleted-thread',targetThreadTitle:'旧广告会话',targetThreadExists:false,
        last:runs15[0],
      };
      const jobShort={
        id:'job-short',name:'MemoryBridge · 月度整理',prompt:'整理记忆',model:'agy/test',
        scope:'',project:'',kind:'cron',cron:'15 4 1 * *',zone:'Asia/Shanghai',
        enabled:1,rev:1,next:now+86400_000,
        targetThreadId:'t-alive',targetThreadTitle:'MemoryBridge MCP',targetThreadExists:true,
        last:runsShort[0],
      };
      window.__schedState={runs15,runsShort,jobMany,jobShort};
      window.__cwebAppBridge.api=async(route,options={})=>{
        if(route==='/api/schedules/job-many/run'&&options.method==='POST'){
          runs15.unshift({
            id:'run-new',job:'job-many',due:Date.now(),started:Date.now(),finished:null,
            model:'dots/openai-dot',status:'running',detail:'刚刚派发',
            thread:'dots:project-live',threadExists:true,
          });
          return {ok:true,runId:'run-new',status:'starting'};
        }
        if(route==='/api/schedules/job-many/history')return {job:jobMany,runs:runs15};
        if(route==='/api/schedules/job-short/history')return {job:jobShort,runs:runsShort};
        return {jobs:[jobMany,jobShort],writable:true,projects:[]};
      };
      document.documentElement.lang='zh-CN';
      document.getElementById('modelSelect').replaceChildren(new Option('Antigravity · Gemini','agy/test'));
    });

    if(width<700)await page.locator('#menuToggle').click();
    await page.locator('#openSchedules').click();
    const panel=page.locator('#schedulePanel');

    // List view shows deleted bound conversation honestly
    await panel.locator('.sched-chip.is-deleted').waitFor();
    assert.match(await panel.locator('.sched-chip.is-deleted').innerText(),/绑定会话已删除/);

    // Open 15-run job -> page 1 shows 6 runs + deleted target badge (not a broken link)
    await panel.getByText('studioalpha · 广告复核').click();
    await panel.locator('.schedule-run').first().waitFor();
    assert.equal(await panel.locator('.sched-target-link').count(),0);
    assert.equal(await panel.locator('.sched-target-deleted').count(),1);
    assert.match(await panel.locator('.sched-target-deleted').innerText(),/固定会话已删除/);
    assert.equal(await panel.locator('.sched-history-count').innerText(),'15 条');
    assert.equal(await panel.locator('.sched-history-range').innerText(),'第 1–6 条');
    assert.equal(await panel.locator('.schedule-run').count(),6);
    // First 3 exist (clickable links), next 3 deleted (non-clickable badges)
    assert.equal(await panel.locator('.schedule-run-link').count(),3);
    assert.equal(await panel.locator('.schedule-run-deleted').count(),3);
    assert.equal(await panel.locator('.schedule-run-deleted').first().innerText(),'原会话已删除');

    // Pagination visibility adapts cleanly to viewport with zero horizontal overflow
    const pager=panel.locator('.schedule-pagination');
    assert.equal(await pager.isVisible(),true);
    if(width>=720){
      assert.equal(await panel.locator('.sched-page-numbers').isVisible(),true);
      assert.equal(await panel.locator('.sched-page-num').count(),3);
    }else{
      assert.equal(await panel.locator('.sched-page-status').isVisible(),true);
      assert.equal(await panel.locator('.sched-page-status').innerText(),'第 1 / 3 页');
    }
    assert.ok(await panel.evaluate(n=>n.scrollWidth<=n.clientWidth),`overflow at width=${width}`);

    // Navigate to Page 2 (all 6 deleted) & verify polling keeps current page
    await panel.getByRole('button',{name:'下一页'}).click();
    assert.equal(await panel.locator('.sched-history-range').innerText(),'第 7–12 条');
    assert.equal(await panel.locator('.schedule-run').count(),6);
    assert.equal(await panel.locator('.schedule-run-link').count(),0);
    assert.equal(await panel.locator('.schedule-run-deleted').count(),6);
    await page.evaluate(()=>window.schedulePoll?.());
    assert.equal(await panel.locator('.sched-history-range').innerText(),'第 7–12 条');

    // Navigate to Page 3 (remaining 3 items, Next disabled)
    await panel.getByRole('button',{name:'下一页'}).click();
    assert.equal(await panel.locator('.sched-history-range').innerText(),'第 13–15 条');
    assert.equal(await panel.locator('.schedule-run').count(),3);
    assert.equal(await panel.getByRole('button',{name:'下一页'}).isDisabled(),true);

    // Run now resets back to Page 1 so newly dispatched run is immediately visible
    await panel.getByRole('button',{name:'▶ 立即运行'}).click();
    await panel.getByText('第 1–6 条').waitFor();
    assert.equal(await panel.locator('.sched-history-count').innerText(),'16 条');
    assert.match(await panel.locator('.schedule-run').first().innerText(),/刚刚派发/);

    // Single-page job (3 runs <= 6) hides pagination bar completely
    await panel.getByRole('button',{name:'所有任务'}).click();
    await panel.getByText('MemoryBridge · 月度整理').click();
    await panel.locator('.schedule-run').first().waitFor();
    assert.equal(await panel.locator('.schedule-run').count(),3);
    assert.equal(await panel.locator('.sched-history-count').innerText(),'3 条');
    assert.equal(await panel.locator('.schedule-pagination').isVisible(),false);

    await page.close();
  }
});

test('schedule identity, workspace, filtering, and responsive picker follow live data', { timeout: 45000 }, async t => {
  const child = spawn(process.execPath, ['scripts/ui-fixture.mjs'], {
    env: { ...process.env, CWEB_UI_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } });
  const [line] = await once(child.stdout, 'data');
  const origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH, args: ['--no-sandbox'] });
  t.after(() => browser.close());

  for (const width of [320, 390, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: 740 }, hasTouch: width < 700, isMobile: width < 700,
      colorScheme: width === 390 ? 'dark' : 'light', reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(4500);
    await page.goto(origin + '/?view=product');
    const keys = ['muse', 'dots', 'gemini'];
    const sources = await page.evaluate(async keys => {
      document.documentElement.lang = 'zh-CN';
      const portraits = {};
      for (const key of keys) {
        const img = document.querySelector(`.sidebar-companions [data-companion-avatar="${key}"]`);
        await img.decode();
        portraits[key] = img.src;
      }
      const original = window.setInterval.bind(window);
      window.setInterval = (fn, ms, ...rest) => {
        if (ms === 5000) { window.pollSchedules = fn; return 0; }
        return original(fn, ms, ...rest);
      };
      const catalog = keys.map(engine => ({
        engine, label: 'Test ' + engine, companion: true, icon: '/stale-catalog.svg',
        models: [{ id: engine + '/test', shortLabel: engine, ready: true }],
      }));
      const jobs = Array.from({ length: 16 }, (_, i) => ({
        id: String(i), name: '任务' + i + 'x'.repeat(80), kind: 'cron', cron: '15 4 1 * *',
        zone: 'Asia/Shanghai', model: catalog[i % keys.length].models[0].id,
        enabled: i < 10 ? 1 : 0, next: i < 10 ? Date.now() + 60000 : null, rev: 1, prompt: '检查',
        targetThreadId: keys[i % keys.length] + ':test', targetThreadTitle: '长'.repeat(100),
      }));
      const companions = Object.fromEntries(keys.map(key => [key, { enabled: true, online: true }]));
      companions.muse.usage = { weeklyRemainingPercent: 0 };
      window.scheduleData = { jobs, catalog, companions, writable: true, workspace: '' };
      window.__cwebAppBridge.api = async route => {
        if (route.endsWith('/history')) {
          const job = jobs.find(row => row.id === route.split('/')[3]);
          return { job, companions, runs: [{ model: job.model, due: Date.now(), status: 'completed' }] };
        }
        if (route.includes('targets=1')) return { targets: [{ id: 'dots:test', title: '测试' }] };
        if (route.includes('preview=1')) return { ok: true, nextRuns: [Date.now() + 60000] };
        return structuredClone(window.scheduleData);
      };
      return portraits;
    }, keys);
    if (width < 700) await page.locator('#menuToggle').click();
    await page.locator('#openSchedules').click();
    const panel = page.locator('#schedulePanel');
    const fits = () => panel.evaluate(el => [el, el.querySelector('#scheduleContent'), ...el.querySelectorAll('.sched-picker-menu')].every(n => n.scrollWidth <= n.clientWidth));
    await panel.locator('.schedule-row').first().waitFor();
    assert.doesNotMatch(await panel.innerText(), /普通会话|Regular conversations/);
    assert.equal(await panel.locator('.schedule-scope').count(), 0);
    assert.match(await panel.innerText(), /周余 0%/);
    assert.equal(await panel.locator('.sched-zone').count(), 1);
    assert.match(await panel.locator('.schedule-row').first().innerText(), /每月 1 日 04:15/);
    assert.ok(await fits());
    for (const [i, key] of keys.entries()) {
      for (const sel of ['.sched-companion img', '.sched-filter-pill img', '.schedule-row img']) {
        assert.equal(await panel.locator(sel).nth(i).evaluate(n => n.src), sources[key]);
      }
    }
    const setDots = bound => page.evaluate(bound => {
      window.dispatchEvent(new CustomEvent('cweb:dots-event', { detail: {
        type: 'subscription', subscriptions: { activeCount: 1, events: [bound ? 'message.created' : 'interaction.responded'] },
      } }));
    }, bound);
    await setDots(false);
    await panel.locator('.sched-companion').nth(2).waitFor({ state: 'detached' });
    assert.equal(await panel.locator('.sched-companion').count(), 2);
    assert.equal(await panel.locator('[data-focus-key="engine:dots"]').count(), 1, 'existing jobs stay accessible');
    await panel.locator('#newSchedule').click();
    await panel.getByRole('button', { name: '执行模型' }).click();
    assert.equal(await panel.getByRole('option').count(), 2);
    assert.doesNotMatch(await panel.locator('.sched-picker-menu').innerText(), /dots/i);
    await page.keyboard.press('Escape');
    await panel.getByRole('button', { name: '所有任务' }).click();
    await panel.locator('.schedule-row').first().waitFor();
    await setDots(true);
    await panel.locator('.sched-companion').nth(2).waitFor();
    await panel.locator('[data-focus-key="engine:dots"]').click();
    assert.equal(await panel.locator('.schedule-row').count(), 5);
    // Paused tasks are collapsed by default under the paused summary bar, and expand on click.
    const pausedGroup = panel.locator('.sched-paused-group');
    assert.equal(await pausedGroup.evaluate(n => n.open), false);
    assert.match(await panel.locator('.sched-paused-summary').innerText(), /已暂停[\s\S]*2/);
    await panel.locator('.sched-paused-summary').click();
    assert.equal(await pausedGroup.evaluate(n => n.open), true);
    // The open property changes before the browser delivers the toggle event.
    // Wait for the same visible acknowledgement a user sees before forcing a poll.
    await pausedGroup.locator('.sched-paused-hint', { hasText: '收起' }).waitFor();
    assert.ok(await fits());
    await page.evaluate(() => {
      scheduleData.workspace = '工作区名称'.repeat(15);
      scheduleData.jobs[1].zone = 'Europe/Paris';
      scheduleData.companions.gemini.enabled = false;
      window.pollSchedules();
    });
    await panel.locator('.schedule-scope').waitFor();
    assert.equal(await pausedGroup.evaluate(n => n.open), true, 'a refresh retains the expanded paused rows');
    assert.match(await panel.innerText(), /项目集合 · 工作区名称/);
    assert.equal(await panel.locator('.sched-zone').count(), 0);
    assert.equal(await panel.locator('.sched-companion').count(), 2);
    assert.ok(await fits());
    const rows = panel.locator('.schedule-row');
    await rows.last().scrollIntoViewIfNeeded();
    const scrolled = await panel.locator('#scheduleContent').evaluate(el => el.scrollTop);
    await rows.last().click();
    for (const sel of ['.sched-detail-head img', '.schedule-run img']) {
      assert.equal(await panel.locator(sel).evaluate(n => n.src), sources.dots);
    }
    await panel.getByRole('button', { name: '所有任务' }).click();
    await rows.last().waitFor();
    assert.equal(await panel.locator('#scheduleContent').evaluate(el => el.scrollTop), scrolled);
    await rows.first().click();
    await panel.getByRole('button', { name: '编辑', exact: true }).click();
    assert.equal(await panel.locator('.schedule-target-picker img').evaluate(n => n.src), sources.dots);
    await panel.getByRole('button', { name: '执行模型' }).click();
    const options = panel.getByRole('option');
    for (const [i, key] of keys.entries()) {
      assert.equal(await options.nth(i).locator('img').evaluate(n => n.src), sources[key]);
    }
    assert.ok(await fits());
    if (width < 700) {
      await page.evaluate(() => document.documentElement.style.setProperty('--cweb-viewport-height', '360px'));
      const rect = await panel.locator('.sched-picker-menu').boundingBox();
      assert.ok(rect.y >= 0 && rect.y + rect.height <= 361);
    }
    await page.keyboard.press('Escape');
    assert.equal(await panel.locator('.sched-picker-menu').count(), 0);
    assert.ok(await panel.isVisible());
    await page.close();
  }
});
