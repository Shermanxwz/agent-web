import test from 'node:test';
import assert from 'node:assert/strict';
import {copyText, conversationText} from '../public/clipboard.js';

function legacy({result = true, throws = false, modal = false} = {}) {
  const calls = [], original = {isConnected:true,selectionStart:2,selectionEnd:4,selectionDirection:'backward',
    focus:()=>calls.push('restore-focus'),setSelectionRange:(...args)=>calls.push(['restore-caret',...args]),closest:()=>modal?parent:null};
  const parent = {append:node=>{calls.push('append');parent.node=node;}}, selection={rangeCount:1,getRangeAt:()=>({cloneRange:()=>({saved:true})}),removeAllRanges:()=>calls.push('restore-selection'),addRange:range=>calls.push(range)};
  const document={body:modal?{append:()=>assert.fail('must copy inside the modal')}:parent,activeElement:original,getSelection:()=>selection,
    createElement:()=>({style:{},setAttribute(){},focus:()=>calls.push('focus'),select:()=>calls.push('select'),setSelectionRange:(...args)=>calls.push(['range',...args]),remove:()=>calls.push('remove')}),
    execCommand:command=>{calls.push([command,parent.node.value,parent.node.readOnly]);if(throws)throw Error('denied');return result;}};
  return {document,calls};
}

test('native clipboard preserves Unicode, Markdown and whitespace exactly without reading the clipboard',async()=>{
  const text='中文🙂\n\n```js\n  x();\n```\n',written=[];
  await copyText(text,{navigator:{clipboard:{writeText:async value=>written.push(value)}},document:{get body(){assert.fail('native success must not touch DOM')}}});
  assert.deepEqual(written,[text]);
});

test('missing and rejected native clipboard writes both fall back to selected read-only text',async()=>{
  for(const navigator of [{},{clipboard:{writeText:async()=>{throw Error('NotAllowedError')}}}]){
    const h=legacy();await copyText('text',{navigator,document:h.document});
    assert.ok(h.calls.some(call=>Array.isArray(call)&&call[0]==='copy'&&call[1]==='text'&&call[2]===true));
    assert.ok(h.calls.includes('remove'));assert.ok(h.calls.includes('restore-focus'));assert.ok(h.calls.includes('restore-selection'));
    assert.deepEqual(h.calls.find(call=>Array.isArray(call)&&call[0]==='restore-caret'),['restore-caret',2,4,'backward']);
  }
});

test('legacy copy stays inside a modal and restores focus and selection on every failure',async()=>{
  for(const options of [{modal:true},{modal:true,result:false},{modal:true,throws:true}]){
    const h=legacy(options),promise=copyText('private text',{navigator:{},document:h.document});
    if(options.result===false||options.throws)await assert.rejects(promise,{code:'CLIPBOARD_UNAVAILABLE'});else await promise;
    assert.ok(h.calls.includes('remove'));assert.ok(h.calls.includes('restore-focus'));assert.ok(h.calls.includes('restore-selection'));
  }
});

test('unsupported clipboard writes fail explicitly instead of silently claiming success',async()=>{
  await assert.rejects(copyText('text',{navigator:{},document:{}}),{code:'CLIPBOARD_UNAVAILABLE'});
});

test('conversation text contains only provided conversation messages, with exact Markdown and no hidden work',()=>{
  assert.equal(conversationText([{role:'user',text:'你好'},{role:'reasoning',text:'hidden'},{role:'assistant',text:'```txt\nanswer\n```'},{role:'user',text:''}],{user:'用户',assistant:'Codex'}),'用户:\n你好\n\nCodex:\n```txt\nanswer\n```');
});
