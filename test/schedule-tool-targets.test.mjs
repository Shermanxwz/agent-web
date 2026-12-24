import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduleTool, scheduleToolForThread } from '../src/schedule-worker.mjs';
import { SharedMcpRelay } from '../src/shared-mcp.mjs';

test('schedule discovery identifies the current lease conversation without sharing it with another lease',async()=>{
  const relay=new SharedMcpRelay();
  const lease=threadId=>({threadId,scheduleCreate:async()=>({}),readOnly:false,writable:()=>true,abort:new AbortController()});
  const tool=async id=>(await relay.dispatch(lease(id),'tools/list')).tools.find(t=>t.name==='schedule_create');
  const first=await tool('conversation-first'),second=await tool('conversation-second');
  assert.deepEqual(first.inputSchema.properties.targetThreadId.type,['string','null']);
  assert.equal(first.inputSchema.required.includes('targetThreadId'),false);
  assert.match(first.inputSchema.properties.targetThreadId.description,/Current conversation ID: conversation-first\./);
  assert.match(second.inputSchema.properties.targetThreadId.description,/Current conversation ID: conversation-second\./);
  assert.doesNotMatch(second.inputSchema.properties.targetThreadId.description,/conversation-first/);
  assert.doesNotMatch(scheduleTool.inputSchema.properties.targetThreadId.description,/Current conversation ID/);
  assert.equal(scheduleToolForThread(null),scheduleTool);
});

test('shared MCP forwards explicit, empty and omitted schedule targets without changing their meaning',async()=>{
  const relay=new SharedMcpRelay(),received=[];
  const lease={threadId:'current-thread',scheduleCreate:async args=>{received.push(args);return {targetThreadId:args.targetThreadId??null};},
    readOnly:false,writable:()=>true,abort:new AbortController(),policy:async()=>({})};
  const base={name:'Morning check',prompt:'Review results',model:'model',zone:'Asia/Hong_Kong',kind:'cron',cron:'0 9 * * *'};
  const requests=[{...base,targetThreadId:'same-thread'},{...base,name:'Evening check',targetThreadId:'same-thread'},
    {...base,targetThreadId:null},{...base,targetThreadId:''},base];
  for (const args of requests) {
    const result=await relay.dispatch(lease,'tools/call',{name:'schedule_create',arguments:args});
    assert.equal(result.structuredContent.targetThreadId,args.targetThreadId??null);
  }
  assert.deepEqual(received,requests);
  assert.equal(Object.hasOwn(received.at(-1),'targetThreadId'),false);
});
