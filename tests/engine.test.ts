import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Doc, UndoManager } from '../src/engine/index.ts';
import type { Ack } from '../src/engine/index.ts';
import { generate, simplify, World } from './history.ts';
import type { Options, Step } from './history.ts';
import { forAll, Rng } from './prop.ts';

function sync(...docs: Doc[]): void {
  for (const a of docs) for (const b of docs) if (a !== b) b.applyUpdate(a.encodeUpdate(b.version()));
}

function pair(text: string): [Doc, Doc] {
  const a = new Doc(1);
  const b = new Doc(2);
  a.insert(0, text);
  sync(a, b);
  return [a, b];
}

test('text typed concurrently in one place never interleaves (2000 cases)', () => {
  for (let seed = 1; seed <= 2000; seed++) {
    const rng = new Rng(seed);
    const n = 2 + rng.int(3);
    const docs = Array.from({ length: n }, (_, i) => new Doc(i + 1));
    docs[0].insert(0, 'left-right');
    sync(...docs);
    if (rng.chance(0.5)) { docs[0].delete(3, 4); sync(...docs); }
    const spot = rng.int(docs[0].length + 1);
    const runs = docs.map((d, i) => {
      const ch = String.fromCharCode(65 + i);
      const len = 1 + rng.int(8);
      const style = rng.int(3);
      for (let k = 0; k < len; k++) {
        // Forwards, backwards, or anywhere inside the user's own run.
        const off = style === 0 ? k : style === 1 ? 0 : rng.int(k + 1);
        d.insert(spot + off, ch);
      }
      return ch.repeat(len);
    });
    sync(...docs);
    for (const d of docs) {
      assert.equal(d.text(), docs[0].text());
      for (const r of runs) assert.ok(d.text().includes(r), `seed ${seed}: ${r} broken in ${d.text()}`);
    }
  }
});

test('two paragraphs typed backwards stay whole', () => {
  const [a, b] = pair('');
  for (const ch of 'olleh') a.insert(0, ch);
  for (const ch of 'dlrow') b.insert(0, ch);
  sync(a, b);
  assert.equal(a.text(), b.text());
  assert.equal(a.text(), 'helloworld');
});

test('a deletion does not swallow text typed inside it concurrently', () => {
  const [a, b] = pair('The warp is red.');
  a.delete(4, 7);
  b.insert(8, ' thread');
  sync(a, b);
  assert.equal(a.text(), 'The  thread red.');
  assert.equal(b.text(), a.text());
});

test('concurrent bold on overlapping ranges covers the union', () => {
  const [a, b] = pair('The fox jumped');
  a.format(0, 7, 'bold', 'on');
  b.format(4, 10, 'bold', 'on');
  sync(a, b);
  assert.deepEqual(a.spans(), [{ text: 'The fox jumped', attrs: { bold: 'on' } }]);
  assert.deepEqual(b.spans(), a.spans());
});

test('concurrent bold and italic combine; conflicting link targets pick one winner per character', () => {
  const [a, b] = pair('abcdef');
  a.format(0, 4, 'bold', 'on');
  b.format(2, 4, 'italic', 'on');
  a.format(0, 4, 'link', 'one');
  b.format(2, 4, 'link', 'two');
  sync(a, b);
  assert.deepEqual(a.spans(), [
    { text: 'ab', attrs: { bold: 'on', link: 'one' } },
    { text: 'cd', attrs: { bold: 'on', italic: 'on', link: 'two' } },
    { text: 'ef', attrs: { italic: 'on', link: 'two' } },
  ]);
  assert.deepEqual(a.spans(), b.spans());
});

test('bold grows at its end and not at its start; a link grows at neither', () => {
  const d = new Doc(1);
  d.insert(0, 'xxBBxxLLxx');
  d.format(2, 2, 'bold', 'on');
  d.format(6, 2, 'link', 'u');
  d.insert(8, '4');
  d.insert(6, '3');
  d.insert(4, '2');
  d.insert(2, '1');
  assert.deepEqual(d.spans(), [
    { text: 'xx1', attrs: {} }, { text: 'BB2', attrs: { bold: 'on' } }, { text: 'xx3', attrs: {} },
    { text: 'LL', attrs: { link: 'u' } }, { text: '4xx', attrs: {} },
  ]);
});

test('text inserted concurrently inside a bolded range becomes bold', () => {
  const [a, b] = pair('The fox.');
  a.format(0, 8, 'bold', 'on');
  b.insert(4, 'brown ');
  sync(a, b);
  assert.deepEqual(a.spans(), [{ text: 'The brown fox.', attrs: { bold: 'on' } }]);
  assert.deepEqual(b.spans(), a.spans());
});

