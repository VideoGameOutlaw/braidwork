import { Block } from './block.ts';
import { BlockTree } from './btree.ts';
import type { Hit } from './btree.ts';
import { IdMap } from './idmap.ts';
import { LEFT, NIL, RIGHT, sameId } from './types.ts';
import type { Id, IdRun, InsertOp, Side, Version } from './types.ts';

export interface Origin { parent: Id; side: Side; ro: Id }

function idAt(hit: Hit): Id {
  return hit.block.peer === 0 ? NIL : { peer: hit.block.peer, ctr: hit.block.ctr + hit.offset };
}

/** The element sequence: a FugueMax tree stored as run-length blocks in an order-statistic tree. */
export class Sequence {
  readonly tree = new BlockTree();
  readonly ids = new IdMap();
  readonly root = Block.root();

  constructor() {
    this.tree.insertFirst(this.root);
  }

  get length(): number { return this.tree.visible; }

  /** The block and offset of any element that still exists. */
  locate(id: Id): Hit | null {
    if (id.peer === 0) return { block: this.root, offset: 0 };
    const block = this.ids.find(id.peer, id.ctr);
    return block === null ? null : { block, offset: id.ctr - block.ctr };
  }

  idAtIndex(index: number): Id | null {
    const hit = this.tree.findVisible(index);
    return hit === null ? null : idAt(hit);
  }

  /** Position among all elements, tombstones included. */
  position(id: Id): number | null {
    const hit = this.locate(id);
    return hit === null ? null : this.tree.totalBefore(hit.block) + hit.offset;
  }

  /** Number of visible elements before this element. */
  indexOf(id: Id): number | null {
    const hit = this.locate(id);
    if (hit === null) return null;
    return this.tree.visibleBefore(hit.block) + (hit.block.deleted ? 0 : hit.offset);
  }

  /**
   * Where a new element at visible `index` hangs in the Fugue tree. Only visible elements are ever used as
   * origins. That is what lets a tombstone be removed for good once every peer has seen its deletion.
   */
  origin(index: number): Origin {
    const a: Hit | null = index === 0 ? { block: this.root, offset: 0 } : this.tree.findVisible(index - 1);
    if (a === null) throw new RangeError(`index ${index} out of range`);
    let b: Hit | null = null;
    if (a.offset + 1 < a.block.len) {
      b = { block: a.block, offset: a.offset + 1 };
    } else {
      const nb = this.tree.nextVisible(a.block);
      if (nb !== null) b = { block: nb, offset: 0 };
    }
    if (b !== null && this.descends(b, a)) return { parent: idAt(b), side: LEFT, ro: NIL };
    return { parent: idAt(a), side: RIGHT, ro: b === null ? NIL : idAt(b) };
  }

  /** Is b (the next visible element after a) inside a's subtree? */
  private descends(b: Hit, a: Hit): boolean {
    if (a.block === b.block) return true;
    const kids = a.block.right;
    if (kids === null || kids.length === 0) return false;
    if (this.tree.next(a.block) === b.block) return true;
    const limit = this.tree.totalBefore(a.block);
    let cur = b.block;
    for (;;) {
      const up = this.locate(cur.parent);
      if (up === null) return false;
      if (up.block === a.block) return cur.side === RIGHT;
      if (this.tree.totalBefore(up.block) < limit) return false;
      cur = up.block;
    }
  }

  /** Integrate an insertion whose causal dependencies are already present. */
  insert(op: InsertOp): void {
    const at = this.locate(op.parent);
    if (at === null) throw new Error('insertion refers to an unknown parent');
    const pb = at.block;
    if (
      op.side === RIGHT && pb.peer === op.peer && at.offset === pb.len - 1 && pb.ctr + pb.len === op.ctr &&
      pb.dead === 0 && pb.text !== null && (pb.right === null || pb.right.length === 0) && sameId(pb.ro, op.ro)
    ) {
      pb.text += op.text;
      pb.len += op.len;
      this.tree.bump(pb, op.len, op.len);
      return;
    }
    const fresh = new Block(op.peer, op.ctr, op.len, op.text, op.parent, op.side, op.ro);
    if (op.side === RIGHT) {
      if (at.offset < pb.len - 1) this.split(pb, at.offset + 1);
      const kids = (pb.right ??= []);
      let i = 0;
      if (kids.length > 0) {
        const roPos = this.roPosition(op.ro);
        while (i < kids.length && this.rightBefore(kids[i], roPos, op)) i++;
      }
      if (i === 0) this.tree.insertAfter(pb, fresh);
      else this.tree.insertAfter(lastDescendant(kids[i - 1]), fresh);
      kids.splice(i, 0, fresh);
    } else {
      const host = at.offset > 0 ? this.split(pb, at.offset) : pb;
      const kids = (host.left ??= []);
      let i = 0;
      while (i < kids.length && before(kids[i], op)) i++;
      this.tree.insertBefore(i === kids.length ? host : firstDescendant(kids[i]), fresh);
      kids.splice(i, 0, fresh);
    }
    this.ids.add(fresh);
    this.coalesce(fresh);
  }

