import { Block } from './block.ts';
import { decodeSnapshot, decodeUpdate, encodeSnapshot, encodeUpdate } from './codec.ts';
import { OpLog } from './log.ts';
import { attrsOf, expands, MarkStore, toSpans } from './marks.ts';
import type { Piece, Winners } from './marks.ts';
import { Sequence } from './sequence.ts';
import { covers, dominates, elements, LEFT, meet, NIL, sliceOp } from './types.ts';
import type { Ack, Attrs, DeleteOp, Id, IdRun, InsertOp, MarkOp, Op, Span, UndeleteOp, UnmarkOp, Version } from './types.ts';

/** A cursor position that survives edits. It sticks to the element on its right or left. */
export interface RelativePosition { id: Id; stick: 'left' | 'right' }

/** What a local edit did, in terms that undo can reverse later. */
export type Change =
  | { kind: 'ins'; runs: IdRun[] }
  | { kind: 'del'; ops: DeleteOp[] }
  | { kind: 'undel'; runs: IdRun[] }
  | { kind: 'mark'; op: MarkOp }
  | { kind: 'unmark'; op: MarkOp };

export interface ApplyResult { applied: number; pending: number; rejected: number }

export class Doc {
  readonly peer: number;
  readonly seq = new Sequence();
  readonly log = new OpLog();
  readonly marks = new MarkStore();
  /** Everything at or below the floor has been collected and can no longer be replayed. */
  floor: Version = new Map();
  /** Set by an undo manager: the lowest of this peer's counters it might still retract. */
  retractable: (() => number) | null = null;
  /** Deletions below the floor that their authors may still retract. */
  private tentative: DeleteOp[] = [];
  onLocal: ((change: Change, ops: Op[]) => void) | null = null;
  private vv: Version = new Map();
  private heads = new Map<number, number>();
  private clock = 0;
  private rejected = 0;
  private loading = false;
  private waiting = new Map<number, Op[]>();
  private listeners = new Set<() => void>();

  constructor(peer: number) {
    if (!Number.isSafeInteger(peer) || peer <= 0) throw new Error('peer ids are positive integers');
    this.peer = peer;
  }

  // Reading

  get length(): number { return this.seq.length; }

  text(): string { return this.seq.text(); }

  version(): Version { return new Map(this.vv); }

  frontier(): Id[] {
    return [...this.heads].map(([peer, ctr]) => ({ peer, ctr })).sort((a, b) => a.peer - b.peer);
  }

  get pendingOps(): number {
    let n = 0;
    for (const l of this.waiting.values()) n += l.length;
    return n;
  }

  private seen = (peer: number, ctr: number): number => {
    const b = this.seq.ids.find(peer, ctr);
    if (b === null) return -1;
    const n = b.len - (ctr - b.ctr);
    return b.deleted ? -n : n;
  };

  pieces(): Piece[] {
    return [...this.marks.sweep(this.seq, this.seen, (m) => this.marks.active(m))];
  }

  spans(): Span[] { return toSpans(this.pieces()); }

  attrsAt(index: number): Attrs { return attrsOf(this.winnersAt(index)); }

  winnersAt(index: number): Winners {
    const id = this.seq.idAtIndex(index);
    return id === null ? new Map() : this.marks.at(this.seq, id);
  }

  // Local edits

  /** With `attrs` the text gets exactly that formatting; with null it takes whatever the anchors give it. */
  insert(index: number, text: string, attrs?: Attrs | null): void {
    if (index < 0 || index > this.length) throw new RangeError(`index ${index} out of range`);
    if (text.length === 0) return;
    const target = attrs === null ? null : this.targetAttrs(index, attrs);
    const op: Op = {
      kind: 'ins', peer: this.peer, ctr: this.next(), len: text.length, deps: this.deps(),
      ...this.seq.origin(index), text,
    };
    this.commit(op);
    this.onLocal?.({ kind: 'ins', runs: [{ peer: op.peer, ctr: op.ctr, len: op.len }] }, [op]);
    if (target !== null) this.settle(index, text.length, target);
    this.notify();
  }

