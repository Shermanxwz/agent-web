import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildDshCompactionConfig } from '../src/custom-providers.mjs';
const binary = ['/usr/local/bin/dsh', '/usr/bin/dsh'].find(p => existsSync(p));
const root = binary ? path.resolve(path.dirname(realpathSync(binary)), '..', 'node_modules', '@deepseek-ai') : '';
const installed = existsSync(path.join(root, 'dsh-compaction-basic/lib/index.js'));

test('installed native Harness accepts small ceilings and compacts a 1M route at the configured token ceiling', { skip: !installed && 'Native Harness packages unavailable' }, async () => {
  const load = name => import(pathToFileURL(path.join(root, name, 'lib/index.js')));
  const [{ Context }, { default: Projections }, { default: Meter }, { default: Basic }, { Session }] = await Promise.all([
    load('cordis'), load('dsh-session-projection'), load('dsh-token-meter'), load('dsh-compaction-basic'), load('dsh-session'),
  ]);
  const target={provider:'deepseek-official',model:'deepseek-v4-pro',contextWindow:1048576};
  for (const thresholdTokens of [1000,8000,48000,200000]) {
    const ctx=new Context();ctx.plugin(Projections);ctx.plugin(Meter);
    await new Promise(resolve=>ctx.inject(['tokenMeter'],resolve));
    ctx.provide('llm');ctx.set('llm',{imageRequestPricing:()=>undefined,fileRequestText:()=>'',resolveModelInfo:async()=>({context:{contextWindow:target.contextWindow},defaultMaxTokens:65536})});
    const engine=new Basic(ctx,{...buildDshCompactionConfig({}, {enabled:true,thresholdTokens},target),auto:false});
    assert.ok(engine.config.retainRatio < engine.config.thresholdRatio);
    if(thresholdTokens!==200000)continue;
    const session=new Session('isolated-ceiling-fixture');
    session.append('turn/start',{turn:1});session.append('request/header',{header:{config:{provider:target.provider,model:target.model}}});
    for(let step=1;step<=100;step++){
      session.append('step/start',{turn:1,step});
      session.append('user/message',{role:'user',content:[{type:'text',text:'Retain the current task. '.repeat(100)}],source:{kind:'user'},id:`u-${step}`},{surfaceOp:'append'});
      session.append('assistant/message',{turn:1,step,message:{role:'assistant',content:[{type:'text',text:'Completed task step. '.repeat(100)}],source:{kind:'model',provider:target.provider,model:target.model},id:`a-${step}`},stream:[{type:'text-chunks',index:0,texts:['Completed task step. '.repeat(100)]}],usage:{inputTokens:step*2200,outputTokens:100,totalTokens:step*2200+100}},{surfaceOp:'append'});
      session.append('step/end',{turn:1,step});
    }
    let summaries=0;
    engine.summarize=async()=>{summaries++;return{summary:[{type:'text',text:'Preserved task context.'}],provider:target.provider,model:target.model,maxTokens:16384}};
    assert.ok(await engine.compactIfNeeded({session},'pressure',new AbortController().signal));
    assert.equal(summaries,1,'220K usage on a 1M model must respect the requested 200K ceiling');
    assert.equal(await engine.compactIfNeeded({session},'pressure',new AbortController().signal),null,'no immediate repeated compaction');
  }
});

test('installed native compactor gives Responses replay history more headroom at the same trigger', { skip: !installed && 'Native Harness packages unavailable' }, async () => {
  const load = name => import(pathToFileURL(path.join(root, name, 'lib/index.js')));
  const [{ Context }, { default: Projections }, { default: Meter }, { default: Basic }, { Session }] = await Promise.all([
    load('cordis'), load('dsh-session-projection'), load('dsh-token-meter'), load('dsh-compaction-basic'), load('dsh-session'),
  ]);
  const outcomes = [];
  for (const api of ['openai-completions', 'openai-responses']) {
    const ctx = new Context(); ctx.plugin(Projections); ctx.plugin(Meter);
    await new Promise(resolve => ctx.inject(['tokenMeter'], resolve));
    ctx.provide('llm'); ctx.set('llm', { imageRequestPricing: () => undefined, fileRequestText: () => '',
      resolveModelInfo: async () => ({ context: { contextWindow: 272000 }, defaultMaxTokens: 65536 }) });
    const session = new Session('fixture');
    session.append('turn/start', { turn: 1 });
    session.append('request/header', { header: { config: { provider: 'fixture', model: 'gpt-6-astra' } } });
    for (let step = 1; step <= 100; step++) {
      session.append('step/start', { turn: 1, step });
      session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Retained task context. '.repeat(100) }], source: { kind: 'user' }, id: `u-${step}` }, { surfaceOp: 'append' });
      session.append('assistant/message', { turn: 1, step,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Completed step. '.repeat(100) }], source: { kind: 'model', provider: 'fixture', model: 'gpt-6-astra', replayState: { opaque: 'synthetic' } }, id: `a-${step}` },
        stream: [{type: 'text-chunks', index: 0, texts: ['Completed step. '.repeat(100)]}],
        usage: { inputTokens: step === 100 ? 200000 : step * 2000, outputTokens: 100, totalTokens: step * 2000 + 100 },
      }, { surfaceOp: 'append' });
      session.append('step/end', { turn: 1, step });
    }
    const config = buildDshCompactionConfig({ fixture: { api, models: [{ id: 'gpt-6-astra', contextWindow: 272000, maxTokens: 65536 }] } });
    const engine = new Basic(ctx, { ...config, auto: false });
    let calls = 0;
    engine.summarize = async () => { calls++; return { summary: [{ type: 'text', text: 'Isolated native compaction summary.' }], provider: 'fixture', model: 'gpt-6-astra', maxTokens: 16384 }; };
    const result = await engine.compactIfNeeded({ session }, 'pressure', new AbortController().signal);
    assert.ok(result); assert.equal(calls, 1);
    const measurement = ctx.tokenMeter.measure(session);
    outcomes.push(measurement.totalTokens);
    assert.equal(await engine.compactIfNeeded({ session }, 'pressure', new AbortController().signal), null);
    assert.equal(calls, 1, 'the reduced context must not immediately compact again');
  }
  assert.ok(outcomes[1] < outcomes[0] - 30000, JSON.stringify(outcomes));
});

