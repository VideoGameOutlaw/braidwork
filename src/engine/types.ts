/** An element id. Every inserted code unit, deletion and mark consumes one counter value of its author. */
export interface Id { readonly peer: number; readonly ctr: number }

/** Peer 0 is reserved. As a parent it is the document start; as a right origin it is the document end. */
export const NIL: Id = { peer: 0, ctr: 0 };

export const LEFT = 0;
export const RIGHT = 1;
export type Side = typeof LEFT | typeof RIGHT;

interface OpBase {
  readonly peer: number;
  /** First counter. The op owns [ctr, ctr + len). */
  readonly ctr: number;
  readonly len: number;
  /** Causal dependencies on other peers. The dependency on the author's previous op is implicit. */
  readonly deps: readonly Id[];
}

/** A run of text. Unit 0 hangs off `parent` on `side`; unit i > 0 is the right child of unit i - 1. */
export interface InsertOp extends OpBase {
  readonly kind: 'ins';
  readonly parent: Id;
  readonly side: Side;
  readonly ro: Id;
  readonly text: string;
}

/** A run of deletions. Unit i removes target.ctr + dir * i. */
export interface DeleteOp extends OpBase {
  readonly kind: 'del';
  readonly target: Id;
  readonly dir: 1 | -1;
}

/** A rich text mark. It starts before `start`; it ends before or after `end` (NIL means document end). */
export interface MarkOp extends OpBase {
  readonly kind: 'mark';
  readonly lamport: number;
  readonly type: string;
  readonly value: string | null;
  readonly start: Id;
  readonly end: Id;
  readonly endAfter: boolean;
}

/**
 * Takes back the author's own deletions. Unit i retracts the deletion unit `undoes` + i, which removed
 * target.ctr + dir * i. An element is visible while no unretracted deletion covers it.
 */
export interface UndeleteOp extends OpBase {
  readonly kind: 'undel';
  readonly target: Id;
  readonly dir: 1 | -1;
  readonly undoes: number;
}

/** Takes back one of the author's own marks. */
export interface UnmarkOp extends OpBase {
  readonly kind: 'unmark';
  readonly target: Id;
}

export type Op = InsertOp | DeleteOp | MarkOp | UndeleteOp | UnmarkOp;

/** What a peer promises about itself: it has `version`, and will never retract its deletions below `final`. */
export interface Ack { readonly version: Version; readonly final: number }

/** Version vector: the number of counters known for each peer. */
export type Version = Map<number, number>;

export type Attrs = Record<string, string>;

export interface Span { text: string; attrs: Attrs }

export interface IdRun { peer: number; ctr: number; len: number }

export function sameId(a: Id, b: Id): boolean {
  return a.peer === b.peer && a.ctr === b.ctr;
}

export function idKey(id: Id): string {
  return `${id.peer}:${id.ctr}`;
}

export function covers(version: Version, id: Id): boolean {
  return id.ctr < (version.get(id.peer) ?? 0);
}

/** True when a contains everything in b. */
export function dominates(a: Version, b: Version): boolean {
  for (const [peer, n] of b) if ((a.get(peer) ?? 0) < n) return false;
  return true;
}

export function meet(versions: readonly Version[]): Version {
  const out: Version = new Map();
  if (versions.length === 0) return out;
  for (const [peer, n] of versions[0]) {
    let min = n;
    for (const v of versions) min = Math.min(min, v.get(peer) ?? 0);
    if (min > 0) out.set(peer, min);
  }
  return out;
}

/** Cut the half-open unit range [from, to) out of an op. */
export function sliceOp(op: Op, from: number, to: number): Op {
  if (from === 0 && to === op.len) return op;
  const ctr = op.ctr + from;
  const len = to - from;
  const deps = from === 0 ? op.deps : [];
  if (op.kind === 'ins') {
    const text = op.text.slice(from, to);
    if (from === 0) return { ...op, len, text };
    return { ...op, ctr, len, deps, text, parent: { peer: op.peer, ctr: ctr - 1 }, side: RIGHT };
  }
  if (op.kind === 'del') {
    return { ...op, ctr, len, deps, target: { peer: op.target.peer, ctr: op.target.ctr + op.dir * from } };
  }
  if (op.kind === 'undel') {
    return {
      ...op, ctr, len, deps, undoes: op.undoes + from, target: { peer: op.target.peer, ctr: op.target.ctr + op.dir * from },
    };
  }
  return op;
}

/** The element counters [from, to) a deletion or undeletion run covers. */
export function elements(op: DeleteOp | UndeleteOp): [number, number] {
  const from = op.dir === 1 ? op.target.ctr : op.target.ctr - op.len + 1;
  return [from, from + op.len];
}