  /**
   * The formatting new text must have, or null when the anchors alone already produce it. Anchors give the
   * right answer unless tombstones sit between the neighbours, because a mark may then end inside the gap.
   */
  private targetAttrs(index: number, attrs: Attrs | undefined): Attrs | null {
    if (attrs !== undefined) return attrs;
    if (this.marks.ops.length === 0) return null;
    const a = index === 0 ? null : this.seq.tree.findVisible(index - 1);
    const b = this.seq.tree.findVisible(index);
    if (a !== null && b !== null && a.block === b.block) return null;
    const before = a?.block ?? this.seq.root;
    const gap = this.seq.tree.next(before);
    if (gap === null || gap === b?.block) return null;
    const left = a === null ? new Map() : this.winnersAt(index - 1);
    const right = b === null ? new Map() : this.winnersAt(index);
    const out: [string, string][] = [];
    for (const [type, value] of Object.entries(attrsOf(left))) {
      if (expands(type) || (right.get(type) !== undefined && right.get(type) === left.get(type))) out.push([type, value]);
    }
    return Object.fromEntries(out);
  }

  /** Emit the mark ops that bring [index, index + len) to exactly `target`. */
  settle(index: number, len: number, target: Attrs): void {
    const have = new Map(Object.entries(this.attrsAt(index)));
    const wanted = new Map(Object.entries(target));
    for (const type of new Set([...have.keys(), ...wanted.keys()])) {
      const want = wanted.get(type) ?? null;
      if ((have.get(type) ?? null) !== want) this.format(index, len, type, want);
    }
  }

  delete(index: number, len: number): void {
    if (len === 0) return;
    if (index < 0 || index + len > this.length) throw new RangeError('range out of bounds');
    const ops: DeleteOp[] = [];
    for (const run of this.seq.runs(index, len)) {
      const op: DeleteOp = {
        kind: 'del', peer: this.peer, ctr: this.next(), len: run.len, deps: this.deps(),
        target: { peer: run.peer, ctr: run.ctr }, dir: 1,
      };
      this.commit(op);
      ops.push(op);
    }
    this.onLocal?.({ kind: 'del', ops }, ops);
    this.notify();
  }

  /** Delete specific elements, wherever they are now. Elements already gone are ignored. */
  deleteIds(runs: readonly IdRun[]): void {
    for (const r of runs) {
      const end = r.ctr + r.len;
      for (let b = this.seq.ids.seek(r.peer, r.ctr), c = r.ctr; b !== null && c < end && b.ctr < end; b = this.seq.ids.seek(r.peer, c)) {
        c = Math.max(c, b.ctr);
        const n = Math.min(b.ctr + b.len, end) - c;
        const at = b.deleted ? null : this.seq.indexOf({ peer: r.peer, ctr: c });
        c += n;
        if (at !== null) this.delete(at, n);
      }
    }
  }

  /** Take back deletions this peer made. Text that someone else also deleted stays deleted. */
  undelete(ops: readonly DeleteOp[]): void {
    const made: UndeleteOp[] = [];
    for (const d of ops) {
      if (d.peer !== this.peer) throw new Error('only the author can retract a deletion');
      const op: UndeleteOp = {
        kind: 'undel', peer: this.peer, ctr: this.next(), len: d.len, deps: this.deps(), target: d.target, dir: d.dir, undoes: d.ctr,
      };
      this.commit(op);
      made.push(op);
    }
    const runs = made.map((op) => ({ peer: op.target.peer, ctr: elements(op)[0], len: op.len }));
    this.onLocal?.({ kind: 'undel', runs }, made);
    this.notify();
  }

  /** Take back a mark this peer made. Whatever it covers falls back to the next winning mark. */
  unmark(mark: MarkOp): void {
    if (mark.peer !== this.peer) throw new Error('only the author can retract a mark');
    const op: UnmarkOp = {
      kind: 'unmark', peer: this.peer, ctr: this.next(), len: 1, deps: this.deps(), target: { peer: mark.peer, ctr: mark.ctr },
    };
    this.commit(op);
    this.onLocal?.({ kind: 'unmark', op: mark }, [op]);
    this.notify();
  }

