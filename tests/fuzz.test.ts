import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Doc } from '../src/engine/index.ts';
import type { Version } from '../src/engine/index.ts';
import { NaiveDoc } from '../src/reference/naive.ts';
import { generate, simplify, World } from './history.ts';
import type { Options, Step } from './history.ts';
import { forAll, report, Rng } from './prop.ts';

const RUNS = Number(process.env['FUZZ_RUNS'] ?? 2000);
const SEED = Number(process.env['FUZZ_SEED'] ?? 1);

function check(name: string, runs: number, o: Options, run: (steps: readonly Step[]) => void): void {
  test(`${name} (${runs} histories)`, () => {
    const f = forAll<Step>({ runs, seed: SEED, generate: (r) => generate(r, o), run, simplify });
    if (f !== null) assert.fail(report(f));
  });
}

const plain: Options = { peers: 4, undo: false, gc: false, reload: false };

check('text and marks converge to the reference', RUNS, plain, (steps) => {
  const w = new World(plain);
  for (const s of steps) w.step(s);
  w.checkConverged();
});

const everything: Options = { peers: 3, undo: true, gc: false, reload: true };
check('undo, redo and reloads converge to the reference', RUNS, everything, (steps) => {
  const w = new World(everything);
  for (const s of steps) w.step(s);
  w.checkConverged();
});

const gc: Options = { peers: 3, undo: true, gc: true, reload: true };
check('garbage collection is safe at every moment', RUNS, gc, (steps) => {
  const w = new World(gc);
  steps.forEach((s, i) => {
    w.step(s);
    if (i % 9 === 8) { w.gossip(i % 3, (i + 1) % 3); w.gossip((i + 1) % 3, (i + 2) % 3); w.gc(i % 3); }
  });
  // Round two after everyone has collected: edits on collected replicas must still converge.
  w.settle();
  if (steps.length % 2 === 0) for (const u of w.undos) u.clear();
  for (let p = 0; p < 3; p++) for (let q = 0; q < 3; q++) w.gossip(p, q);
  for (let p = 0; p < 3; p++) w.gc(p);
  for (let p = 0; p < 3; p++) if (w.undos[p].canUndo) w.undos[p].undo();
  for (let p = 0; p < 3; p++) w.step({ t: 'reload', p });
  for (let p = 0; p < 3; p++) w.step({ t: 'ins', p, at: 7 * p + 3, s: 'late' });
  for (let p = 0; p < 3; p++) w.step({ t: 'del', p, at: 5 * p, n: 3 });
  for (let p = 0; p < 3; p++) w.step({ t: 'ins', p, at: 2, s: 'r' });
  w.checkConverged();
});

check('generated origins agree with the reference', Math.ceil(RUNS / 4), plain, (steps) => {
  const w = new World(plain);
  for (const s of steps) {
    if (s.t === 'ins') {
      const d = w.docs[s.p];
      const at = s.at % (d.length + 1);
      const n = new NaiveDoc();
      n.feed([...d.log.within(d.version())]);
      const o = d.seq.origin(at);
      assert.deepEqual(
        { parent: `${o.parent.peer}:${o.parent.ctr}`, side: o.side, ro: o.ro.peer === 0 ? null : `${o.ro.peer}:${o.ro.ctr}` },
        n.origin(at),
      );
    }
    w.step(s);
  }
});

check('time travel equals replay', Math.ceil(RUNS / 4), plain, (steps) => {
  const w = new World(plain);
  const marks: { p: number; at: Version; spans: unknown }[] = [];
  for (const s of steps) {
    w.step(s);
    if ('p' in s) marks.push({ p: s.p, at: w.docs[s.p].version(), spans: w.docs[s.p].spans() });
  }
  w.settle();
  for (const m of marks) assert.deepEqual(w.docs[0].checkout(m.at), m.spans, 'a past version looks as it did then');
});

