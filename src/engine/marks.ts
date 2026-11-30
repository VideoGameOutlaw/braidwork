import type { Sequence } from './sequence.ts';
import { idKey } from './types.ts';
import type { Attrs, Id, MarkOp, Span, UnmarkOp } from './types.ts';

/** Mark types whose end does not grow when text is typed right after it. */
export const NON_EXPANDING: ReadonlySet<string> = new Set(['link', 'comment']);

/**
 * Marks of one type replace each other. To let several overlap, put an id after a colon: `comment:17` and
 * `comment:18` are different types of the same kind.
 */
export function expands(type: string): boolean {
  return !NON_EXPANDING.has(type.split(':', 1)[0]);
}

/** Does mark op a win over b? Last writer by Lamport clock, then by peer. */
export function wins(a: MarkOp, b: MarkOp): boolean {
  return a.lamport !== b.lamport ? a.lamport > b.lamport : a.peer > b.peer;
}

export type Winners = Map<string, MarkOp>;

export interface Piece { peer: number; ctr: number; len: number; text: string; winners: Winners }

/** All mark ops of a document. Ranges are anchored to element boundaries, so they never need rewriting. */
export class MarkStore {
  readonly ops: MarkOp[] = [];
  private byKey = new Map<string, MarkOp>();
  readonly retractions: UnmarkOp[] = [];
  private retracted = new Map<string, UnmarkOp[]>();

  add(op: MarkOp): void {
    const key = idKey(op);
    if (this.byKey.has(key)) return;
    this.byKey.set(key, op);
    this.ops.push(op);
  }

  get(id: Id): MarkOp | null { return this.byKey.get(idKey(id)) ?? null; }

  retract(op: UnmarkOp): void {
    const key = idKey(op.target);
    this.retractions.push(op);
    this.retracted.set(key, [...(this.retracted.get(key) ?? []), op]);
  }

  /** Is the mark in force, counting only retractions that `seen` accepts? */
  active(m: MarkOp, seen: (op: UnmarkOp) => boolean = () => true): boolean {
    return !(this.retracted.get(idKey(m)) ?? []).some(seen);
  }

  /** The half-open position range of a mark, tombstones counted. */
  private range(seq: Sequence, m: MarkOp): [number, number] {
    const s = seq.position(m.start);
    const e = m.end.peer === 0 ? seq.tree.total : seq.position(m.end);
    if (s === null || e === null) return [0, 0];
    return [s, m.endAfter ? e + 1 : e];
  }

  anchors(): Id[] {
    return this.ops.flatMap((m) => [m.start, m.end]);
  }

  /** Winning marks for one element, by brute force over the mark list. */
  at(seq: Sequence, id: Id): Winners {
    const out: Winners = new Map();
    if (this.ops.length === 0) return out;
    const p = seq.position(id);
    if (p === null) return out;
    for (const m of this.ops) {
      if (!this.active(m)) continue;
      const [s, e] = this.range(seq, m);
      if (p < s || p >= e) continue;
      const cur = out.get(m.type);
      if (cur === undefined || wins(m, cur)) out.set(m.type, m);
    }
    return out;
  }

  /** Sweep the sequence once, yielding text pieces with their winning marks. */
  *sweep(
    seq: Sequence,
    visible: (peer: number, ctr: number) => number,
    include: (m: MarkOp) => boolean,
  ): Generator<Piece> {
    const events: { pos: number; m: MarkOp; on: boolean }[] = [];
    for (const m of this.ops) {
      if (!include(m)) continue;
      const [s, e] = this.range(seq, m);
      if (s >= e) continue;
      events.push({ pos: s, m, on: true }, { pos: e, m, on: false });
    }
    events.sort((a, b) => a.pos - b.pos);
    const active = new Map<string, Set<MarkOp>>();
    let winners: Winners = new Map();
    let ei = 0;
    let pos = 0;
    for (const b of seq.tree.blocks()) {
      const end = pos + b.len;
      let off = 0;
      while (off < b.len) {
        let dirty = false;
        for (; ei < events.length && events[ei].pos <= pos + off; ei++) {
          const { m, on } = events[ei];
          let set = active.get(m.type);
          if (set === undefined) active.set(m.type, (set = new Set()));
          if (on) set.add(m);
          else set.delete(m);
          dirty = true;
        }
        if (dirty) {
          winners = new Map();
          for (const [type, set] of active) {
            let best: MarkOp | null = null;
            for (const m of set) if (best === null || wins(m, best)) best = m;
            if (best !== null) winners.set(type, best);
          }
        }
        const stop = ei < events.length ? Math.min(end, events[ei].pos) : end;
        // visible() returns +n for n visible elements from here, -n for n hidden ones.
        let n = b.peer === 0 || b.text === null ? -(b.len - off) : visible(b.peer, b.ctr + off);
        const room = stop - pos - off;
        const take = Math.min(Math.abs(n), room);
        n = n > 0 ? take : -take;
        if (n > 0) yield { peer: b.peer, ctr: b.ctr + off, len: n, text: (b.text ?? '').slice(off, off + n), winners };
        off += take;
      }
      pos = end;
    }
  }
}

export function attrsOf(w: Winners): Attrs {
  const out: [string, string][] = [];
  for (const type of [...w.keys()].sort()) {
    const v = w.get(type)?.value ?? null;
    if (v !== null) out.push([type, v]);
  }
  // fromEntries defines own properties, whatever they are called.
  return Object.fromEntries(out);
}

export function sameAttrs(a: Attrs, b: Attrs): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

export function toSpans(pieces: Iterable<Piece>): Span[] {
  const out: Span[] = [];
  for (const p of pieces) {
    const attrs = attrsOf(p.winners);
    const last = out[out.length - 1];
    if (last !== undefined && sameAttrs(last.attrs, attrs)) last.text += p.text;
    else out.push({ text: p.text, attrs });
  }
  return out;
}
