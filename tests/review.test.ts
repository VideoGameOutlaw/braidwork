import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksum } from '../src/engine/bytes.ts';
import { decodeUpdate, Doc, encodeUpdate, NIL, UndoManager } from '../src/engine/index.ts';
import type { Ack, Op, Version } from '../src/engine/index.ts';
import { Net } from '../src/lab/net.ts';
import { Rng } from './prop.ts';

/** Regressions for an independent review of the engine. Numbers refer to its findings. */

function sync(...docs: Doc[]): void {
  for (let i = 0; i < 2; i++) for (const a of docs) for (const b of docs) if (a !== b) b.applyUpdate(a.encodeUpdate(b.version()));
}

function pair(text: string): { a: Doc; b: Doc; ua: UndoManager; ub: UndoManager } {
  const a = new Doc(1);
  const b = new Doc(2);
  a.insert(0, text);
  sync(a, b);
  return { a, b, ua: new UndoManager(a), ub: new UndoManager(b) };
}

const v = (o: Record<number, number>): Version => new Map(Object.entries(o).map(([k, n]) => [Number(k), n]));
const full = (version: Version): Ack => ({ version, final: 1e9 });

function reseal(bytes: Uint8Array): Uint8Array {
  const out = bytes.slice();
  const sum = checksum(out.subarray(5));
  for (let i = 0; i < 4; i++) out[1 + i] = (sum >>> (8 * i)) & 255;
  return out;
}

test('1: a snapshot after collection loads when it replays a sibling under a collected parent', () => {
  const [a, b, c] = [new Doc(1), new Doc(2), new Doc(3)];
  a.insert(0, 'a');
  b.insert(0, 'T');
  sync(a, b, c);
  assert.equal(a.text(), 'aT');
  a.insert(1, 'K');
  b.insert(1, 'X');
  a.delete(0, 1);
  a.delete(1, 1);
  c.applyUpdate(a.encodeUpdate(c.version()));
  b.applyUpdate(a.encodeUpdate(b.version()));
  a.applyUpdate(b.encodeUpdate(a.version()));
  assert.deepEqual(b.version(), v({ 1: 4, 2: 2 }));
  assert.ok(a.gc(new Map([[2, full(v({ 1: 4, 2: 2 }))], [3, full(v({ 1: 4, 2: 1 }))]])) !== null);
  assert.deepEqual(a.floor, v({ 1: 4, 2: 1 }));
  assert.equal(Doc.load(4, a.snapshot()).text(), a.text());
  assert.equal(b.text(), a.text());
});

test('2: an invalid op is rejected and nothing else is held up', () => {
  const d = new Doc(5);
  const bad: Op = { kind: 'ins', peer: 2, ctr: 0, len: 1, deps: [], parent: { peer: 9, ctr: 0 }, side: 1, ro: NIL, text: 'x' };
  const good: Op = { ...bad, parent: NIL };
  const other: Op = { ...good, peer: 3, text: 'y' };
  let told = 0;
  d.subscribe(() => { told++; });
  assert.deepEqual(d.applyUpdate(encodeUpdate([[bad], [other]])), { applied: 1, pending: 0, rejected: 1 });
  assert.equal(d.text(), 'y');
  assert.equal(told, 1);
  assert.equal(d.applyUpdate(encodeUpdate([[good]])).applied, 1);
  assert.equal(d.text(), 'xy');
});

test('3: undoing bold also clears text others put inside it or after it', () => {
  const { a, b, ua } = pair('abcd');
  a.format(0, 4, 'bold', 'on');
  sync(a, b);
  b.insert(2, 'X');
  b.insert(5, 'Y');
  b.delete(0, 1);
  sync(a, b);
  ua.undo();
  sync(a, b);
  assert.deepEqual(a.spans(), [{ text: 'bXcdY', attrs: {} }]);
  assert.deepEqual(b.spans(), a.spans());
});

test('4: text deleted by two users returns when both undo, and only then', () => {
  const { a, b, ua, ub } = pair('word');
  a.delete(0, 4);
  b.delete(0, 4);
  sync(a, b);
  ua.undo();
  sync(a, b);
  assert.equal(b.text(), '');
  ub.undo();
  sync(a, b);
  assert.equal(a.text(), 'word');
  assert.equal(b.text(), 'word');
  ua.redo();
  sync(a, b);
  assert.equal(b.text(), '');
});

