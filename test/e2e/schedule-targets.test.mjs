import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('schedules select real paginated conversations, share a target, and preserve, change or clear the binding', {timeout:60000},async t=>{
  const child=spawn(process.execPath,['scripts/ui-fixture.mjs'],{env:{...process.env,CWEB_UI_FIXTURE:'1'},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}});
  const [chunk]=await once(child.stdout,'data'),origin=String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const browser=await chromium.launch({executablePath:process.env.CWEB_CHROMIUM_PATH,args:['--no-sandbox']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  await page.goto(origin+'/?view=product');
  await page.waitForFunction(()=>Boolean(window.__cwebAppBridge));
  await page.evaluate(()=>{
    window.scheduleFixture={jobs:[],requests:[],targetQueries:[],targetsFail:false,
      state:{currentThread:{id:'existing-thread-123',name:'运营复核',cwd:'/project'},homeView:false},
      candidates:[{id:'existing-thread-123',title:'运营复核',cwd:'/project'},{id:'second-thread-456',title:'库存检查',cwd:'/project'}]};
    window.__cwebAppBridge.getState=()=>window.scheduleFixture.state;
    window.__cwebAppBridge.api=async(route,options={})=>{
      const f=window.scheduleFixture,id=route.split('/')[3];
      if(route.includes('?targets=1')) {
        f.targetQueries.push(route);
        if(f.targetsFail)throw new Error('会话读取失败，请重试');
        if(route.includes('project=p2'))return {targets:[],nextCursor:null};
        return route.includes('cursor=page-two')?{targets:[f.candidates[1]],nextCursor:null}:{targets:[f.candidates[0]],nextCursor:'page-two'};
      }
      if(route.endsWith('/history'))return {job:f.jobs.find(j=>j.id===id),runs:[]};
      const body=options.body?JSON.parse(options.body):null;
      if(body)f.requests.push({method:options.method,body});
      if(options.method==='POST')f.jobs.push({...body,targetThreadTitle:f.candidates.find(c=>c.id===body.targetThreadId)?.title||'',id:'job-'+(f.jobs.length+1),scope:'collection-a',enabled:1,next:Date.now()+60000,rev:1});
      if(options.method==='PATCH')Object.assign(f.jobs.find(j=>j.id===id),body,{targetThreadTitle:f.candidates.find(c=>c.id===body.targetThreadId)?.title||'',rev:f.jobs.find(j=>j.id===id).rev+1});
      return {jobs:f.jobs,writable:true,projects:[{id:'p1',name:'运营项目'},{id:'p2',name:'其他项目'}],selectedProject:'p1'};
    };
    document.documentElement.lang='zh-CN';
    document.getElementById('modelSelect').replaceChildren(new Option('Codex','gpt-model'));
  });
  await page.locator('#menuToggle').click();
  if (await page.locator('#sidebarToolkit.is-collapsed').count()) await page.locator('#toolkitToggle').click();
  await page.locator('#openSchedules').click();
  const panel=page.locator('#schedulePanel');
  const fixed=panel.getByRole('button',{name:'绑定固定会话',exact:true});
  const fresh=panel.getByRole('button',{name:'每次新建会话',exact:true});
  const picker=panel.locator('.schedule-target-picker .sched-picker-trigger');
  const targetValue=()=>picker.evaluate(n=>n.value);
  async function create(name,targetId=null) {
    await panel.getByText('＋ 新建任务').click();
    assert.equal(await fresh.getAttribute('aria-pressed'),'true');
    if(targetId) {
      await fixed.click();
      await panel.getByText('已同步 1 个实时会话。').waitFor();
      assert.equal(await targetValue(),'existing-thread-123');
      await picker.click();
      await panel.getByText('加载更多会话').click();
      await panel.getByText('已同步 2 个实时会话。').waitFor();
      await panel.getByRole('option',{name:/库存检查/}).click();
      assert.equal(await targetValue(),targetId);
    }
    await panel.getByLabel('任务名称').fill(name);
    await panel.getByLabel('执行指令').fill('只汇报检查结果');
    await panel.getByRole('button',{name:'创建定时任务'}).click();
    await panel.getByText(name,{exact:true}).waitFor();
  }
  await create('默认新会话');
  assert.equal(await page.evaluate(()=>scheduleFixture.requests.at(-1).body.targetThreadId),null);
  assert.equal(await page.evaluate(()=>scheduleFixture.targetQueries.length),0);
  await create('早间任务','second-thread-456');
  await create('晚间任务','second-thread-456');
  assert.deepEqual(await page.evaluate(()=>scheduleFixture.jobs.slice(1).map(j=>j.targetThreadId)),['second-thread-456','second-thread-456']);
  assert.equal(await panel.getByText('固定 · 库存检查 · second-threa',{exact:true}).count(),2);
  await panel.getByText('早间任务',{exact:true}).click();
  const targetLink=panel.getByRole('link',{name:'固定会话 · 库存检查 · second-threa'});
  assert.equal(await targetLink.getAttribute('href'),origin+'/?collection=collection-a&notificationThread=second-thread-456');
  assert.equal(await panel.evaluate(n=>n.scrollWidth<=n.clientWidth),true);

  // A temporarily unavailable list must not silently clear an existing binding.
  await page.evaluate(()=>{scheduleFixture.state.homeView=true;scheduleFixture.targetsFail=true;});
  await panel.getByRole('button',{name:'编辑',exact:true}).click();
  await panel.getByText('会话读取失败，请重试',{exact:true}).waitFor();
  assert.equal(await targetValue(),'second-thread-456');
  await panel.getByLabel('任务名称').fill('早间复核');
  await panel.getByText('保存修改').click();
  assert.equal(await page.evaluate(()=>scheduleFixture.requests.at(-1).body.targetThreadId),'second-thread-456');
  await panel.getByText('早间复核',{exact:true}).click();
  await page.evaluate(()=>{scheduleFixture.targetsFail=false;});
  await panel.getByRole('button',{name:'编辑',exact:true}).click();
  await panel.getByText('已同步 1 个实时会话。').waitFor();
  await picker.click();
      await panel.getByText('加载更多会话').click();
  await panel.getByText('已同步 2 个实时会话。').waitFor();
  await panel.getByPlaceholder('按标题或会话 ID 筛选…').fill('运营');
  await panel.getByRole('option',{name:/运营复核/}).click();
  await panel.getByText('保存修改').click();
  assert.equal(await page.evaluate(()=>scheduleFixture.requests.at(-1).body.targetThreadId),'existing-thread-123');
  await panel.getByText('早间复核',{exact:true}).click();
  await panel.getByRole('button',{name:'编辑',exact:true}).click();
  await fresh.click();
  await panel.getByText('保存修改').click();
  assert.equal(await page.evaluate(()=>scheduleFixture.requests.at(-1).body.targetThreadId),null);
  await panel.getByText('＋ 新建任务').click();
  await fixed.click();
  await panel.getByText('已同步 1 个实时会话。').waitFor();
  assert.equal(await targetValue(),'');
  await panel.getByRole('button',{name:'执行项目'}).click();
  await panel.getByRole('option',{name:/其他项目/}).click();
  await panel.getByText('此范围内暂未找到可选会话。',{exact:true}).waitFor();
  assert.equal(await targetValue(),'');
  await picker.click();
  assert.equal(await panel.getByRole('option').count(),0);
  await page.keyboard.press('Escape');
  assert.equal(await panel.evaluate(n=>n.scrollWidth<=n.clientWidth),true);
  const queries=await page.evaluate(()=>scheduleFixture.targetQueries);
  assert.ok(queries.some(q=>q.includes('cursor=page-two')));
  assert.ok(queries.every(q=>q.includes('project=p1') || q.includes('project=p2')));
});