  /** Apply a retracted mark again, over the same anchors, as a new mark. */
  remark(mark: MarkOp): void {
    const { type, value, start, end, endAfter } = mark;
    const op: MarkOp = {
      kind: 'mark', peer: this.peer, ctr: this.next(), len: 1, deps: this.deps(), lamport: this.clock + 1,
      type, value, start, end, endAfter,
    };
    this.commit(op);
    this.onLocal?.({ kind: 'mark', op }, [op]);
    this.notify();
  }

  /** Set or clear (value null) a mark on a range. */
  format(index: number, len: number, type: string, value: string | null): void {
    if (len === 0) return;
    if (index < 0 || index + len > this.length) throw new RangeError('range out of bounds');
    const start = this.seq.idAtIndex(index);
    const last = this.seq.idAtIndex(index + len - 1);
    if (start === null || last === null) throw new RangeError('range out of bounds');
    const endAfter = !expands(type);
    const op: MarkOp = {
      kind: 'mark', peer: this.peer, ctr: this.next(), len: 1, deps: this.deps(), lamport: this.clock + 1,
      type, value, start, end: endAfter ? last : this.seq.idAtIndex(index + len) ?? NIL, endAfter,
    };
    this.commit(op);
    this.onLocal?.({ kind: 'mark', op }, [op]);
    this.notify();
  }

  private next(): number { return this.vv.get(this.peer) ?? 0; }

  private deps(): Id[] { return this.frontier().filter((h) => h.peer !== this.peer); }

  private commit(op: Op): void {
    if (op.kind === 'ins') this.seq.insert(op);
    else if (op.kind === 'del' || op.kind === 'undel') this.seq.adjust(op.target.peer, ...elements(op), op.kind === 'del' ? 1 : -1);
    else if (op.kind === 'unmark') this.marks.retract(op);
    else {
      this.marks.add(op);
      this.clock = Math.max(this.clock, op.lamport);
    }
    for (const d of op.deps) if (this.heads.get(d.peer) === d.ctr) this.heads.delete(d.peer);
    this.heads.set(op.peer, op.ctr + op.len - 1);
    this.vv.set(op.peer, op.ctr + op.len);
    this.log.push(op);
  }

  // Synchronisation

  /** Everything a replica at `since` is missing. */
  encodeUpdate(since: Version = new Map()): Uint8Array {
    if (!dominates(since, this.floor)) throw new Error('history below the floor was collected; send a snapshot');
    return encodeUpdate(this.log.missing(since));
  }

  /** Merge an update. Duplicates are ignored and ops with missing dependencies wait in a buffer. */
  applyUpdate(bytes: Uint8Array): ApplyResult {
    return this.applyOps(decodeUpdate(bytes).flat());
  }

  applyOps(ops: readonly Op[]): ApplyResult {
    this.rejected = 0;
    const touched = new Set<number>();
    for (const op of ops) {
      if (op.ctr + op.len <= (this.vv.get(op.peer) ?? 0)) continue;
      const q = this.waiting.get(op.peer);
      if (q === undefined) this.waiting.set(op.peer, [op]);
      else q.push(op);
      touched.add(op.peer);
    }
    for (const peer of touched) {
      const q = this.waiting.get(peer) ?? [];
      q.sort((a, b) => a.ctr - b.ctr || b.len - a.len);
      // Drop resends that are already queued.
      let end = -1;
      this.waiting.set(peer, q.filter((op) => {
        if (op.ctr + op.len <= end) return false;
        end = op.ctr + op.len;
        return true;
      }));
    }
    const applied = this.drain();
    if (applied > 0) this.notify();
    return { applied, pending: this.pendingOps, rejected: this.rejected };
  }

  /** Does everything an op names exist in the version it depends on? */
  private valid(op: Op): boolean {
    const known = (i: Id): boolean => (i.peer === 0 ? i.ctr === 0 : i.ctr >= 0 && covers(this.vv, i));
    if (!Number.isSafeInteger(op.peer) || op.peer <= 0 || op.ctr < 0 || op.len <= 0 || !Number.isSafeInteger(op.ctr + op.len)) return false;
    switch (op.kind) {
      case 'ins': return op.text.length === op.len && this.validInsert(op, known);
      case 'del':
      case 'undel': {
        const [from, to] = elements(op);
        if (op.target.peer <= 0 || from < 0 || !covers(this.vv, { peer: op.target.peer, ctr: to - 1 })) return false;
        return op.kind === 'del' || this.deletes(op);
      }
      case 'mark': return op.len === 1 && Number.isSafeInteger(op.lamport) && op.start.peer !== 0 && known(op.start) && known(op.end);
      case 'unmark': return op.len === 1 && op.target.peer === op.peer && this.marks.get(op.target) !== null;
    }
  }