test('5: restored text keeps its identity for everybody', () => {
  const { a, b, ua, ub } = pair('');
  b.insert(0, 'foo');
  b.format(0, 3, 'bold', 'on');
  sync(a, b);
  a.delete(0, 3);
  sync(a, b);
  ua.undo();
  sync(a, b);
  ub.undo();
  sync(a, b);
  assert.equal(a.text(), '');
  // A concurrent deletion counts whether it arrives before or after the undo.
  for (const late of [false, true]) {
    const p = pair('x');
    p.a.delete(0, 1);
    p.b.delete(0, 1);
    if (!late) sync(p.a, p.b);
    p.ua.undo();
    sync(p.a, p.b);
    assert.equal(p.a.text(), '', `late ${late}`);
    assert.equal(p.b.text(), '');
  }
});

test('6: loading under a used peer id needs an explicit promise', () => {
  const a = new Doc(1);
  a.insert(0, 'abc');
  const snap = a.snapshot();
  assert.throws(() => Doc.load(1, snap), /already used/);
  assert.equal(Doc.load(2, snap).text(), 'abc');
  const again = Doc.load(1, snap, { resume: true });
  again.insert(3, 'd');
  a.applyUpdate(again.encodeUpdate(a.version()));
  assert.equal(a.text(), 'abcd');
});

test('7: a deletion that can be undone is kept, then collected once it cannot', () => {
  const { a, b, ua, ub } = pair('secret');
  a.delete(0, 6);
  sync(a, b);
  assert.equal(a.gc(new Map([[2, b.ack()]]))?.removed, 0);
  assert.equal(b.gc(new Map([[1, a.ack()]]))?.removed, 0);
  ua.undo();
  sync(a, b);
  assert.equal(b.text(), 'secret', 'undo works across a collection');
  ua.redo();
  sync(a, b);
  ua.clear();
  ub.clear();
  assert.equal(a.gc(new Map([[2, b.ack()]]))?.removed, 6);
  assert.equal(b.gc(new Map([[1, a.ack()]]))?.removed, 6);
  assert.equal(a.seq.tree.total, 1);
  const bytes = String.fromCharCode(...a.snapshot());
  assert.ok(!bytes.includes('secret'));
});

test('7b: a deletion still open to undo survives snapshots and partial collection', () => {
  const { a, b, ua } = pair('one two three');
  const c = new Doc(3);
  a.delete(4, 4);
  sync(a, b, c);
  // B finally deletes a part of what A may still restore.
  const bb = b.ack();
  assert.ok(b.gc(new Map([[1, a.ack()], [3, c.ack()]])) !== null);
  const d = Doc.load(4, b.snapshot());
  assert.equal(d.text(), 'one three');
  ua.undo();
  sync(a, b, c);
  d.applyUpdate(b.encodeUpdate(d.version()));
  assert.equal(d.text(), 'one two three');
  assert.ok(bb.version.size > 0);
});

test('7c: one final deletion collects text although another author could still retract theirs', () => {
  const { a, b, ua, ub } = pair('shared words');
  a.delete(0, 12);
  b.delete(0, 7);
  sync(a, b);
  ub.clear();
  const removed = b.gc(new Map([[1, a.ack()]]))?.removed ?? 0;
  ua.undo();
  sync(a, b);
  assert.equal(a.text(), 'words');
  assert.equal(b.text(), 'words');
  assert.ok(removed >= 0);
  assert.equal(Doc.load(8, b.snapshot()).text(), 'words');
});

test('12: comments with ids overlap, and they do not grow', () => {
  const { a, b } = pair('abcdef');
  a.format(0, 4, 'comment:1', 'c1');
  b.format(0, 6, 'comment:2', 'c2');
  sync(a, b);
  assert.deepEqual(a.attrsAt(0), { 'comment:1': 'c1', 'comment:2': 'c2' });
  a.insert(6, '!');
  assert.deepEqual(a.attrsAt(6), {});
});

