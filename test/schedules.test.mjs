import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Schedules, previewCronSchedule } from '../src/schedules.mjs';
import { ScheduleWorker } from '../src/schedule-worker.mjs';
import { SharedMcpRelay } from '../src/shared-mcp.mjs';

const base = { name:'Calendar',prompt:'Review progress',model:'agy/model',kind:'cron',cron:'0 9 * * *',zone:'Asia/Hong_Kong' };
test('claims the most recent missed slot once across two sqlite connections, and skips overlapping turns',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-schedules-'));
  let now=Date.parse('2026-01-01T00:00Z');
  const stores=[1,2].map(()=>new Schedules(path.join(dir,'jobs.db'),{now:()=>now}));
  t.after(()=>{for(const s of stores)s.close();fs.rmSync(dir,{recursive:true,force:true});});
  const [s,other]=stores, job=s.save('collection-a','project',base);
  assert.equal(job.next,Date.parse('2026-01-01T01:00Z'));
  now=Date.parse('2026-01-08T01:05Z');
  const r=s.claim();assert.ok(r);assert.equal(other.claim(),null);
  assert.equal(s.history(job.scope,job.id)[0].due,Date.parse('2026-01-08T01:00Z'));
  s.attach(r.id,'thread');s.accepted(r.id,'turn');
  now+=86400000;assert.equal(other.claim().overlap,true);
  assert.throws(()=>s.change('',job.id,'delete',job.rev),{status:404});
  assert.throws(()=>s.change(job.scope,job.id,'delete',job.rev),{status:409});
  const event={method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}};
  s.observe('',event);assert.ok(s.active(job.id));
  s.observe(job.scope,{...event,params:{...event.params,willRetry:true}});assert.ok(s.active(job.id));
  s.observe(job.scope,event);assert.ok(!s.active(job.id));
  assert.deepEqual(s.history(job.scope,job.id).map(r=>r.status),['skipped','completed']);
});
test('once, idempotent requests, optimistic editing, scopes and history retention',()=>{
  let now=Date.now();
  const s=new Schedules(':memory:',{now:()=>now});
  try {
    assert.throws(()=>s.save('','',{...base,zone:'Bad/Zone'}),{status:400});
    assert.throws(()=>s.save('','',{...base,cron:'* * * * * *'}),{status:400});
    const input={...base,kind:'once',at:now+1000,requestId:randomUUID()},j=s.save('','',input);
    now+=2000;
    assert.equal(s.save('','',input).id,j.id);
    const r=s.claim();s.attach(r.id,'tid');s.accepted(r.id,'one');
    s.observe('',{method:'turn/failed',params:{threadId:'tid',turn:{id:'one',status:'failed',error:{message:'engine error'}}}});
    assert.equal(s.job('',j.id).enabled,0);assert.equal(s.claim(),null);
    const run=s.history('',j.id)[0];assert.equal(run.detail,'engine error');assert.equal(run.model,base.model);
    assert.throws(()=>s.change('',j.id,'resume',j.rev),{status:409});
    assert.throws(()=>s.change('',j.id,'resume',s.job('',j.id).rev),{status:400});
    const job=s.save('col','project',{...base,cron:'* * * * *'},null,{enabled:false});
    s.change('col',job.id,'resume',job.rev);
    for(let i=0;i<65;i++){now+=60000;const run=s.claim();s.finish(run.id,'completed');}
    assert.equal(s.history('col',job.id).length,50);
    s.removeScope('col');assert.equal(s.list('col').length,0);assert.equal(s.list('').length,1);
  } finally {s.close();}
});
test('recurrences follow local time across DST',()=>{
  const s=new Schedules(':memory:',{now:()=>Date.parse('2026-03-07T15:01:00Z')});
  try {const j=s.save('','',{...base,zone:'America/New_York'});assert.equal(j.next,Date.parse('2026-03-08T13:00:00Z'));}finally{s.close();}
});
test('uncertain dispatch pauses the schedule and restart never replays prompts; terminal-before-ACK stays terminal',async()=>{
  let now=Date.now();const s=new Schedules(':memory:',{now:()=>now});
  try {
    const j=s.save('','',{...base,cron:'* * * * *'});now+=60000;
    const worker=new ScheduleWorker({store:s,dispatch:async r=>{
      s.attach(r.id,'t');throw Object.assign(Error('timeout'),{deliveryUncertain:true});
    },recover:async()=>null});
    await worker.tick();assert.equal(s.history('',j.id)[0].status,'unknown');assert.equal(s.job('',j.id).enabled,0);
    const second=s.save('','',{...base,kind:'once',at:now+1000});now+=2000;
    const claim=s.claim();s.recoverStarting();assert.equal(s.claim(),null);assert.equal(s.history('',second.id)[0].status,'unknown');
    const third=s.save('','',{...base,kind:'once',at:now+1000});now+=2000;
    const live=s.claim();s.attach(live.id,'fresh');
    s.observe('',{method:'turn/failed',params:{threadId:'fresh',turn:{id:'unrelated',status:'failed'}}});
    assert.equal(s.history('',third.id)[0].status,'starting');
    s.observe('',{method:'turn/completed',params:{threadId:'fresh',turn:{id:'right',status:'completed'}}});
    s.accepted(live.id,'right');assert.equal(s.history('',third.id)[0].status,'completed');assert.ok(claim.id);
  } finally{s.close();}
});
test('chat tool respects current shared MCP lease scope and write controls',async()=>{
  const relay=new SharedMcpRelay();let writes=0,closed=false;
  const lease={scheduleCreate:async arg=>{writes++;return {name:arg.name}},readOnly:false,writable:()=>true,abort:new AbortController(),policy:async()=>({closed})};
  const params={name:'schedule_create',arguments:{name:'demo'}};
  assert.ok((await relay.dispatch(lease,'tools/list')).tools.some(t=>t.name===params.name));
  assert.equal((await relay.dispatch(lease,'tools/call',params)).structuredContent.name,'demo');
  lease.readOnly=true;await assert.rejects(relay.dispatch(lease,'tools/call',params));
  lease.readOnly=false;closed=true;await assert.rejects(relay.dispatch(lease,'tools/call',params));assert.equal(writes,1);
});
test('pruneExecutions trims aged finished runs while keeping minKeepPerJob and unacknowledged unknown runs', () => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const s = new Schedules(':memory:', { now: () => now });
  try {
    const j = s.save('', '', { ...base, cron: '0 9 * * *' });
    for (let i = 0; i < 12; i++) {
      now += 86_400 * 1000;
      const run = s.claim();
      s.finish(run.id, 'completed');
    }
    now += 86_400 * 1000;
    const unk = s.claim();
    s.uncertain({ id: unk.id, job: j.id }, 'uncertain');
    // Advance 120 days; job stays paused so claim() never runs again.
    now += 120 * 86_400 * 1000;
    const pruned = s.pruneExecutions({ keepPerJob: 50, minKeepPerJob: 5, maxAgeMs: 90 * 86_400 * 1000, now });
    assert.equal(pruned, 8);
    const left = s.history('', j.id, 50);
    assert.equal(left.length, 5);
    assert.equal(left[0].status, 'unknown');
  } finally { s.close(); }
});
test('dots targetThreadId and observeTurn settle running and before-ACK executions', () => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const s = new Schedules(':memory:', { now: () => now });
  try {
    const j = s.save('', '', { ...base, model: 'dots/openai-dot', targetThreadId: 'dots:sample-studioalpha', targetThreadTitle: 'Studioalpha · 广告定时', cron: '0 9 * * *' });
    assert.equal(j.targetThreadId, 'dots:sample-studioalpha');
    const jMuse = s.save('', '', { ...base, model: 'muse/meta-muse', targetThreadId: 'muse:daily-audit', targetThreadTitle: 'Muse 巡检', cron: '0 9 * * *' }, null, { enabled: false });
    assert.equal(jMuse.targetThreadId, 'muse:daily-audit');
    const jGemini = s.save('', '', { ...base, model: 'gemini/google-gemini', targetThreadId: 'gemini:research', targetThreadTitle: 'Gemini 调研', cron: '0 9 * * *' }, null, { enabled: false });
    assert.equal(jGemini.targetThreadId, 'gemini:research');
    assert.throws(() => s.save('', '', { ...base, targetThreadId: 'other:bad' }));
    now += 86_400 * 1000;
    const run = s.claim();
    s.attach(run.id, 'dots:sample-studioalpha');
    // Terminal reply arriving before accepted() still settles cleanly once accepted
    assert.equal(s.observeTurn('dots:sample-studioalpha', 'turn_dots_early', 'completed', ''), true);
    s.accepted(run.id, 'turn_dots_early');
    assert.equal(s.history('', j.id, 1)[0].status, 'completed');
    // Normal running -> observeTurn settlement
    now += 86_400 * 1000;
    const run2 = s.claim();
    s.attach(run2.id, 'dots:sample-studioalpha');
    s.accepted(run2.id, 'turn_dots_normal');
    assert.equal(s.observeTurn('dots:sample-studioalpha', 'turn_dots_other', 'completed', ''), false);
    assert.equal(s.observeTurn('dots:sample-studioalpha', 'turn_dots_normal', 'completed', ''), true);
    assert.equal(s.history('', j.id, 1)[0].status, 'completed');
    // Real cron preview & manual triggerNow without disturbing next slot
    const prev = previewCronSchedule('25 0 * * *', 'Asia/Hong_Kong', { count: 3, now });
    assert.equal(prev.ok, true);
    assert.equal(prev.nextRuns.length, 3);
    assert.equal(previewCronSchedule('bad cron', 'Asia/Hong_Kong').ok, false);
    assert.equal(previewCronSchedule('25 0 * * *', 'Mars/Olympus').ok, false);
    const beforeNext = s.job('', j.id).next;
    const manual = s.triggerNow('', j.id, s.job('', j.id).rev);
    assert.equal(s.job('', j.id).next, beforeNext);
    assert.throws(() => s.triggerNow('', j.id, s.job('', j.id).rev)); // overlap rejected
    s.attach(manual.id, 'dots:sample-studioalpha');
    s.accepted(manual.id, 'turn_dots_manual');
    assert.equal(s.observeTurn('dots:sample-studioalpha', 'turn_dots_manual', 'completed', ''), true);
  } finally { s.close(); }
});

