import { Block } from './block.ts';
import { ByteReader, ByteWriter, checksum, Column, ColumnReader } from './bytes.ts';
import { LEFT, NIL, RIGHT } from './types.ts';
import type { Ack, DeleteOp, Id, MarkOp, Op, UnmarkOp, Version } from './types.ts';

const UPDATE = 0xb1;
const SNAPSHOT = 0xb2;
const ACK = 0xb3;
const KINDS = ['ins', 'del', 'mark', 'undel', 'unmark'] as const;
/** Run-length columns can claim any count in a few bytes, so counts are capped before anything is allocated. */
const MAX_ITEMS = 1_000_000;

/** The state a snapshot starts from when older history has been collected. */
export interface Base { floor: Version; blocks: Block[]; ops: (MarkOp | UnmarkOp | DeleteOp)[] }

/** Interns peers and strings so columns can hold small integers. Slot 0 is NIL / null. */
class Tables {
  readonly peers: number[] = [0];
  readonly strings: string[] = [];
  private peerIdx = new Map<number, number>([[0, 0]]);
  private stringIdx = new Map<string, number>();

  peer(p: number): number {
    let i = this.peerIdx.get(p);
    if (i === undefined) {
      i = this.peers.length;
      this.peers.push(p);
      this.peerIdx.set(p, i);
    }
    return i;
  }

  string(s: string | null): number {
    if (s === null) return 0;
    let i = this.stringIdx.get(s);
    if (i === undefined) {
      this.strings.push(s);
      i = this.strings.length;
      this.stringIdx.set(s, i);
    }
    return i;
  }

  write(out: ByteWriter): void {
    out.uint(this.peers.length - 1);
    for (const p of this.peers.slice(1)) out.uint(p);
    out.uint(this.strings.length);
    for (const s of this.strings) out.text(s);
  }

  static read(src: ByteReader): Tables {
    const t = new Tables();
    for (let n = src.uint(); n > 0; n--) {
      const p = src.uint();
      if (t.peer(p) !== t.peers.length - 1 || p === 0) throw new Error('corrupt peer table');
    }
    for (let n = src.uint(); n > 0; n--) t.string(src.text());
    return t;
  }
}

/** Two columns holding ids: a peer slot and a counter delta against the last id of the same peer. */
class IdColumn {
  private p = new Column();
  private c = new Column();
  private last: number[] = [];
  private readonly t: Tables;
  constructor(t: Tables) { this.t = t; }

  push(id: Id): void {
    const i = this.t.peer(id.peer);
    this.p.push(i);
    if (i === 0) return;
    this.c.push(id.ctr - (this.last[i] ?? 0));
    this.last[i] = id.ctr;
  }

  write(out: ByteWriter): void { this.p.write(out); this.c.write(out); }
}

class IdColumnReader {
  private readonly p: ColumnReader;
  private readonly c: ColumnReader;
  private last: number[] = [];
  private readonly t: Tables;
  constructor(src: ByteReader, t: Tables) {
    this.p = new ColumnReader(src);
    this.c = new ColumnReader(src);
    this.t = t;
  }

  next(): Id {
    const i = this.p.next();
    if (i === 0) return NIL;
    const peer = this.t.peers[i];
    if (peer === undefined) throw new Error('corrupt peer slot');
    const ctr = (this.last[i] ?? 0) + this.c.next();
    if (!Number.isSafeInteger(ctr) || ctr < 0) throw new Error('corrupt counter');
    this.last[i] = ctr;
    return { peer, ctr };
  }

  end(): void { this.p.end(); this.c.end(); }
}

export function encodeUpdate(groups: readonly (readonly Op[])[]): Uint8Array {
  const out = new ByteWriter();
  writeOps(out, groups);
  return seal(UPDATE, out.done());
}