check('every element stays between the neighbours it was typed between', Math.ceil(RUNS / 4), plain, (steps) => {
  const w = new World(plain);
  const claims: { left: string | null; me: string; right: string | null }[] = [];
  for (const s of steps) {
    if (s.t !== 'ins') { w.step(s); continue; }
    const d = w.docs[s.p];
    const at = s.at % (d.length + 1);
    const key = (i: number): string | null => {
      const id = d.seq.idAtIndex(i);
      return id === null ? null : `${id.peer}:${id.ctr}`;
    };
    const left = at === 0 ? null : key(at - 1);
    const right = key(at);
    w.step(s);
    const me = key(at);
    assert.ok(me !== null);
    claims.push({ left, me, right });
  }
  w.settle();
  const order = new Map(w.oracle().ids().map((k, i) => [k, i]));
  const at = (k: string): number => order.get(k) ?? assert.fail(`lost ${k}`);
  for (const c of claims) {
    if (c.left !== null) assert.ok(at(c.left) < at(c.me));
    if (c.right !== null) assert.ok(at(c.me) < at(c.right));
  }
});

test('undoing everything leaves exactly the other user\'s work (1000 histories)', () => {
  for (let seed = 1; seed <= 1000; seed++) {
    const rng = new Rng(seed);
    const o: Options = { peers: 2, undo: true, gc: false, reload: false };
    const w = new World(o);
    w.step({ t: 'ins', p: 0, at: 0, s: 'The quick brown fox' });
    w.settle();
    // Both users start from the same text and edit without seeing each other.
    const alone = new Doc(2);
    alone.applyUpdate(w.docs[0].encodeUpdate());
    const steps = Array.from({ length: 12 }, () => generate(rng, o).find((s) => s.t === 'ins' || s.t === 'del' || s.t === 'fmt')).filter((s) => s !== undefined);
    let mine = 0;
    for (const s of steps) {
      if (s.t === 'ins' && s.p === 1) alone.insert(s.at % (alone.length + 1), s.s);
      if (s.t === 'del' && s.p === 1 && alone.length > 0) { const at = s.at % alone.length; alone.delete(at, Math.min(s.n, alone.length - at)); }
      if (s.t === 'fmt' && s.p === 1 && alone.length > 0) {
        const at = s.at % alone.length;
        alone.format(at, Math.min(s.n, alone.length - at), ['bold', 'italic', 'link'][s.k], s.on ? 'on' : null);
      }
      const v = w.docs[0].version().get(1) ?? 0;
      w.step(s);
      if ((w.docs[0].version().get(1) ?? 0) > v) mine++;
    }
    w.settle();
    const merged = w.docs[0].spans();
    for (let i = 0; i < mine; i++) assert.ok(w.undos[0].undo(), `seed ${seed}: step ${i} can be undone`);
    w.settle();
    assert.deepEqual(w.docs[1].spans(), alone.spans(), `seed ${seed}: text and formatting`);
    while (w.undos[0].redo());
    assert.equal(w.docs[0].text().length, merged.reduce((n, s) => n + s.text.length, 0), `seed ${seed}: redo length`);
    w.checkConverged();
  }
});

test('a single user can undo to the start and redo to the end (400 histories)', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const o: Options = { peers: 1, undo: true, gc: false, reload: false };
    const w = new World(o);
    const states = [JSON.stringify(w.docs[0].spans())];
    for (const s of generate(new Rng(seed), o)) {
      if (s.t !== 'ins' && s.t !== 'del' && s.t !== 'fmt') continue;
      const v = w.docs[0].version().get(1);
      w.step(s);
      if (w.docs[0].version().get(1) !== v) states.push(JSON.stringify(w.docs[0].spans()));
    }
    for (let i = states.length - 2; i >= 0; i--) {
      assert.ok(w.undos[0].undo());
      assert.equal(JSON.stringify(w.docs[0].spans()), states[i], `seed ${seed}: undo to ${i}`);
    }
    assert.equal(w.undos[0].undo(), false);
    for (let i = 1; i < states.length; i++) {
      assert.ok(w.undos[0].redo());
      assert.equal(JSON.stringify(w.docs[0].spans()), states[i], `seed ${seed}: redo to ${i}`);
    }
    assert.equal(w.undos[0].redo(), false);
  }
});