  private validInsert(op: InsertOp, known: (i: Id) => boolean): boolean {
    if (!known(op.parent) || !known(op.ro)) return false;
    const up = this.seq.locate(op.parent);
    if (up === null) return false;
    if (op.side === LEFT) return op.parent.peer !== 0;
    if (op.ro.peer !== 0 && this.seq.locate(op.ro) === null) return false;
    // Only a snapshot, which keeps the needed right origins, may add below a collected parent.
    return this.loading || op.parent.peer === 0 || !up.block.husk;
  }

  /** Is this undeletion matched, unit for unit, by a deletion of the same author? */
  private deletes(op: UndeleteOp): boolean {
    const end = op.undoes + op.len;
    if (op.undoes < 0 || end > op.ctr) return false;
    let need = op.undoes;
    const own = [...this.tentative.filter((d) => d.peer === op.peer), ...this.log.range(op.peer, op.undoes, end)];
    for (const d of own.sort((a, b) => a.ctr - b.ctr)) {
      if (d.ctr + d.len <= need) continue;
      if (d.ctr > need) return false;
      if (d.kind !== 'del' || d.target.peer !== op.target.peer) return false;
      const stop = Math.min(end, d.ctr + d.len);
      const unit = (c: number): boolean => d.target.ctr + d.dir * (c - d.ctr) === op.target.ctr + op.dir * (c - op.undoes);
      if (!unit(need) || !unit(stop - 1)) return false;
      need = stop;
      if (need === end) return true;
    }
    return false;
  }

  private drain(): number {
    let applied = 0;
    for (let moved = true; moved;) {
      moved = false;
      for (const [peer, q] of this.waiting) {
        let i = 0;
        for (; i < q.length; i++) {
          let op = q[i];
          const have = this.vv.get(peer) ?? 0;
          if (op.ctr + op.len <= have) continue;
          if (op.ctr > have) break;
          if (op.ctr < have) op = sliceOp(op, have - op.ctr, op.len);
          if (!op.deps.every((d) => covers(this.vv, d))) break;
          if (!this.valid(op)) {
            // Nothing after a bad op of this peer can be trusted. Other peers are not held up by it.
            this.rejected += q.length - i;
            i = q.length;
            break;
          }
          this.commit(op);
          applied += op.len;
          moved = true;
        }
        if (i === q.length) this.waiting.delete(peer);
        else if (i > 0) q.splice(0, i);
      }
    }
    return applied;
  }

  snapshot(): Uint8Array {
    if (this.floor.size === 0) return encodeSnapshot(null, this.log.missing(new Map()));
    const blocks: Block[] = [];
    for (const b of this.seq.tree.blocks()) {
      const n = Math.min(b.len, (this.floor.get(b.peer) ?? 0) - b.ctr);
      if (b.peer === 0 || n <= 0) continue;
      const c = new Block(b.peer, b.ctr, n, b.text === null || b.husk ? null : b.text.slice(0, n), b.parent, b.side, b.ro);
      c.husk = b.husk;
      blocks.push(c);
    }
    const ops = [...this.marks.ops, ...this.marks.retractions].filter((m) => covers(this.floor, m));
    return encodeSnapshot({ floor: this.floor, blocks, ops: [...ops, ...this.tentative] }, this.log.missing(this.floor));
  }