function writeOps(out: ByteWriter, groups: readonly (readonly Op[])[]): void {
  const t = new Tables();
  const kind = new Column(), len = new Column(), nDeps = new Column(), dir = new Column();
  const deps = new IdColumn(t), parent = new IdColumn(t), ro = new IdColumn(t), target = new IdColumn(t);
  const side = new Column(), lamport = new Column(), name = new Column(), after = new Column();
  const start = new IdColumn(t), end = new IdColumn(t), undoes = new Column();
  const text: string[] = [];
  const head = new ByteWriter();
  head.uint(groups.length);
  for (const ops of groups) {
    head.uint(t.peer(ops[0].peer));
    head.uint(ops[0].ctr);
    head.uint(ops.length);
    for (const op of ops) {
      kind.push(KINDS.indexOf(op.kind));
      len.push(op.len);
      nDeps.push(op.deps.length);
      for (const d of op.deps) deps.push(d);
      if (op.kind === 'ins') {
        parent.push(op.parent);
        side.push(op.side);
        ro.push(op.ro);
        text.push(op.text);
      } else if (op.kind === 'del' || op.kind === 'undel') {
        target.push(op.target);
        dir.push(op.dir);
        if (op.kind === 'undel') undoes.push(op.ctr - op.undoes);
      } else if (op.kind === 'unmark') {
        target.push(op.target);
      } else {
        lamport.push(op.lamport);
        name.push(t.string(op.type));
        name.push(t.string(op.value));
        start.push(op.start);
        end.push(op.end);
        after.push(op.endAfter ? 1 : 0);
      }
    }
  }
  t.write(out);
  out.bytes(head.done());
  for (const c of [kind, len, nDeps, deps, parent, side, ro, target, dir, lamport, name, start, end, after, undoes]) c.write(out);
  out.text(text.join(''));
}

export function decodeUpdate(bytes: Uint8Array): Op[][] {
  const src = open(UPDATE, bytes);
  const groups = readOps(src);
  if (src.remaining !== 0) throw new Error('trailing data');
  return groups;
}

function readOps(src: ByteReader): Op[][] {
  const t = Tables.read(src);
  const heads: { peer: number; ctr: number; n: number }[] = [];
  let total = 0;
  for (let n = src.uint(); n > 0; n--) {
    const peer = t.peers[src.uint()];
    if (peer === undefined || peer === 0) throw new Error('corrupt peer slot');
    const head = { peer, ctr: src.uint(), n: src.uint() };
    total += head.n;
    if (total > MAX_ITEMS) throw new Error('too many operations');
    heads.push(head);
  }
  const kind = new ColumnReader(src), len = new ColumnReader(src), nDeps = new ColumnReader(src);
  const deps = new IdColumnReader(src, t), parent = new IdColumnReader(src, t), side = new ColumnReader(src);
  const ro = new IdColumnReader(src, t), target = new IdColumnReader(src, t), dir = new ColumnReader(src);
  const lamport = new ColumnReader(src), name = new ColumnReader(src), start = new IdColumnReader(src, t);
  const end = new IdColumnReader(src, t), after = new ColumnReader(src), undoes = new ColumnReader(src);
  const text = src.text();
  let at = 0;
  let depTotal = 0;
  const str = (slot: number): string => {
    const s = t.strings[slot - 1];
    if (s === undefined) throw new Error('corrupt string slot');
    return s;
  };
  const out = heads.map(({ peer, ctr: first, n }) => {
    const ops: Op[] = [];
    let ctr = first;
    for (let i = 0; i < n; i++) {
      const k = KINDS[kind.next()];
      const l = len.next();
      if (l <= 0 || !Number.isSafeInteger(ctr + l)) throw new Error('corrupt run length');
      const d: Id[] = [];
      const nd = nDeps.next();
      depTotal += nd;
      if (nd < 0 || depTotal > MAX_ITEMS) throw new Error('too many dependencies');
      for (let m = nd; m > 0; m--) d.push(deps.next());
      const base = { peer, ctr, len: l, deps: d };
      if (k === 'ins') {
        if (at + l > text.length) throw new Error('corrupt text column');
        ops.push({
          kind: k, ...base, parent: parent.next(), side: side.next() === RIGHT ? RIGHT : LEFT, ro: ro.next(),
          text: text.slice(at, at + l),
        });
        at += l;
      } else if (k === 'del') {
        ops.push({ kind: k, ...base, target: target.next(), dir: dir.next() === 1 ? 1 : -1 });
      } else if (k === 'undel') {
        ops.push({ kind: k, ...base, target: target.next(), dir: dir.next() === 1 ? 1 : -1, undoes: ctr - undoes.next() });
      } else if (k === 'unmark') {
        ops.push({ kind: k, ...base, target: target.next() });
      } else if (k === 'mark') {
        const lam = lamport.next();
        const type = str(name.next());
        const v = name.next();
        ops.push({
          kind: k, ...base, lamport: lam, type, value: v === 0 ? null : str(v),
          start: start.next(), end: end.next(), endAfter: after.next() === 1,
        });
      } else {
        throw new Error('corrupt op kind');
      }
      ctr += l;
    }
    return ops;
  });
  if (at !== text.length) throw new Error('corrupt text column');
  for (const c of [kind, len, nDeps, deps, parent, side, ro, target, dir, lamport, name, start, end, after, undoes]) c.end();
  return out;
}