test('a timed-out heartbeat needs a matching failed execution and cannot cover activity after failure', t => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const store = new Schedules(':memory:', { now: () => now });
  t.after(() => store.close());
  const spec = { model: 'dots/openai-dot', timeoutMs: 35 * 60 * 1000 };
  const job = store.save('scope', 'project', { ...base, model: spec.model });
  const { id } = store.triggerNow(job.scope, job.id);
  const receipt = { id, thread: 'dots:main', turn: 'turn', updatedAt: now + 1000 };
  store.attach(id, receipt.thread);
  store.accepted(id, receipt.turn);
  now += spec.timeoutMs + 500;
  assert.equal(store.failedAfterTimeout(receipt, spec), false);
  store.finish(id, 'failed', 'timeout');
  assert.equal(store.failedAfterTimeout(receipt, spec), true);
  for (const patch of [
    { id: 'different' }, { thread: 'dots:other' }, { turn: 'new' },
    { updatedAt: NaN }, { updatedAt: now + 1 }, { updatedAt: now - spec.timeoutMs - 501 },
  ]) assert.equal(store.failedAfterTimeout({ ...receipt, ...patch }, spec), false);
  assert.equal(store.failedAfterTimeout(receipt, { ...spec, timeoutMs: spec.timeoutMs + 501 }), false);
  assert.equal(store.failedAfterTimeout(receipt, { ...spec, model: 'muse/meta-muse' }), false);
  assert.equal(store.history(job.scope, job.id)[0].status, 'failed');
});