test('a mark boundary hidden in tombstones does not change what typing does', () => {
  const d = new Doc(1);
  d.insert(0, 'abcdef');
  d.format(1, 2, 'link', 'u');
  d.delete(2, 1);
  d.insert(2, '!');
  assert.deepEqual(d.spans(), [{ text: 'a', attrs: {} }, { text: 'b', attrs: { link: 'u' } }, { text: '!def', attrs: {} }]);
  const e = new Doc(1);
  e.insert(0, 'abcdef');
  e.format(1, 2, 'bold', 'on');
  e.delete(3, 1);
  e.insert(3, '!');
  assert.deepEqual(e.spans(), [{ text: 'a', attrs: {} }, { text: 'bc!', attrs: { bold: 'on' } }, { text: 'ef', attrs: {} }]);
});

test('ops that arrive before their causes wait, in any order', () => {
  const a = new Doc(1);
  const b = new Doc(2);
  const c = new Doc(3);
  a.insert(0, 'one');
  const u1 = a.encodeUpdate();
  b.applyUpdate(u1);
  b.insert(3, ' two');
  const u2 = b.encodeUpdate(a.version());
  a.applyUpdate(u2);
  a.delete(0, 3);
  const u3 = a.encodeUpdate(new Map([[1, 3], [2, 4]]));
  assert.deepEqual(c.applyUpdate(u3), { applied: 0, pending: 1, rejected: 0 });
  assert.deepEqual(c.applyUpdate(u2), { applied: 0, pending: 2, rejected: 0 });
  assert.equal(c.text(), '');
  assert.deepEqual(c.applyUpdate(u1), { applied: 10, pending: 0, rejected: 0 });
  assert.equal(c.text(), ' two');
  assert.deepEqual(c.applyUpdate(u2), { applied: 0, pending: 0, rejected: 0 });
});

test('state vector sync sends only what is missing, down to the middle of a run', () => {
  const a = new Doc(1);
  a.insert(0, 'x'.repeat(5000));
  const b = new Doc(2);
  b.applyUpdate(a.encodeUpdate());
  a.insert(5000, 'tail');
  assert.equal(a.log.runs, 1);
  const bytes = a.encodeUpdate(b.version());
  assert.ok(bytes.length < 80, `${bytes.length} bytes`);
  assert.equal(b.applyUpdate(bytes).applied, 4);
  assert.equal(b.text(), a.text());
});

test('typing 5000 characters is one block and one log run', () => {
  const d = new Doc(1);
  for (let i = 0; i < 5000; i++) d.insert(i, 'k');
  assert.equal(d.seq.tree.size, 2);
  assert.equal(d.log.runs, 1);
  for (let i = 4999; i >= 0; i--) d.delete(i, 1);
  assert.equal(d.seq.tree.size, 2);
  assert.equal(d.log.runs, 2);
});

test('the block tree stays shallow and index lookups invert id lookups', () => {
  const d = new Doc(1);
  const rng = new Rng(7);
  for (let i = 0; i < 20000; i++) d.insert(rng.int(d.length + 1), 'q');
  d.seq.check();
  assert.ok(d.seq.tree.size > 10000);
  assert.ok(d.seq.tree.height <= 4, `height ${d.seq.tree.height}`);
  for (let i = 0; i < 2000; i++) {
    const at = rng.int(d.length);
    const id = d.seq.idAtIndex(at);
    assert.ok(id !== null);
    assert.equal(d.seq.indexOf(id), at);
  }
});

test('surrogate pairs and control characters survive encoding', () => {
  const s = 'a\u{1F9F5}b\u0000\n￿\u{10FFFF}';
  const a = new Doc(1);
  a.insert(0, s);
  const b = new Doc(2);
  b.applyUpdate(a.encodeUpdate(new Map([[1, 0]])));
  assert.equal(b.text(), s);
  // Cut in the middle of the pair and deliver the halves separately.
  const c = new Doc(3);
  c.applyOps([{ kind: 'ins', peer: 1, ctr: 0, len: 2, deps: [], parent: { peer: 0, ctr: 0 }, side: 1, ro: { peer: 0, ctr: 0 }, text: s.slice(0, 2) }]);
  c.applyUpdate(a.encodeUpdate(new Map([[1, 2]])));
  assert.equal(c.text(), s);
});

test('every corrupted byte and every truncation is rejected', () => {
  const [a, b] = pair('warp and weft');
  b.format(0, 4, 'bold', 'on');
  sync(a, b);
  for (const bytes of [a.encodeUpdate(), a.snapshot()]) {
    const load = (x: Uint8Array): void => {
      if (x[0] === 0xb2) Doc.load(9, x);
      else new Doc(9).applyUpdate(x);
    };
    load(bytes);
    for (let i = 0; i < bytes.length; i++) {
      assert.throws(() => load(bytes.slice(0, i)));
      const bad = bytes.slice();
      bad[i] ^= 0x41;
      assert.throws(() => load(bad), `flip at ${i}`);
    }
  }
});