export function encodeSnapshot(base: Base | null, groups: readonly (readonly Op[])[]): Uint8Array {
  const out = new ByteWriter();
  out.byte(base === null ? 0 : 1);
  if (base !== null) {
    writeVersion(out, base.floor);
    const t = new Tables();
    const ids = new IdColumn(t), len = new Column(), state = new Column();
    const parent = new IdColumn(t), ro = new IdColumn(t);
    const text: string[] = [];
    for (const b of base.blocks) {
      ids.push(b);
      len.push(b.len);
      state.push((b.side === RIGHT ? 1 : 0) + (b.husk ? 2 : 0) + (b.text !== null ? 4 : 0));
      parent.push(b.parent);
      ro.push(b.ro);
      if (b.text !== null) text.push(b.text);
    }
    t.write(out);
    out.uint(base.blocks.length);
    for (const c of [ids, len, state, parent, ro]) c.write(out);
    out.text(text.join(''));
    // These ops are sparse in the counter space, so each is written as its own group.
    writeOps(out, base.ops.map((m) => [m]));
  }
  writeOps(out, groups);
  return seal(SNAPSHOT, out.done());
}

export function decodeSnapshot(bytes: Uint8Array): { base: Base | null; groups: Op[][] } {
  const src = open(SNAPSHOT, bytes);
  let base: Base | null = null;
  if (src.byte() === 1) {
    const floor = readVersion(src);
    const t = Tables.read(src);
    const n = src.uint();
    if (n > MAX_ITEMS) throw new Error('too many blocks');
    const ids = new IdColumnReader(src, t), len = new ColumnReader(src), state = new ColumnReader(src);
    const parent = new IdColumnReader(src, t), ro = new IdColumnReader(src, t);
    const text = src.text();
    let at = 0;
    const blocks: Block[] = [];
    for (let i = 0; i < n; i++) {
      const id = ids.next();
      const l = len.next();
      const s = state.next();
      if (l <= 0 || id.peer === 0 || id.ctr + l > (floor.get(id.peer) ?? 0) || s < 0 || s > 7) throw new Error('corrupt block');
      if (((s & 2) === 0) !== ((s & 4) !== 0)) throw new Error('corrupt block state');
      const own = (s & 4) !== 0 ? text.slice(at, at + l) : null;
      if (own !== null) at += l;
      if (at > text.length) throw new Error('corrupt text column');
      const b = new Block(id.peer, id.ctr, l, own, parent.next(), (s & 1) !== 0 ? RIGHT : LEFT, ro.next());
      b.husk = (s & 2) !== 0;
      b.dead = b.husk ? 1 : 0;
      blocks.push(b);
    }
    if (at !== text.length) throw new Error('corrupt text column');
    for (const c of [ids, len, state, parent, ro]) c.end();
    const ops = readOps(src).flat().map((m) => {
      if (m.kind === 'ins' || m.kind === 'undel') throw new Error('corrupt base operation');
      return m;
    });
    base = { floor, blocks, ops };
  }
  const groups = readOps(src);
  if (src.remaining !== 0) throw new Error('trailing data');
  return { base, groups };
}

function writeVersion(out: ByteWriter, v: Version): void {
  out.uint(v.size);
  for (const [peer, n] of v) { out.uint(peer); out.uint(n); }
}

function readVersion(src: ByteReader): Version {
  const v: Version = new Map();
  for (let n = src.uint(); n > 0; n--) v.set(src.uint(), src.uint());
  return v;
}

export function encodeAck(ack: Ack): Uint8Array {
  const out = new ByteWriter();
  writeVersion(out, ack.version);
  out.uint(ack.final);
  return seal(ACK, out.done());
}

export function decodeAck(bytes: Uint8Array): Ack {
  const src = open(ACK, bytes);
  const version = readVersion(src);
  const final = src.uint();
  if (src.remaining !== 0) throw new Error('trailing data');
  return { version, final };
}

function seal(tag: number, body: Uint8Array): Uint8Array {
  const out = new ByteWriter();
  out.byte(tag);
  const sum = checksum(body);
  for (let i = 0; i < 4; i++) out.byte((sum >>> (8 * i)) & 255);
  out.bytes(body);
  return out.done();
}

function open(tag: number, bytes: Uint8Array): ByteReader {
  if (bytes.length < 5 || bytes[0] !== tag) throw new Error('not a Braidwork payload');
  const body = bytes.subarray(5);
  const sum = (bytes[1] | (bytes[2] << 8) | (bytes[3] << 16) | (bytes[4] << 24)) >>> 0;
  if (checksum(body) !== sum) throw new Error('checksum mismatch');
  return new ByteReader(body);
}
