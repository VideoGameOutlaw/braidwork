import { decodeAck, Doc, dominates, encodeAck, UndoManager } from '../engine/index.ts';
import type { Ack, Id, Op, RelativePosition, Version } from '../engine/index.ts';

export interface Cursor { anchor: RelativePosition; head: RelativePosition }

type Payload =
  | { t: 'ops'; bytes: Uint8Array }
  | { t: 'ack'; bytes: Uint8Array }
  | { t: 'cursor'; cursor: Cursor | null; n: number };

export interface Packet { from: number; to: number; sent: number; due: number; payload: Payload }

/** One column of the braid: a run of ops by one peer with nothing merged in between. */
export interface Weft { peer: number; kind: Op['kind']; ctr: number; end: number; deps: Id[]; units: number }

export interface Station {
  doc: Doc;
  undo: UndoManager;
  cursors: Map<number, Cursor>;
  /** Newest cursor message per peer. Late and reordered ones are dropped. */
  heard: Map<number, number>;
  cursor: Cursor | null;
  acks: Map<number, Ack>;
  sent: Map<number, Version>;
}

const GOSSIP = 700;

/** Four replicas on simulated links, driven by a virtual clock and a seeded random source. */
export class Net {
  readonly stations: Station[] = [];
  readonly cuts = new Set<string>();
  packets: Packet[] = [];
  wefts: Weft[] = [];
  /** A replica that sees every op the moment it is made. Only the history view uses it. */
  loom = new Doc(1_000_000);
  latency = 250;
  loss = 0;
  now = 0;
  stats = { sent: 0, lost: 0, bytes: 0 };
  private seed: number;
  private lastGossip = 0;
  private cursorClock = 0;
  private readonly peers: number;

  constructor(peers: number, seed = 1) {
    this.peers = peers;
    this.seed = seed;
    for (let i = 0; i < peers; i++) this.stations.push(this.station(i + 1));
  }

  private station(peer: number): Station {
    const doc = new Doc(peer);
    const undo = new UndoManager(doc);
    const record = doc.onLocal;
    doc.onLocal = (change, ops) => {
      record?.(change, ops);
      this.weave(ops);
    };
    return { doc, undo, cursors: new Map(), heard: new Map(), cursor: null, acks: new Map(), sent: new Map() };
  }

  private weave(ops: readonly Op[]): void {
    this.loom.applyOps(ops);
    for (const op of ops) {
      const last = this.wefts[this.wefts.length - 1];
      if (last !== undefined && last.peer === op.peer && last.kind === op.kind && last.end === op.ctr && op.deps.length === 0 && last.units < 24) {
        last.end = op.ctr + op.len;
        last.units += op.len;
      } else {
        this.wefts.push({ peer: op.peer, kind: op.kind, ctr: op.ctr, end: op.ctr + op.len, deps: [...op.deps], units: op.len });
      }
    }
  }

  reset(): void {
    this.stations.length = 0;
    for (let i = 0; i < this.peers; i++) this.stations.push(this.station(i + 1));
    this.loom = new Doc(1_000_000);
    this.wefts = [];
    this.packets = [];
    this.cuts.clear();
    this.stats = { sent: 0, lost: 0, bytes: 0 };
  }