  private roPosition(ro: Id): number {
    if (ro.peer === 0) return Infinity;
    const p = this.position(ro);
    if (p === null) throw new Error('right origin was collected too early');
    return p;
  }

  /** FugueMax sibling order: right children by right origin, furthest first, then by id. */
  private rightBefore(kid: Block, roPos: number, op: InsertOp): boolean {
    if (!sameId(kid.ro, op.ro)) {
      const k = this.roPosition(kid.ro);
      if (k !== roPos) return k > roPos;
    }
    return before(kid, op);
  }

  /** Split so that element `offset` starts its own block, which is returned. */
  split(block: Block, offset: number): Block {
    const tail = new Block(
      block.peer, block.ctr + offset, block.len - offset,
      block.text === null ? null : block.text.slice(offset),
      { peer: block.peer, ctr: block.ctr + offset - 1 }, RIGHT, block.ro,
    );
    tail.dead = block.dead;
    tail.husk = block.husk;
    tail.right = block.right;
    this.tree.bump(block, block.deleted ? 0 : -tail.len, -tail.len);
    block.len = offset;
    if (block.text !== null) block.text = block.text.slice(0, offset);
    block.right = [tail];
    this.tree.insertAfter(block, tail);
    this.ids.add(tail);
    return tail;
  }

  /** Fuse a block with its run predecessor and successor when possible. Returns the surviving block. */
  coalesce(block: Block): Block {
    let head = block;
    if (block.side === RIGHT && block.parent.peer === block.peer && block.parent.ctr === block.ctr - 1) {
      const p = this.ids.find(block.peer, block.ctr - 1);
      if (p !== null && this.fuse(p, block)) head = p;
    }
    if (head.right !== null && head.right.length === 1) this.fuse(head, head.right[0]);
    return head;
  }

  private fuse(h: Block, t: Block): boolean {
    if (
      h.peer !== t.peer || h.ctr + h.len !== t.ctr || h.dead !== t.dead || h.husk !== t.husk ||
      (h.text === null) !== (t.text === null) || t.side !== RIGHT || t.parent.peer !== h.peer ||
      t.parent.ctr !== h.last || !sameId(h.ro, t.ro) || h.right === null || h.right.length !== 1 ||
      h.right[0] !== t || (t.left !== null && t.left.length > 0)
    ) return false;
    this.tree.remove(t);
    this.ids.remove(t);
    this.tree.bump(h, t.visible, t.len);
    h.len += t.len;
    if (h.text !== null && t.text !== null) h.text += t.text;
    h.right = t.right;
    return true;
  }

  /** Add `delta` deletions to the elements [from, to) of one peer. Collected elements stay as they are. */
  adjust(peer: number, from: number, to: number, delta: 1 | -1): void {
    for (let b = this.ids.seek(peer, from), c = from; b !== null && c < to && b.ctr < to; b = this.ids.seek(peer, c)) {
      c = Math.max(c, b.ctr);
      if (b.husk) { c = b.ctr + b.len; continue; }
      if (c > b.ctr) b = this.split(b, c - b.ctr);
      if (to < b.ctr + b.len) this.split(b, to - b.ctr);
      c = b.ctr + b.len;
      const before = b.visible;
      b.dead += delta;
      this.tree.bump(b, b.visible - before, 0);
      this.coalesce(b);
    }
  }

  /** The id runs covering visible [index, index + len), in sequence order. */
  runs(index: number, len: number): (IdRun & { text: string })[] {
    const out: (IdRun & { text: string })[] = [];
    let hit = this.tree.findVisible(index);
    let rest = len;
    while (hit !== null && rest > 0) {
      const n = Math.min(rest, hit.block.len - hit.offset);
      const ctr = hit.block.ctr + hit.offset;
      const text = (hit.block.text ?? '').slice(hit.offset, hit.offset + n);
      const last = out[out.length - 1];
      if (last !== undefined && last.peer === hit.block.peer && last.ctr + last.len === ctr) {
        last.len += n;
        last.text += text;
      } else {
        out.push({ peer: hit.block.peer, ctr, len: n, text });
      }
      rest -= n;
      const nb = this.tree.nextVisible(hit.block);
      hit = nb === null ? null : { block: nb, offset: 0 };
    }
    if (rest > 0) throw new RangeError('range out of bounds');
    return out;
  }

  text(): string {
    const parts: string[] = [];
    for (const b of this.tree.blocks()) if (!b.deleted) parts.push(b.text ?? '');
    return parts.join('');
  }

