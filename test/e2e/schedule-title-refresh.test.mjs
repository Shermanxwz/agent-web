import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('target renames refresh only the link while preserving delete confirmation and an edit draft', {timeout:30000},async t=>{
  const child=spawn(process.execPath,['scripts/ui-fixture.mjs'],{env:{...process.env,CWEB_UI_FIXTURE:'1'},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}});
  const [chunk]=await once(child.stdout,'data'),origin=String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser=await chromium.launch({executablePath:process.env.CWEB_CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.goto(origin+'/?view=product');
  await page.waitForFunction(()=>Boolean(window.__cwebAppBridge));
  await page.evaluate(()=>{
    const setInterval=window.setInterval.bind(window);
    window.setInterval=(fn,ms,...args)=>{if(ms===5000)window.schedulePoll=fn;return setInterval(fn,ms,...args);};
    window.titleFixture={job:{id:'job-one',name:'Daily check',prompt:'Review results',model:'test-model',scope:'',project:'',
      kind:'cron',cron:'0 9 * * *',zone:'UTC',enabled:1,rev:1,next:Date.now()+60000,targetThreadId:'thread-a',targetThreadTitle:'Original name'}};
    window.__cwebAppBridge.getState=()=>({homeView:true});
    window.__cwebAppBridge.api=async route=>{
      const f=window.titleFixture;
      if(route.includes('?targets=1'))return {targets:[{id:'thread-a',title:f.job.targetThreadTitle}],nextCursor:null};
      if(route.endsWith('/history')) {
        if(f.defer)await new Promise(resolve=>{f.release=resolve;});
        return structuredClone({job:f.job,runs:[]});
      }
      return structuredClone({jobs:[f.job],projects:[],writable:true});
    };
    document.documentElement.lang='zh-CN';
    document.getElementById('modelSelect').replaceChildren(new Option('Test model','test-model'));
  });
  if (await page.locator('#sidebarToolkit.is-collapsed').count()) await page.locator('#toolkitToggle').click();
  await page.locator('#openSchedules').click();
  const panel=page.locator('#schedulePanel');
  await panel.getByText('Daily check',{exact:true}).click();
  await panel.getByText('尚未执行。可点击上方').waitFor();
  await panel.getByRole('button',{name:'删除',exact:true}).click();
  await page.evaluate(()=>{
    window.savedActions=document.querySelector('.schedule-actions');
    titleFixture.job.targetThreadTitle='Renamed conversation';schedulePoll();
  });
  await panel.getByRole('link',{name:'固定会话 · Renamed conversation · thread-a'}).waitFor();
  assert.equal(await panel.getByRole('button',{name:'确认删除',exact:true}).count(),1);
  assert.equal(await page.evaluate(()=>savedActions===document.querySelector('.schedule-actions')),true);
  assert.equal(await page.evaluate(()=>titleFixture.job.rev),1);
  await panel.getByRole('button',{name:'取消',exact:true}).click();
  await page.evaluate(()=>{titleFixture.defer=true;schedulePoll();});
  await page.waitForFunction(()=>typeof titleFixture.release==='function');
  await panel.getByRole('button',{name:'编辑',exact:true}).click();
  await panel.getByLabel('任务名称').fill('Unsaved draft');
  await page.evaluate(()=>{titleFixture.job.targetThreadTitle='Another rename';titleFixture.defer=false;titleFixture.release();});
  assert.equal(await panel.getByLabel('任务名称').inputValue(),'Unsaved draft');
  assert.equal(await panel.getByText('保存修改',{exact:true}).count(),1);
});