  /**
   * Start a replica from a snapshot. Counters must never be used twice, so a peer id that already appears in
   * the snapshot is refused unless `resume` promises that this snapshot holds everything that peer ever sent.
   */
  static load(peer: number, bytes: Uint8Array, options: { resume?: boolean } = {}): Doc {
    const { base, groups } = decodeSnapshot(bytes);
    const doc = new Doc(peer);
    doc.loading = true;
    if (base !== null) {
      let prev = doc.seq.root;
      for (const b of base.blocks) {
        const clash = doc.seq.ids.seek(b.peer, b.ctr);
        if (clash !== null && clash.ctr < b.ctr + b.len) throw new Error('duplicate block');
        doc.seq.append(b, prev);
        prev = b;
      }
      doc.seq.link();
      doc.seq.check();
      doc.floor = base.floor;
      doc.vv = new Map(base.floor);
      for (const op of base.ops) {
        if (!doc.valid(op) || !covers(doc.floor, { peer: op.peer, ctr: op.ctr + op.len - 1 })) throw new Error('corrupt base operation');
        if (op.kind === 'del') {
          doc.tentative.push(op);
          doc.seq.adjust(op.target.peer, ...elements(op), 1);
        } else if (op.kind === 'unmark') doc.marks.retract(op);
        else {
          doc.marks.add(op);
          doc.clock = Math.max(doc.clock, op.lamport);
        }
      }
      // The collected frontier is unknown, so depend on the newest op of every peer.
      for (const [p, n] of base.floor) doc.heads.set(p, n - 1);
    }
    const res = doc.applyOps(groups.flat());
    doc.loading = false;
    if (res.pending > 0 || res.rejected > 0) throw new Error('incomplete snapshot');
    if (doc.vv.has(peer) && options.resume !== true) throw new Error('this peer id was already used; load with a fresh id or pass resume');
    return doc;
  }

  // Time travel

  /** Spans at any causally closed version at or above the floor. One pass over the block tree. */
  checkout(at: Version): Span[] {
    if (!dominates(at, this.floor)) throw new Error('that version was collected');
    const edges = new Map<number, [number, number][]>();
    const cover = (op: DeleteOp | UndeleteOp): void => {
      const [from, to] = elements(op);
      const sign = op.kind === 'del' ? 1 : -1;
      const list = edges.get(op.target.peer);
      if (list === undefined) edges.set(op.target.peer, [[from, sign], [to, -sign]]);
      else list.push([from, sign], [to, -sign]);
    };
    for (const op of this.tentative) cover(op);
    for (const op of this.log.within(at)) if (op.kind === 'del' || op.kind === 'undel') cover(op);
    const gone = new Map([...edges].map(([peer, list]) => [peer, positive(list)]));
    const visible = (peer: number, ctr: number): number => {
      const b = this.seq.ids.find(peer, ctr);
      if (b === null) return -1;
      const rest = b.len - (ctr - b.ctr);
      if (b.husk) return -rest;
      const born = (at.get(peer) ?? 0) - ctr;
      if (born <= 0) return -rest;
      let n = Math.min(rest, born);
      const cut = after(gone.get(peer) ?? [], ctr);
      if (cut !== null) {
        if (cut[0] <= ctr) return -Math.min(rest, cut[1] - ctr);
        n = Math.min(n, cut[0] - ctr);
      }
      return n;
    };
    return toSpans(this.marks.sweep(this.seq, visible, (m) => covers(at, m) && this.marks.active(m, (u) => covers(at, u))));
  }

  // Garbage collection

  /** What this peer tells the others so that they can collect. */
  ack(): Ack {
    return { version: this.version(), final: this.retractable?.() ?? this.next() };
  }

