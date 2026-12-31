import test from 'node:test';
import assert from 'node:assert';
import {id3, requests, msOf} from '../public/mp3.js';
test('chapter markers', () => {
  const t = id3({title:'Trip — été', chapters:[{title:'One', start:0}, {title:'Deux', start:5000}], ms:9000});
  assert.equal(Buffer.from(t.subarray(0, 3)).toString(), 'ID3');
  const size = t[6] << 21 | t[7] << 14 | t[8] << 7 | t[9];
  assert.equal(size + 10, t.length);
  const b = Buffer.from(t);
  assert.equal(b.toString('latin1').split('CHAP').length - 1, 2);
  assert.equal(msOf(192 * 10), 240);
});
test('requests stay inside a page', () => {
  const r = requests([{page:'a', text:'x'.repeat(3000)}, {page:'a', text:'x'.repeat(3000)}, {page:'b', text:'y'}, {page:'b', text:'z'}]);
  assert.deepEqual(r.map(x => [x.first, x.items.length]), [[0, 1], [1, 1], [2, 2]]);
});