test('installed native compactor leaves 1M DeepSeek Flash uncompacted at 96k and compacts near 500k with generous headroom', { skip: !installed && 'Native Harness packages unavailable' }, async () => {
  const load = name => import(pathToFileURL(path.join(root, name, 'lib/index.js')));
  const [{ Context }, { default: Projections }, { default: Meter }, { default: Basic }, { Session }] = await Promise.all([
    load('cordis'), load('dsh-session-projection'), load('dsh-token-meter'), load('dsh-compaction-basic'), load('dsh-session'),
  ]);
  const ctx = new Context(); ctx.plugin(Projections); ctx.plugin(Meter);
  await new Promise(resolve => ctx.inject(['tokenMeter'], resolve));
  ctx.provide('llm'); ctx.set('llm', {
    imageRequestPricing: () => undefined,
    fileRequestText: () => '',
    resolveModelInfo: async () => ({ context: { contextWindow: 1048576 }, defaultMaxTokens: 65536 }),
  });
  const config = buildDshCompactionConfig({
    cwx_gateway: { api: 'openai-completions', models: [{ id: 'deepseek-flash', contextWindow: 1048576 }] },
  });
  const engine = new Basic(ctx, { ...config, auto: false });
  let calls = 0;
  engine.summarize = async () => { calls++; return { summary: [{ type: 'text', text: 'Compacted 500k session.' }], provider: 'cwx_gateway', model: 'deepseek-flash', maxTokens: 16384 }; };

  const session = new Session('deepseek-flash-500k');
  session.append('turn/start', { turn: 1 });
  session.append('request/header', { header: { config: { provider: 'cwx_gateway', model: 'deepseek-flash' } } });
  for (let step = 1; step <= 40; step++) {
    session.append('step/start', { turn: 1, step });
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Investigate ONT IPv6 firewall rule. '.repeat(80) }], source: { kind: 'user' }, id: `u-${step}` }, { surfaceOp: 'append' });
    session.append('assistant/message', {
      turn: 1, step,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Checked device step output. '.repeat(80) }], source: { kind: 'model', provider: 'cwx_gateway', model: 'deepseek-flash' }, id: `a-${step}` },
      stream: [{ type: 'text-chunks', index: 0, texts: ['Checked device step output. '.repeat(80)] }],
      usage: { inputTokens: step * 2500, outputTokens: 150, totalTokens: step * 2500 + 150 },
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn: 1, step });
  }
  // At 100k tokens (well past the old 96k Gemini cap), DeepSeek Flash must NOT compact.
  assert.equal(await engine.compactIfNeeded({ session }, 'pressure', new AbortController().signal), null);
  assert.equal(calls, 0);

  // Push usage past 500k -> compacts once and does not immediately retrigger.
  for (let step = 41; step <= 85; step++) {
    session.append('step/start', { turn: 1, step });
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Continue ONT investigation step. '.repeat(120) }], source: { kind: 'user' }, id: `u-${step}` }, { surfaceOp: 'append' });
    session.append('assistant/message', {
      turn: 1, step,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Step diagnostic output payload. '.repeat(120) }], source: { kind: 'model', provider: 'cwx_gateway', model: 'deepseek-flash' }, id: `a-${step}` },
      stream: [{ type: 'text-chunks', index: 0, texts: ['Step diagnostic output payload. '.repeat(120)] }],
      usage: { inputTokens: 100000 + (step - 40) * 9200, outputTokens: 200, totalTokens: 100000 + (step - 40) * 9200 + 200 },
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn: 1, step });
  }
  assert.ok(await engine.compactIfNeeded({ session }, 'pressure', new AbortController().signal));
  assert.equal(calls, 1);
  assert.equal(await engine.compactIfNeeded({ session }, 'pressure', new AbortController().signal), null);
  assert.equal(calls, 1);
});