  /**
   * Collect tombstones that every peer has acknowledged and whose author gave up the right to retract. `acks`
   * must hold the latest known ack of every other peer that can still write. Returns null when some peer is
   * ahead of this replica, since an op that still refers to a tombstone could be in flight.
   */
  gc(acks: ReadonlyMap<number, Ack>): { removed: number; husks: number } | null {
    for (const [peer, a] of acks) if ((this.vv.get(peer) ?? 0) < (a.version.get(peer) ?? 0)) return null;
    const floor = meet([this.vv, ...[...acks.values()].map((a) => a.version)]);
    if (!dominates(floor, this.floor)) return { removed: 0, husks: this.husks() };
    const retracted = this.retractions(this.vv);
    const settled = this.retractions(floor);
    const deletions = [...this.tentative];
    for (const op of this.log.within(floor)) if (op.kind === 'del') deletions.push(op);
    this.tentative = [];
    for (const op of deletions) {
      const final = op.peer === this.peer ? this.ack().final : acks.get(op.peer)?.final ?? 0;
      for (const d of minus(op, settled.get(op.peer) ?? [])) {
        const solid = minus(d, retracted.get(op.peer) ?? []);
        for (const part of solid) {
          const n = Math.min(part.len, Math.max(0, final - part.ctr));
          if (n > 0) this.seq.husk(part.target.peer, ...elements(sliceDelete(part, 0, n)));
          if (n < part.len) this.tentative.push(sliceDelete(part, n, part.len));
        }
        // Retracted, but not for everyone yet: the retraction above the floor still needs its counterpart.
        const standing = solid.map((x): [number, number] => [x.ctr, x.ctr + x.len]);
        this.tentative.push(...minus(d, standing));
      }
    }
    this.log.trim(floor);
    this.floor = floor;
    const removed = this.seq.prune(this.marks.anchors(), floor);
    this.notify();
    return { removed, husks: this.husks() };
  }

  /** Counter intervals of deletions that undeletions inside `upTo` took back, per peer. */
  private retractions(upTo: Version): Map<number, [number, number][]> {
    const edges = new Map<number, [number, number][]>();
    for (const op of this.log.within(upTo)) {
      if (op.kind !== 'undel') continue;
      const list = edges.get(op.peer);
      if (list === undefined) edges.set(op.peer, [[op.undoes, 1], [op.undoes + op.len, -1]]);
      else list.push([op.undoes, 1], [op.undoes + op.len, -1]);
    }
    return new Map([...edges].map(([peer, list]) => [peer, positive(list)]));
  }

  private husks(): number {
    let n = 0;
    for (const b of this.seq.tree.blocks()) if (b.husk && b.peer !== 0) n += b.len;
    return n;
  }

  // Cursors

  relative(index: number, stick: 'left' | 'right' = 'left'): RelativePosition {
    const id = stick === 'left' ? this.seq.idAtIndex(index - 1) : this.seq.idAtIndex(index);
    return { id: id ?? NIL, stick };
  }

  /** The current index of a relative position. A collected anchor resolves to null. */
  resolve(p: RelativePosition): number | null {
    if (p.id.peer === 0) return p.stick === 'left' ? 0 : this.length;
    const hit = this.seq.locate(p.id);
    const at = this.seq.indexOf(p.id);
    if (hit === null || at === null) return null;
    return p.stick === 'left' && !hit.block.deleted ? at + 1 : at;
  }

  // Events

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private notify(): void { for (const fn of this.listeners) fn(); }
}

/** Intervals where the running sum of signed edges is above zero. */
function positive(edges: [number, number][]): [number, number][] {
  edges.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  let depth = 0;
  for (let i = 0; i < edges.length;) {
    const at = edges[i][0];
    const was = depth;
    for (; i < edges.length && edges[i][0] === at; i++) depth += edges[i][1];
    if (was <= 0 && depth > 0) out.push([at, at]);
    else if (was > 0 && depth <= 0) out[out.length - 1][1] = at;
  }
  return out;
}

function sliceDelete(d: DeleteOp, from: number, to: number): DeleteOp {
  const ctr = d.target.ctr + d.dir * from;
  return { ...d, ctr: d.ctr + from, len: to - from, deps: [], target: { peer: d.target.peer, ctr } };
}

/** A deletion without the units whose counters fall into the given intervals. */
function minus(d: DeleteOp, cuts: readonly [number, number][]): DeleteOp[] {
  const out: DeleteOp[] = [];
  let at = d.ctr;
  const end = d.ctr + d.len;
  for (let cut = after(cuts, at); cut !== null && cut[0] < end; cut = after(cuts, at)) {
    if (cut[0] > at) out.push(sliceDelete(d, at - d.ctr, cut[0] - d.ctr));
    at = cut[1];
  }
  if (at < end) out.push(sliceDelete(d, at - d.ctr, d.len));
  return out;
}

/** First interval that ends after ctr. */
function after(list: readonly [number, number][], ctr: number): [number, number] | null {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid][1] <= ctr) lo = mid + 1;
    else hi = mid;
  }
  return list[lo] ?? null;
}
