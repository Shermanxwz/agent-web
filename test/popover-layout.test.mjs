import test from 'node:test';
import assert from 'node:assert/strict';
import { popoverLayout } from '../public/popover-layout.js';

test('model chooser remains in the visible viewport with keyboards, zoom offsets and short landscape', () => {
  for (const viewport of [
    { width:320,height:568 }, { width:390,height:320,top:80 },
    { width:280,height:180,left:40,top:120 }, { width:844,height:300 },
    { width:1440,height:900 },
  ]) for (const anchor of [
    {left:12,top:40,bottom:84}, {left:320,top:260,bottom:304},
    {left:1300,top:880,bottom:924},
  ]) for (const wide of [true,false]) {
    const r=popoverLayout(anchor,viewport,{wide});
    assert.ok(r.width>0 && r.maxHeight>0);
    assert.ok(r.left>=(viewport.left||0)+10);
    assert.ok(r.top>=(viewport.top||0)+10);
    assert.ok(r.left+r.width<=(viewport.left||0)+viewport.width-10);
    assert.ok(r.top+r.maxHeight<=(viewport.top||0)+viewport.height-10);
  }
  const normal=popoverLayout({left:30,top:650,bottom:694},{width:390,height:844},{wide:true});
  assert.ok(normal.top+normal.maxHeight<650,'prefer above the composer when space is available');
});