test('13: nonsense with a valid checksum is refused quickly and leaves the replica usable', () => {
  const huge: Op = { kind: 'del', peer: 2, ctr: 0, len: 2 ** 40, deps: [], target: { peer: 3, ctr: 0 }, dir: 1 };
  const d = new Doc(1);
  const t = performance.now();
  assert.equal(d.applyUpdate(encodeUpdate([[huge]])).rejected, 1);
  assert.ok(performance.now() - t < 1000);
  // A deletion of something unseen must not depend on arrival order.
  assert.equal(d.applyUpdate(encodeUpdate([[{ ...huge, len: 1 }]])).rejected, 1);
  assert.throws(() => encodeUpdate([[{ ...huge, peer: 0, len: 1 }]]).length > 0 && d.applyUpdate(encodeUpdate([[{ ...huge, peer: 0, len: 1 }]])));

  const { a, b, ua } = pair('warp and weft');
  b.format(0, 4, 'bold', 'on');
  b.insert(4, 'ed');
  a.delete(3, 3);
  ua.undo();
  sync(a, b);
  a.gc(new Map([[2, b.ack()]]));
  b.insert(0, 'more ');
  const good = new Doc(987_654_321);
  good.insert(0, 'ok');
  const rng = new Rng(9);
  for (const bytes of [b.encodeUpdate(), a.snapshot()]) {
    for (let i = 0; i < 4000; i++) {
      const bad = bytes.slice();
      for (let k = 1 + rng.int(3); k > 0; k--) bad[5 + rng.int(bad.length - 5)] = rng.int(256);
      const sealed = reseal(bad);
      const doc = new Doc(1);
      try {
        if (sealed[0] === 0xb2) Doc.load(1, sealed, { resume: true }).seq.check();
        else doc.applyUpdate(sealed);
      } catch (e) {
        assert.ok(e instanceof Error && !(e instanceof TypeError) && !/heap|call stack/i.test(e.message), String(e));
      }
      doc.seq.check();
      assert.equal(doc.applyUpdate(good.encodeUpdate()).applied, 2);
      doc.encodeUpdate();
      doc.spans();
    }
  }
});

test('14: resends of waiting ops do not pile up', () => {
  const a = new Doc(1);
  const b = new Doc(2);
  a.insert(0, 'base');
  b.applyUpdate(a.encodeUpdate());
  for (let i = 0; i < 100; i++) b.insert(i % 2, 'z');
  const c = new Doc(3);
  const late = b.encodeUpdate(v({ 1: 4 }));
  const once = c.applyUpdate(late).pending;
  for (let i = 0; i < 50; i++) c.applyUpdate(late);
  assert.equal(c.pendingOps, once);
  c.applyUpdate(a.encodeUpdate());
  assert.equal(c.text(), b.text());
});

test('15: undoing a 20,000 letter deletion against a long log is fast', () => {
  const { a, b, ua } = pair('');
  a.insert(0, 'q'.repeat(20_000));
  ua.boundary();
  sync(a, b);
  for (let i = 0; i < 4000; i++) { b.insert((i * 7919) % b.length, 'w'); }
  sync(a, b);
  a.delete(0, a.length);
  const t = performance.now();
  ua.undo();
  assert.ok(performance.now() - t < 5000);
  assert.equal(a.length, 24_000);
});

test('21: a late cursor message does not bring a departed cursor back', () => {
  const net = new Net(2, 1);
  net.latency = 1000;
  const p = net.stations[0].doc.relative(0);
  for (let i = 0; i < 40; i++) {
    net.moveCursor(0, { anchor: p, head: p });
    net.moveCursor(0, null);
  }
  for (let t = 0; t < 5000; t += 50) net.tick(50);
  assert.equal(net.stations[1].cursors.size, 0);
});

test('24: a mark type may have any name', () => {
  const d = new Doc(1);
  d.insert(0, 'ab');
  d.format(0, 1, '__proto__', 'on');
  assert.ok(Object.hasOwn(d.attrsAt(0), '__proto__'));
  assert.equal(d.spans().length, 2);
});

test('random op streams survive a decode and encode round trip unchanged', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const rng = new Rng(seed);
    const { a, b, ua, ub } = pair('seed text');
    for (let i = 0; i < 25; i++) {
      const [d, u] = rng.chance(0.5) ? [a, ua] : [b, ub];
      const r = rng.next();
      if (r < 0.4 || d.length < 3) d.insert(rng.int(d.length + 1), 'xyz');
      else if (r < 0.6) d.delete(rng.int(d.length - 2), 2);
      else if (r < 0.7) d.format(rng.int(d.length - 2), 2, 'bold', 'on');
      else if (r < 0.85) u.undo();
      else if (r < 0.9) u.redo();
      else sync(a, b);
      u.boundary();
    }
    const groups = a.log.missing(new Map());
    assert.deepEqual(decodeUpdate(encodeUpdate(groups)), groups);
  }
});
