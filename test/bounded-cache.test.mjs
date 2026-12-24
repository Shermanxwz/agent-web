import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedCache } from '../public/bounded-cache.js';
test('payload budgets evict cache only; replacement, deletion and clearing reclaim capacity',()=>{
  const cache=new BoundedCache({maxEntries:3,maxBytes:10,measure:value=>value.length});
  const history='preserved oversized history';
  cache.set('a','1234').set('b','1234').set('c','1234');
  assert.deepEqual([...cache.keys()],['b','c']);assert.equal(cache.bytes,8);
  cache.set('b','1');assert.equal(cache.bytes,5);
  cache.set('large',history);assert.equal(cache.has('large'),false);assert.equal(history,'preserved oversized history');
  cache.delete('c');cache.delete('missing');assert.equal(cache.bytes,1);
  cache.clear();assert.equal(cache.bytes,0);assert.equal(cache.size,0);
  for(let n=0;n<10;n++)cache.set(n,'1');
  assert.deepEqual([...cache.keys()],[7,8,9]);
});
test('touch keeps cached pages hot without serializing their payload again',()=>{
  let measurements=0;
  const cache=new BoundedCache({maxEntries:2,maxBytes:100,measure:()=>{measurements++;return 10}});
  cache.set('one',{}).set('two',{});cache.touch('one');cache.set('three',{});
  assert.deepEqual([...cache.keys()],['one','three']);assert.equal(measurements,3);assert.equal(cache.bytes,20);
});
