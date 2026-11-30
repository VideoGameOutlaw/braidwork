import assert from 'node:assert/strict';
import { decodeUpdate, Doc, dominates, UndoManager } from '../src/engine/index.ts';
import type { Ack, Op, Version } from '../src/engine/index.ts';
import { NaiveDoc } from '../src/reference/naive.ts';
import type { Rng } from './prop.ts';

/**
 * One step of a random multi-peer history. Positions are raw numbers reduced modulo the current length, so a
 * step stays valid when the shrinker removes or changes others.
 */
export type Step =
  | { t: 'ins'; p: number; at: number; s: string }
  | { t: 'del'; p: number; at: number; n: number }
  | { t: 'fmt'; p: number; at: number; n: number; k: number; on: boolean }
  | { t: 'send'; p: number; to: number; dup: boolean; partial: boolean }
  | { t: 'gossip'; p: number; to: number }
  | { t: 'cut'; p: number; to: number }
  | { t: 'heal' }
  | { t: 'flush'; seed: number }
  | { t: 'undo'; p: number }
  | { t: 'redo'; p: number }
  | { t: 'gc'; p: number }
  | { t: 'forget'; p: number }
  | { t: 'reload'; p: number };

const TYPES = ['bold', 'italic', 'link'] as const;

export interface Options { peers: number; undo: boolean; gc: boolean; reload: boolean }

export function generate(rng: Rng, o: Options): Step[] {
  const n = 8 + rng.int(60);
  const steps: Step[] = [];
  const hot = rng.int(1000);
  for (let i = 0; i < n; i++) {
    const p = rng.int(o.peers);
    const to = rng.int(o.peers);
    const at = rng.chance(0.4) ? hot : rng.int(1000);
    const r = rng.next();
    if (r < 0.36) steps.push({ t: 'ins', p, at, s: String.fromCharCode(97 + p).repeat(1).concat('xyzwv'.slice(0, rng.int(5))) });
    else if (r < 0.54) steps.push({ t: 'del', p, at, n: 1 + rng.int(4) });
    else if (r < 0.68) steps.push({ t: 'fmt', p, at, n: 1 + rng.int(6), k: rng.int(3), on: rng.chance(0.7) });
    else if (r < 0.80) steps.push({ t: 'send', p, to, dup: rng.chance(0.3), partial: rng.chance(0.4) });
    else if (r < 0.86) steps.push({ t: 'gossip', p, to });
    else if (r < 0.89) steps.push({ t: 'cut', p, to });
    else if (r < 0.91) steps.push({ t: 'heal' });
    else if (r < 0.94) steps.push({ t: 'flush', seed: rng.int(1000) });
    else if (o.undo && r < 0.98) steps.push(rng.chance(0.7) ? { t: 'undo', p } : { t: 'redo', p });
    else if (o.gc && r < 0.99) steps.push({ t: rng.chance(0.5) ? 'gc' : 'forget', p });
    else if (o.reload) steps.push({ t: 'reload', p });
  }
  return steps;
}

export function simplify(s: Step): Step[] {
  const out: Step[] = [];
  if (s.t === 'ins') {
    if (s.s.length > 1) out.push({ ...s, s: s.s[0] });
    if (s.at > 0) out.push({ ...s, at: 0 }, { ...s, at: s.at >> 1 });
  } else if (s.t === 'del' || s.t === 'fmt') {
    if (s.n > 1) out.push({ ...s, n: 1 });
    if (s.at > 0) out.push({ ...s, at: 0 }, { ...s, at: s.at >> 1 });
  } else if (s.t === 'send') {
    if (s.dup) out.push({ ...s, dup: false });
    if (s.partial) out.push({ ...s, partial: false });
  }
  return out;
}

export class World {
  docs: Doc[];
  undos: UndoManager[];
  /** Every op ever generated, in generation order. Feeds the reference. */
  all: Op[] = [];
  /** Messages in flight, delivered in random order. */
  wire: { to: number; bytes: Uint8Array }[] = [];
  cuts = new Set<string>();
  /** Last version each peer has told every other peer. */
  acks: Map<number, Ack>[];
  private readonly o: Options;

  constructor(o: Options) {
    this.o = o;
    this.docs = Array.from({ length: o.peers }, (_, i) => new Doc(i + 1));
    this.undos = [];
    this.acks = this.docs.map(() => new Map());
    this.docs.forEach((_, i) => this.attach(i));
  }

  private attach(i: number): void {
    this.undos[i] = new UndoManager(this.docs[i]);
    const record = this.docs[i].onLocal;
    this.docs[i].onLocal = (c, ops) => {
      this.all.push(...ops);
      if (this.o.undo) record?.(c, ops);
    };
  }

  private cut(a: number, b: number): boolean { return this.cuts.has(`${Math.min(a, b)}-${Math.max(a, b)}`); }

