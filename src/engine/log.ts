import { RIGHT, sameId, sliceOp } from './types.ts';
import type { Op, Version } from './types.ts';

/** Append-only history, one run-length merged list per peer. */
export class OpLog {
  readonly peers = new Map<number, Op[]>();

  /** Append an op, extending the peer's last run when the two are one continuous edit. */
  push(op: Op): void {
    let list = this.peers.get(op.peer);
    if (list === undefined) {
      list = [];
      this.peers.set(op.peer, list);
    }
    const last = list[list.length - 1];
    if (last !== undefined && last.ctr + last.len === op.ctr && op.deps.length === 0) {
      const fused = fuse(last, op);
      if (fused !== null) {
        list[list.length - 1] = fused;
        return;
      }
    }
    list.push(op);
  }

  /** Every op not covered by `since`, per peer, trimmed to the exact counter. */
  missing(since: Version): Op[][] {
    const out: Op[][] = [];
    for (const peer of [...this.peers.keys()].sort((a, b) => a - b)) {
      const list = this.peers.get(peer) ?? [];
      const from = since.get(peer) ?? 0;
      const ops: Op[] = [];
      for (let i = lowerBound(list, from); i < list.length; i++) {
        const op = list[i];
        ops.push(op.ctr < from ? sliceOp(op, from - op.ctr, op.len) : op);
      }
      if (ops.length > 0) out.push(ops);
    }
    return out;
  }

  /** Every op inside `upTo`. */
  *within(upTo: Version): Generator<Op> {
    for (const [peer, list] of this.peers) {
      const end = upTo.get(peer) ?? 0;
      for (const op of list) {
        if (op.ctr >= end) break;
        yield op.ctr + op.len > end ? sliceOp(op, 0, end - op.ctr) : op;
      }
    }
  }

  /** The runs of one peer that overlap [from, to). */
  range(peer: number, from: number, to: number): Op[] {
    const list = this.peers.get(peer) ?? [];
    const out: Op[] = [];
    for (let i = lowerBound(list, from); i < list.length && list[i].ctr < to; i++) out.push(list[i]);
    return out;
  }

  /** Forget everything inside `floor`. */
  trim(floor: Version): void {
    for (const ops of this.peers.values()) {
      const end = floor.get(ops[0]?.peer ?? 0) ?? 0;
      const drop = lowerBound(ops, end);
      if (drop < ops.length && ops[drop].ctr < end) ops[drop] = sliceOp(ops[drop], end - ops[drop].ctr, ops[drop].len);
      ops.splice(0, drop);
    }
  }

  get runs(): number {
    let n = 0;
    for (const l of this.peers.values()) n += l.length;
    return n;
  }
}

/** First op that ends after `ctr`. */
function lowerBound(list: readonly Op[], ctr: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].ctr + list[mid].len <= ctr) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function fuse(a: Op, b: Op): Op | null {
  if (a.kind === 'ins' && b.kind === 'ins') {
    if (b.side !== RIGHT || b.parent.peer !== a.peer || b.parent.ctr !== a.ctr + a.len - 1 || !sameId(a.ro, b.ro)) return null;
    return { ...a, len: a.len + b.len, text: a.text + b.text };
  }
  if (a.kind === 'undel' && b.kind === 'undel') {
    const end = a.target.ctr + a.dir * a.len;
    if (a.dir !== b.dir || a.undoes + a.len !== b.undoes || a.target.peer !== b.target.peer || b.target.ctr !== end) return null;
    return { ...a, len: a.len + b.len };
  }
  if (a.kind === 'del' && b.kind === 'del' && a.target.peer === b.target.peer) {
    for (const dir of [1, -1] as const) {
      if ((a.len === 1 || a.dir === dir) && (b.len === 1 || b.dir === dir) && b.target.ctr === a.target.ctr + dir * a.len) {
        return { ...a, len: a.len + b.len, dir };
      }
    }
  }
  return null;
}