test('late final companion receipt upgrades only timeout-unconfirmed failed runs matching the exact turn', t => {
  let now = Date.parse('2026-12-14T00:50:00Z');
  const store = new Schedules(':memory:', { now: () => now });
  t.after(() => store.close());
  const job = store.save('', '', {
    ...base,
    model: 'dots/openai-dot',
    targetThreadId: 'dots:sample-studiobeta',
    targetThreadTitle: 'Studiobeta · 广告定时',
  });
  // 1. Timeout-unconfirmed run receives a late final completion for the exact same turn
  const r1 = store.triggerNow('', job.id);
  store.attach(r1.id, 'dots:sample-studiobeta');
  store.accepted(r1.id, 'turn_dots_late');
  now += 35 * 60 * 1000 + 21_000;
  store.finish(r1.id, 'failed', 'OpenAI Dots 已有 35 分钟未收到进展，执行结果未确认。');
  assert.equal(store.history('', job.id, 1)[0].status, 'failed');

  // Unrelated turn on the same thread must NOT upgrade it
  now += 60_000;
  assert.equal(store.observeTurn('dots:sample-studiobeta', 'turn_dots_unrelated', 'completed', ''), false);
  assert.equal(store.history('', job.id, 1)[0].status, 'failed');

  // Exact matching turn final completion upgrades failed -> completed and updates finished timestamp
  now += 10 * 60 * 1000;
  assert.equal(store.observeTurn('dots:sample-studiobeta', 'turn_dots_late', 'completed', ''), true);
  const settled = store.history('', job.id, 1)[0];
  assert.equal(settled.status, 'completed');
  assert.equal(settled.finished, now);
  assert.equal(settled.detail, '延迟回执已送达');

  // 2. Expired-receipt timeout also upgrades on matching late final completion
  now += 60_000;
  const r2 = store.triggerNow('', job.id);
  store.attach(r2.id, 'dots:sample-studiobeta');
  store.accepted(r2.id, 'turn_dots_expired');
  now += 10 * 60 * 1000;
  store.finish(r2.id, 'failed', '回执已过期，执行结果未确认。');
  now += 5 * 60 * 1000;
  const starting = store.triggerNow('', job.id);
  assert.equal(store.observeTurn('dots:sample-studiobeta', 'turn_dots_expired', 'completed', ''), true);
  store.accepted(starting.id, 'turn_dots_next');
  assert.deepEqual(store.history('', job.id, 2).map(r => r.status), ['running','completed']);
  store.finish(starting.id, 'completed');

  // 3. Genuine non-timeout execution failure must NEVER be overwritten
  now += 60_000;
  const r3 = store.triggerNow('', job.id);
  store.attach(r3.id, 'dots:sample-studiobeta');
  store.accepted(r3.id, 'turn_dots_real_err');
  now += 30_000;
  store.finish(r3.id, 'failed', 'OpenAI Dots 报告执行失败');
  now += 30_000;
  assert.equal(store.observeTurn('dots:sample-studiobeta', 'turn_dots_real_err', 'completed', ''), false);
  assert.equal(store.history('', job.id, 1)[0].status, 'failed');
  assert.equal(store.history('', job.id, 1)[0].detail, 'OpenAI Dots 报告执行失败');
});