  /** Turn elements that are deleted for good into husks and drop their text. */
  husk(peer: number, from: number, to: number): void {
    for (let b = this.ids.seek(peer, from), c = from; b !== null && c < to && b.ctr < to; b = this.ids.seek(peer, c)) {
      c = Math.max(c, b.ctr);
      if (b.husk) { c = b.ctr + b.len; continue; }
      if (c > b.ctr) b = this.split(b, c - b.ctr);
      if (to < b.ctr + b.len) this.split(b, to - b.ctr);
      c = b.ctr + b.len;
      if (!b.deleted) this.tree.bump(b, -b.len, 0);
      b.dead = 1;
      b.husk = true;
      b.text = null;
    }
  }

  /** Remove husks that nothing depends on, and fuse the rest. Returns the number of elements removed. */
  prune(pinned: readonly Id[], base: Version): number {
    let removed = 0;
    // A snapshot replays elements above the base, so their siblings are compared again even under a husk.
    const replayed = new Set<Block>();
    for (const b of this.tree.blocks()) {
      if (b === this.root || b.side !== RIGHT || b.ctr < (base.get(b.peer) ?? 0)) continue;
      const up = this.locate(b.parent);
      if (up !== null) replayed.add(up.block);
    }
    for (let pass = 0; pass < 8; pass++) {
      const floor = new Map<Block, number>();
      const pin = (id: Id): void => {
        const hit = this.locate(id);
        if (hit !== null && hit.block.husk) floor.set(hit.block, Math.max(floor.get(hit.block) ?? 0, hit.offset + 1));
      };
      for (const id of pinned) pin(id);
      for (const b of this.tree.blocks()) {
        // Other children of a husk never meet a new sibling, so their right origins are no longer compared.
        if (b.ro.peer === 0) continue;
        const up = this.locate(b.parent);
        if (up !== null && (!up.block.husk || up.block === this.root || replayed.has(up.block))) pin(b.ro);
      }
      let changed = 0;
      for (const start of [...this.tree.blocks()].reverse()) {
        for (let b: Block | null = start; b !== null && b !== this.root && b.husk && b.text === null && b.leaf !== null;) {
          if (b.right !== null && b.right.length > 0) break;
          const keep: number = Math.max(floor.get(b) ?? 0, b.left !== null && b.left.length > 0 ? 1 : 0);
          if (keep >= b.len) break;
          changed += b.len - keep;
          if (keep > 0) {
            this.tree.bump(b, 0, keep - b.len);
            b.len = keep;
            break;
          }
          const up: Block | null = this.locate(b.parent)?.block ?? null;
          const kids: Block[] | null = up === null ? null : b.side === RIGHT ? up.right : up.left;
          if (kids !== null) kids.splice(kids.indexOf(b), 1);
          this.tree.remove(b);
          this.ids.remove(b);
          b = up;
        }
      }
      removed += changed;
      if (changed === 0) break;
    }
    for (const b of [...this.tree.blocks()]) if (b.leaf !== null && b !== this.root) this.coalesce(b);
    return removed;
  }

  /** Append a block in sequence order while loading a snapshot. Call link() once all are in. */
  append(block: Block, prev: Block): void {
    this.tree.insertAfter(prev, block);
    this.ids.add(block);
  }

  link(): void {
    for (const b of this.tree.blocks()) {
      if (b === this.root) continue;
      const up = this.locate(b.parent);
      if (up === null) throw new Error('snapshot block has no parent');
      if (b.side === RIGHT) (up.block.right ??= []).push(b);
      else (up.block.left ??= []).push(b);
    }
  }

  /** Check the block invariants. Used by the tests. */
  check(): void {
    this.tree.check();
    for (const b of this.tree.blocks()) {
      if (b === this.root) continue;
      if (b.len <= 0) throw new Error('empty block');
      if (b.text !== null && b.text.length !== b.len) throw new Error('text length mismatch');
      if (this.ids.find(b.peer, b.ctr) !== b || this.ids.find(b.peer, b.last) !== b) throw new Error('id map mismatch');
      const up = this.locate(b.parent);
      if (up === null) throw new Error('dangling parent');
      if (b.side === RIGHT) {
        if (up.offset !== up.block.len - 1) throw new Error('right child inside a block');
        if (!up.block.right?.includes(b)) throw new Error('unlinked right child');
      } else {
        if (up.offset !== 0) throw new Error('left child inside a block');
        if (!up.block.left?.includes(b)) throw new Error('unlinked left child');
      }
    }
  }
}

function before(a: { peer: number; ctr: number }, b: { peer: number; ctr: number }): boolean {
  return a.peer !== b.peer ? a.peer < b.peer : a.ctr < b.ctr;
}

function lastDescendant(block: Block): Block {
  let b = block;
  while (b.right !== null && b.right.length > 0) b = b.right[b.right.length - 1];
  return b;
}

function firstDescendant(block: Block): Block {
  let b = block;
  while (b.left !== null && b.left.length > 0) b = b.left[0];
  return b;
}
