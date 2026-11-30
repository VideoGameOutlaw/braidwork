/**
 * A deliberately simple reference, written against the algorithm descriptions and sharing no logic with the
 * engine. One object per character, plain arrays, full traversals, quadratic everywhere. Tests use it as the
 * judge of what the fast engine should have produced.
 */
import type { Attrs, Op, Span } from '../engine/types.ts';

interface Node {
  key: string;
  peer: number;
  ctr: number;
  ch: string;
  deaths: number;
  up: Node | null;
  lefts: Node[];
  rights: Node[];
  rightOrigin: Node | null;
}

type MarkRecord = Extract<Op, { kind: 'mark' }>;

export class NaiveDoc {
  private top: Node = { key: '0:0', peer: 0, ctr: 0, ch: '', deaths: 1, up: null, lefts: [], rights: [], rightOrigin: null };
  private nodes = new Map<string, Node>([['0:0', this.top]]);
  private marks: MarkRecord[] = [];
  private clock = new Map<number, number>();
  private queue: Op[] = [];

  /** Feed ops in any order. Anything that is not ready stays queued. */
  feed(ops: readonly Op[]): void {
    this.queue.push(...ops);
    for (let progress = true; progress;) {
      progress = false;
      const rest: Op[] = [];
      for (const op of this.queue) {
        const have = this.clock.get(op.peer) ?? 0;
        if (op.ctr + op.len <= have) continue;
        const ready = op.ctr <= have && op.deps.every((d) => d.ctr < (this.clock.get(d.peer) ?? 0));
        if (!ready) { rest.push(op); continue; }
        for (let i = have - op.ctr; i < op.len; i++) this.one(op, i);
        this.clock.set(op.peer, op.ctr + op.len);
        progress = true;
      }
      this.queue = rest;
    }
  }

  get stuck(): number { return this.queue.length; }

  private get(peer: number, ctr: number): Node {
    const n = this.nodes.get(`${peer}:${ctr}`);
    if (n === undefined) throw new Error(`reference: unknown element ${peer}:${ctr}`);
    return n;
  }

  private one(op: Op, i: number): void {
    if (op.kind === 'del' || op.kind === 'undel') {
      this.get(op.target.peer, op.target.ctr + op.dir * i).deaths += op.kind === 'del' ? 1 : -1;
      return;
    }
    if (op.kind === 'unmark') {
      this.marks = this.marks.filter((m) => m.peer !== op.target.peer || m.ctr !== op.target.ctr);
      return;
    }
    if (op.kind === 'mark') {
      this.marks.push(op);
      return;
    }
    const up = i === 0 ? this.get(op.parent.peer, op.parent.ctr) : this.get(op.peer, op.ctr + i - 1);
    const node: Node = {
      key: `${op.peer}:${op.ctr + i}`, peer: op.peer, ctr: op.ctr + i, ch: op.text[i], deaths: 0, up,
      lefts: [], rights: [], rightOrigin: op.ro.peer === 0 ? null : this.get(op.ro.peer, op.ro.ctr),
    };
    const onLeft = i === 0 && op.side === 0;
    const kids = onLeft ? up.lefts : up.rights;
    const order = this.everything();
    kids.push(node);
    kids.sort((x, y) => {
      if (!onLeft && x.rightOrigin !== y.rightOrigin) {
        const px = x.rightOrigin === null ? order.length : order.indexOf(x.rightOrigin);
        const py = y.rightOrigin === null ? order.length : order.indexOf(y.rightOrigin);
        if (px !== py) return py - px;
      }
      return x.peer - y.peer || x.ctr - y.ctr;
    });
    this.nodes.set(node.key, node);
  }

  /** In-order traversal of the whole tree, tombstones and the root included. */
  private everything(): Node[] {
    const out: Node[] = [];
    const stack: (Node | { emit: Node })[] = [this.top];
    for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
      if ('emit' in n) { out.push(n.emit); continue; }
      for (let i = n.rights.length - 1; i >= 0; i--) stack.push(n.rights[i]);
      stack.push({ emit: n });
      for (let i = n.lefts.length - 1; i >= 0; i--) stack.push(n.lefts[i]);
    }
    return out;
  }

  ids(): string[] { return this.everything().slice(1).map((n) => n.key); }

  visibleIds(): string[] { return this.everything().filter((n) => n.deaths <= 0).map((n) => n.key); }

  text(): string { return this.everything().map((n) => (n.deaths > 0 ? '' : n.ch)).join(''); }

  /** Where the algorithm says an insertion at this visible index must hang. */
  origin(index: number): { parent: string; side: number; ro: string | null } {
    const seen = this.everything().filter((n) => n.deaths <= 0);
    const a = index === 0 ? this.top : seen[index - 1];
    const b: Node | null = seen[index] ?? null;
    for (let n: Node | null = b; n !== null; n = n.up) {
      if (n === a && b !== null) return { parent: b.key, side: 0, ro: null };
    }
    return { parent: a.key, side: 1, ro: b === null ? null : b.key };
  }

  /** For every character try every mark. Highest Lamport clock wins, then the highest peer. */
  spans(): Span[] {
    const all = this.everything();
    const at = new Map(all.map((n, i) => [n.key, i]));
    const out: Span[] = [];
    all.forEach((node, i) => {
      if (node.deaths > 0) return;
      const best = new Map<string, MarkRecord>();
      for (const m of this.marks) {
        const from = at.get(`${m.start.peer}:${m.start.ctr}`) ?? -1;
        const to = m.end.peer === 0 ? all.length : at.get(`${m.end.peer}:${m.end.ctr}`) ?? -1;
        const inside = i >= from && (m.endAfter ? i <= to : i < to);
        if (!inside) continue;
        const cur = best.get(m.type);
        if (cur === undefined || m.lamport > cur.lamport || (m.lamport === cur.lamport && m.peer > cur.peer)) best.set(m.type, m);
      }
      const attrs: Attrs = {};
      for (const type of [...best.keys()].sort()) {
        const v = best.get(type)?.value;
        if (typeof v === 'string') attrs[type] = v;
      }
      const last = out[out.length - 1];
      if (last !== undefined && JSON.stringify(last.attrs) === JSON.stringify(attrs)) last.text += node.ch;
      else out.push({ text: node.ch, attrs });
    });
    return out;
  }
}