  private random(): number {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  static link(a: number, b: number): string { return a < b ? `${a}-${b}` : `${b}-${a}`; }

  connected(a: number, b: number): boolean { return !this.cuts.has(Net.link(a, b)); }

  toggle(a: number, b: number): void {
    const k = Net.link(a, b);
    if (!this.cuts.delete(k)) this.cuts.add(k);
  }

  isolate(groups: readonly (readonly number[])[]): void {
    this.cuts.clear();
    for (let a = 0; a < this.peers; a++) {
      for (let b = a + 1; b < this.peers; b++) {
        if (!groups.some((g) => g.includes(a) && g.includes(b))) this.cuts.add(Net.link(a, b));
      }
    }
  }

  private send(from: number, to: number, payload: Payload): void {
    this.stats.sent++;
    if (payload.t !== 'cursor') this.stats.bytes += payload.bytes.length;
    if (!this.connected(from, to) || this.random() < this.loss) {
      this.stats.lost++;
      return;
    }
    const due = this.now + this.latency * (0.75 + this.random() * 0.5);
    this.packets.push({ from, to, sent: this.now, due, payload });
  }

  /** Push fresh ops, gossip state vectors now and then, and deliver what is due. */
  tick(ms: number): void {
    this.now += ms;
    this.stations.forEach((s, i) => {
      const v = s.doc.version();
      for (let j = 0; j < this.peers; j++) {
        if (j === i) continue;
        const since = new Map(s.sent.get(j) ?? []);
        for (const [p, n] of s.doc.floor) since.set(p, Math.max(n, since.get(p) ?? 0));
        // Only this peer's own ops are pushed. Everything else travels by state vector sync.
        for (const [p, n] of v) if (p !== s.doc.peer) since.set(p, n);
        if ((since.get(s.doc.peer) ?? 0) >= (v.get(s.doc.peer) ?? 0)) continue;
        this.send(i, j, { t: 'ops', bytes: s.doc.encodeUpdate(since) });
        s.sent.set(j, v);
      }
    });
    if (this.now - this.lastGossip >= GOSSIP) {
      this.lastGossip = this.now;
      this.gossip();
    }
    const due = this.packets.filter((p) => p.due <= this.now).sort((a, b) => a.due - b.due);
    if (due.length === 0) return;
    this.packets = this.packets.filter((p) => p.due > this.now);
    for (const p of due) this.deliver(p);
  }

  private gossip(): void {
    for (let i = 0; i < this.peers; i++) {
      this.tellCursor(i);
      for (let j = 0; j < this.peers; j++) {
        if (i !== j) this.send(i, j, { t: 'ack', bytes: encodeAck(this.stations[i].doc.ack()) });
      }
    }
  }

  private deliver(p: Packet): void {
    if (!this.connected(p.from, p.to)) {
      this.stats.lost++;
      return;
    }
    const me = this.stations[p.to];
    if (p.payload.t === 'ops') me.doc.applyUpdate(p.payload.bytes);
    else if (p.payload.t === 'cursor') {
      if (p.payload.n < (me.heard.get(p.from) ?? 0)) return;
      me.heard.set(p.from, p.payload.n);
      if (p.payload.cursor === null) me.cursors.delete(p.from);
      else me.cursors.set(p.from, p.payload.cursor);
    } else {
      const ack = decodeAck(p.payload.bytes);
      const v = ack.version;
      const old = me.acks.get(p.from + 1);
      if (old === undefined || (dominates(v, old.version) && ack.final >= old.final)) me.acks.set(p.from + 1, ack);
      if (!dominates(v, me.doc.version()) && dominates(v, me.doc.floor)) {
        this.send(p.to, p.from, { t: 'ops', bytes: me.doc.encodeUpdate(v) });
      }
    }
  }

  moveCursor(peer: number, cursor: Cursor | null): void {
    this.stations[peer].cursor = cursor;
    this.tellCursor(peer);
  }

  private tellCursor(peer: number): void {
    const { cursor } = this.stations[peer];
    const n = ++this.cursorClock;
    for (let j = 0; j < this.peers; j++) if (j !== peer) this.send(peer, j, { t: 'cursor', cursor, n });
  }

  /** Collect on every station that knows enough. Returns removed counts; null means it had to refuse. */
  collect(): (number | null)[] {
    return this.stations.map((s) => {
      if (s.acks.size < this.peers - 1) return null;
      return s.doc.gc(s.acks)?.removed ?? null;
    });
  }

  get converged(): boolean {
    const first = JSON.stringify(this.stations[0].doc.spans());
    const v = this.stations[0].doc.version();
    return this.stations.every((s) => {
      const w = s.doc.version();
      return dominates(v, w) && dominates(w, v) && JSON.stringify(s.doc.spans()) === first;
    });
  }

  /** Run the clock until every replica agrees. False when it does not happen in time. */
  settle(limit = 60_000): boolean {
    for (let t = 0; t < limit; t += 50) {
      if (this.converged) return true;
      this.tick(50);
    }
    return this.converged;
  }

  versionAt(count: number): Version {
    const v: Version = new Map();
    for (const w of this.wefts.slice(0, count)) v.set(w.peer, w.end);
    return v;
  }

}