test('garbage collection removes acknowledged tombstones and refuses when ops may be in flight', () => {
  const [a, b] = pair('keep this, drop that');
  a.delete(9, 11);
  const early: Map<number, Ack> = new Map([[2, b.ack()]]);
  assert.equal(a.gc(early)?.removed, 0, 'b has not seen the deletion');
  sync(a, b);
  assert.equal(a.gc(new Map([[2, b.ack()]]))?.removed, 11);
  assert.equal(a.seq.tree.total, 1 + 9);
  b.insert(9, '!');
  assert.equal(a.gc(new Map([[2, b.ack()]])), null, 'b is ahead');
  assert.equal(b.gc(new Map([[1, a.ack()]]))?.removed, 11);
  sync(a, b);
  assert.equal(a.text(), 'keep this!');
  assert.equal(b.text(), a.text());
  assert.throws(() => a.encodeUpdate(new Map()), /collected/);
  assert.throws(() => a.checkout(new Map()), /collected/);
  const c = Doc.load(3, a.snapshot());
  c.insert(0, '> ');
  sync(a, b, c);
  assert.equal(a.text(), '> keep this!');
  assert.equal(b.text(), '> keep this!');
});

test('collection shrinks snapshots and the random histories really collect', () => {
  const o: Options = { peers: 3, undo: false, gc: true, reload: false };
  let removed = 0;
  for (let seed = 1; seed <= 50; seed++) {
    const w = new World(o);
    for (const s of generate(new Rng(seed), o)) w.step(s);
    w.settle();
    for (let p = 0; p < 3; p++) removed += w.gc(p);
  }
  assert.ok(removed > 500, `${removed}`);
  const [a, b] = pair('');
  for (let i = 0; i < 300; i++) { a.insert(0, 'temporary words '); a.delete(0, 16); }
  a.insert(0, 'end');
  sync(a, b);
  const before = a.snapshot().length;
  a.gc(new Map([[2, b.ack()]]));
  assert.ok(a.snapshot().length < 120, `${before} -> ${a.snapshot().length}`);
  assert.equal(Doc.load(5, a.snapshot()).text(), 'end');
});

test('undo reverts only what is left of my own edits', () => {
  const [a, b] = pair('base ');
  const ua = new UndoManager(a);
  a.insert(5, 'alpha ');
  ua.boundary();
  a.delete(0, 5);
  ua.boundary();
  sync(a, b);
  b.insert(3, 'BBB');
  sync(a, b);
  assert.equal(a.text(), 'alpBBBha ');
  ua.undo();
  assert.equal(a.text(), 'base alpBBBha ');
  ua.undo();
  assert.equal(a.text(), 'base BBB');
  ua.redo();
  assert.equal(a.text().replace('BBB', ''), 'base alpha ');
  sync(a, b);
  assert.equal(a.text(), b.text());
});

test('undoing a mark spares characters someone re-marked since', () => {
  const [a, b] = pair('abcdef');
  const ua = new UndoManager(a);
  a.format(0, 6, 'link', 'mine');
  sync(a, b);
  b.format(2, 2, 'link', 'theirs');
  sync(a, b);
  ua.undo();
  assert.deepEqual(a.spans(), [{ text: 'ab', attrs: {} }, { text: 'cd', attrs: { link: 'theirs' } }, { text: 'ef', attrs: {} }]);
});

test('relative positions follow their neighbour through remote edits and deletion', () => {
  const [a, b] = pair('0123456789');
  const caret = a.relative(5, 'left');
  const sel = a.relative(8, 'right');
  b.insert(0, '>>>');
  sync(a, b);
  assert.equal(a.resolve(caret), 8);
  assert.equal(a.resolve(sel), 11);
  b.delete(6, 4);
  sync(a, b);
  assert.equal(a.text(), '>>>012789');
  assert.equal(a.resolve(caret), 6);
  assert.equal(a.resolve(a.relative(0, 'left')), 0);
  assert.equal(a.resolve(a.relative(9, 'right')), 9);
});

test('the shrinker reduces a planted bug to its two essential steps', () => {
  const o: Options = { peers: 3, undo: false, gc: false, reload: false };
  const run = (steps: readonly Step[]): void => {
    const w = new World(o);
    const broken = w.docs[1];
    const real = broken.applyOps.bind(broken);
    // Planted bug: peer 2 replays peer 1's deletions as deletions of nothing.
    broken.applyOps = (ops) => real(ops.map((op) => op.kind === 'del' && op.peer === 1 ? { ...op, target: { peer: 1, ctr: 1e9 } } : op));
    for (const s of steps) w.step(s);
    w.checkConverged();
  };
  const f = forAll<Step>({ runs: 200, seed: 1, generate: (r) => generate(r, o), run, simplify });
  assert.ok(f !== null, 'the bug is found');
  assert.ok(f.original > 8);
  assert.equal(f.steps.length, 2, JSON.stringify(f.steps));
  assert.equal(f.steps[0].t, 'ins');
  assert.equal(f.steps[1].t, 'del');
});