  /** Run one step, checking what a local edit must do to the local text. */
  step(s: Step): void {
    if (s.t === 'heal') { this.cuts.clear(); return; }
    if (s.t === 'flush') { this.deliver(s.seed); return; }
    const d = this.docs[s.p];
    if (s.t === 'ins') {
      const at = s.at % (d.length + 1);
      const text = d.text();
      d.insert(at, s.s);
      assert.equal(d.text(), text.slice(0, at) + s.s + text.slice(at), 'a local insert is a string splice');
      this.undos[s.p].boundary();
    } else if (s.t === 'del') {
      if (d.length === 0) return;
      const at = s.at % d.length;
      const n = Math.min(s.n, d.length - at);
      const text = d.text();
      d.delete(at, n);
      assert.equal(d.text(), text.slice(0, at) + text.slice(at + n), 'a local delete is a string splice');
      this.undos[s.p].boundary();
    } else if (s.t === 'fmt') {
      if (d.length === 0) return;
      const at = s.at % d.length;
      const n = Math.min(s.n, d.length - at);
      const type = TYPES[s.k];
      d.format(at, n, type, s.on ? 'on' : null);
      for (let i = at; i < at + n; i++) assert.equal(d.attrsAt(i)[type], s.on ? 'on' : undefined, 'a local mark wins');
      this.undos[s.p].boundary();
    } else if (s.t === 'send') {
      if (s.p === s.to) return;
      const since: Version = s.partial ? new Map([...d.version()].map(([k, v]) => [k, Math.max(d.floor.get(k) ?? 0, v - 3)])) : new Map(d.floor);
      const bytes = d.encodeUpdate(since);
      if (this.cut(s.p, s.to)) return;
      this.wire.push({ to: s.to, bytes });
      if (s.dup) this.wire.push({ to: s.to, bytes });
    } else if (s.t === 'gossip') this.gossip(s.p, s.to);
    else if (s.t === 'cut') { if (s.p !== s.to) this.cuts.add(`${Math.min(s.p, s.to)}-${Math.max(s.p, s.to)}`); }
    else if (s.t === 'undo') this.undos[s.p].undo();
    else if (s.t === 'redo') this.undos[s.p].redo();
    else if (s.t === 'gc') this.gc(s.p);
    else if (s.t === 'forget') this.undos[s.p].clear();
    else if (s.t === 'reload') {
      // A crashed peer loses its undo history; until it speaks again others hold on to its deletions.
      const copy = Doc.load(d.peer, d.snapshot(), { resume: true });
      assert.deepEqual(copy.spans(), d.spans(), 'a snapshot restores the state');
      assert.deepEqual([...copy.version()].sort(), [...d.version()].sort());
      copy.seq.check();
      this.docs[s.p] = copy;
      this.attach(s.p);
    }
  }

  gossip(from: number, to: number): void {
    if (from === to || this.cut(from, to)) return;
    const a = this.docs[from];
    const b = this.docs[to];
    b.applyUpdate(a.encodeUpdate(b.version()));
    for (const [peer, v] of [...this.acks[from], [from + 1, a.ack()] as const]) {
      const old = this.acks[to].get(peer);
      if (old === undefined || dominates(v.version, old.version)) this.acks[to].set(peer, v);
    }
  }

  gc(p: number): number {
    const acks = new Map(this.acks[p]);
    for (let i = 0; i < this.o.peers; i++) if (i !== p && !acks.has(i + 1)) return 0;
    const before = this.docs[p].spans();
    const res = this.docs[p].gc(acks);
    assert.deepEqual(this.docs[p].spans(), before, 'collection never changes the document');
    this.docs[p].seq.check();
    return res?.removed ?? 0;
  }

  deliver(seed: number): void {
    const order = this.wire.map((m, i) => ({ m, k: Math.imul(i + 1, 2654435761 + seed * 2) >>> 0 }));
    order.sort((a, b) => a.k - b.k);
    this.wire = [];
    for (const { m } of order) this.docs[m.to].applyUpdate(m.bytes);
  }

  settle(): void {
    this.cuts.clear();
    this.deliver(1);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < this.docs.length; i++) for (let j = 0; j < this.docs.length; j++) this.gossip(i, j);
    }
  }

  /** The reference fed with everything ever generated. */
  oracle(): NaiveDoc {
    const n = new NaiveDoc();
    n.feed(this.all);
    assert.equal(n.stuck, 0);
    return n;
  }

  checkConverged(): void {
    this.settle();
    const oracle = this.oracle();
    const want = oracle.text();
    const spans = oracle.spans();
    for (const d of this.docs) {
      d.seq.check();
      assert.equal(d.pendingOps, 0);
      assert.equal(d.text(), want, 'text equals the reference');
      assert.deepEqual(d.spans(), spans, 'marks equal the reference');
      assert.equal(d.length, want.length);
      if (d.floor.size === 0) {
        const bytes = d.encodeUpdate();
        const copy = new Doc(99);
        copy.applyUpdate(bytes);
        assert.deepEqual(copy.spans(), spans, 'a full update rebuilds the document');
        assert.deepEqual(decodeUpdate(bytes).flat().length, d.log.runs);
      }
    }
  }
}
