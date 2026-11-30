import type { Block } from './block.ts';

const MAX = 32;
const MIN = 8;

/** Order-statistic B+ tree over blocks. Every node carries the visible and total length below it. */
export class Leaf {
  up: Inner | null = null;
  vis = 0;
  tot = 0;
  items: Block[] = [];
}

export class Inner {
  up: Inner | null = null;
  vis = 0;
  tot = 0;
  items: TreeNode[] = [];
}

export type TreeNode = Leaf | Inner;

export interface Hit { block: Block; offset: number }

function weigh(node: TreeNode): void {
  let vis = 0;
  let tot = 0;
  if (node instanceof Leaf) {
    for (const b of node.items) { vis += b.visible; tot += b.len; }
  } else {
    for (const c of node.items) { vis += c.vis; tot += c.tot; }
  }
  node.vis = vis;
  node.tot = tot;
}

export class BlockTree {
  root: TreeNode = new Leaf();
  size = 0;

  get visible(): number { return this.root.vis; }
  get total(): number { return this.root.tot; }

  get height(): number {
    let h = 1;
    for (let n: TreeNode = this.root; n instanceof Inner; n = n.items[0]) h++;
    return h;
  }

  /** Propagate a change of a block's lengths to the root. */
  bump(block: Block, dVis: number, dTot: number): void {
    for (let n: TreeNode | null = block.leaf; n !== null; n = n.up) { n.vis += dVis; n.tot += dTot; }
  }

  insertFirst(block: Block): void {
    let n: TreeNode = this.root;
    while (n instanceof Inner) n = n.items[0];
    this.place(n, 0, block);
  }

  insertAfter(prev: Block, block: Block): void {
    const leaf = leafOf(prev);
    this.place(leaf, leaf.items.indexOf(prev) + 1, block);
  }

  insertBefore(next: Block, block: Block): void {
    const leaf = leafOf(next);
    this.place(leaf, leaf.items.indexOf(next), block);
  }

  private place(leaf: Leaf, at: number, block: Block): void {
    leaf.items.splice(at, 0, block);
    block.leaf = leaf;
    this.size++;
    this.bump(block, block.visible, block.len);
    if (leaf.items.length > MAX) this.splitNode(leaf);
  }

  private splitNode(node: TreeNode): void {
    const half = node.items.length >> 1;
    let fresh: TreeNode;
    if (node instanceof Leaf) {
      fresh = new Leaf();
      fresh.items = node.items.splice(half);
      for (const b of fresh.items) b.leaf = fresh;
    } else {
      fresh = new Inner();
      fresh.items = node.items.splice(half);
      for (const c of fresh.items) c.up = fresh;
    }
    weigh(node);
    weigh(fresh);
    let up = node.up;
    if (up === null) {
      up = new Inner();
      up.items = [node];
      up.vis = node.vis + fresh.vis;
      up.tot = node.tot + fresh.tot;
      node.up = up;
      this.root = up;
    }
    fresh.up = up;
    up.items.splice(up.items.indexOf(node) + 1, 0, fresh);
    if (up.items.length > MAX) this.splitNode(up);
  }

  remove(block: Block): void {
    const leaf = leafOf(block);
    this.bump(block, -block.visible, -block.len);
    leaf.items.splice(leaf.items.indexOf(block), 1);
    block.leaf = null;
    this.size--;
    this.rebalance(leaf);
  }

  private rebalance(node: TreeNode): void {
    const up = node.up;
    if (up === null) {
      if (node instanceof Inner && node.items.length === 1) {
        this.root = node.items[0];
        this.root.up = null;
        this.rebalance(this.root);
      }
      return;
    }
    if (node.items.length >= MIN) return;
    const at = up.items.indexOf(node);
    const left = at > 0 ? up.items[at - 1] : node;
    const right = at > 0 ? node : up.items[at + 1];
    if (right === undefined) {
      this.rebalance(up);
      return;
    }
    // Borrow when the pair cannot be fused, otherwise fuse.
    if (left.items.length + right.items.length > MAX) {
      if (left instanceof Leaf && right instanceof Leaf) {
        const all = [...left.items, ...right.items];
        const half = all.length >> 1;
        left.items = all.slice(0, half);
        right.items = all.slice(half);
        for (const b of left.items) b.leaf = left;
        for (const b of right.items) b.leaf = right;
      } else if (left instanceof Inner && right instanceof Inner) {
        const all = [...left.items, ...right.items];
        const half = all.length >> 1;
        left.items = all.slice(0, half);
        right.items = all.slice(half);
        for (const c of left.items) c.up = left;
        for (const c of right.items) c.up = right;
      }
      weigh(left);
      weigh(right);
      return;
    }
    if (left instanceof Leaf && right instanceof Leaf) {
      for (const b of right.items) { b.leaf = left; left.items.push(b); }
    } else if (left instanceof Inner && right instanceof Inner) {
      for (const c of right.items) { c.up = left; left.items.push(c); }
    }
    weigh(left);
    up.items.splice(up.items.indexOf(right), 1);
    this.rebalance(up);
  }

  /** The visible element at `index`, or null when out of range. O(log n). */
  findVisible(index: number): Hit | null {
    if (index < 0 || index >= this.root.vis) return null;
    let rest = index;
    let n: TreeNode = this.root;
    while (n instanceof Inner) {
      let next: TreeNode = n.items[n.items.length - 1];
      for (const c of n.items) {
        if (rest < c.vis) { next = c; break; }
        rest -= c.vis;
      }
      n = next;
    }
    for (const b of n.items) {
      const v = b.visible;
      if (rest < v) return { block: b, offset: rest };
      rest -= v;
    }
    return null;
  }

  /** Visible elements before the block. O(log n). */
  visibleBefore(block: Block): number { return this.before(block, true); }

  /** All elements, tombstones included, before the block. O(log n). */
  totalBefore(block: Block): number { return this.before(block, false); }

  private before(block: Block, vis: boolean): number {
    const leaf = leafOf(block);
    let sum = 0;
    for (const b of leaf.items) {
      if (b === block) break;
      sum += vis ? b.visible : b.len;
    }
    let child: TreeNode = leaf;
    for (let up: Inner | null = leaf.up; up !== null; up = up.up) {
      for (const c of up.items) {
        if (c === child) break;
        sum += vis ? c.vis : c.tot;
      }
      child = up;
    }
    return sum;
  }

  next(block: Block): Block | null { return this.step(block, 1); }
  prev(block: Block): Block | null { return this.step(block, -1); }

  private step(block: Block, dir: 1 | -1): Block | null {
    const leaf = leafOf(block);
    const i = leaf.items.indexOf(block) + dir;
    if (i >= 0 && i < leaf.items.length) return leaf.items[i];
    let child: TreeNode = leaf;
    for (let up: Inner | null = leaf.up; up !== null; up = up.up) {
      const j: number = up.items.indexOf(child) + dir;
      if (j >= 0 && j < up.items.length) {
        let n: TreeNode = up.items[j];
        while (n instanceof Inner) n = dir === 1 ? n.items[0] : n.items[n.items.length - 1];
        return dir === 1 ? n.items[0] : n.items[n.items.length - 1];
      }
      child = up;
    }
    return null;
  }

  /** The nearest visible block after the given one, skipping tombstone subtrees. O(log n). */
  nextVisible(block: Block): Block | null {
    const leaf = leafOf(block);
    for (let i = leaf.items.indexOf(block) + 1; i < leaf.items.length; i++) {
      if (!leaf.items[i].deleted) return leaf.items[i];
    }
    let child: TreeNode = leaf;
    for (let up: Inner | null = leaf.up; up !== null; up = up.up) {
      for (let j = up.items.indexOf(child) + 1; j < up.items.length; j++) {
        if (up.items[j].vis === 0) continue;
        let n: TreeNode = up.items[j];
        while (n instanceof Inner) n = n.items.find((c) => c.vis > 0) ?? n.items[0];
        return n.items.find((b) => !b.deleted) ?? null;
      }
      child = up;
    }
    return null;
  }

  *blocks(): Generator<Block> {
    const stack: TreeNode[] = [this.root];
    for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
      if (n instanceof Leaf) yield* n.items;
      else for (let i = n.items.length - 1; i >= 0; i--) stack.push(n.items[i]);
    }
  }

  /** Structural check used by the tests. Throws on the first broken invariant. */
  check(): void {
    let size = 0;
    const depths = new Set<number>();
    const walk = (n: TreeNode, depth: number): void => {
      const { vis, tot } = n;
      weigh(n);
      if (n.vis !== vis || n.tot !== tot) throw new Error('stale weights');
      if (n.items.length > MAX) throw new Error('overfull node');
      if (n.up !== null && n.items.length === 0) throw new Error('empty node');
      if (n instanceof Leaf) {
        depths.add(depth);
        size += n.items.length;
        for (const b of n.items) if (b.leaf !== n) throw new Error('bad leaf link');
      } else {
        for (const c of n.items) {
          if (c.up !== n) throw new Error('bad parent link');
          walk(c, depth + 1);
        }
      }
    };
    walk(this.root, 0);
    if (depths.size !== 1) throw new Error('leaves at different depths');
    if (size !== this.size) throw new Error('bad size');
  }
}

function leafOf(block: Block): Leaf {
  if (block.leaf === null) throw new Error('block is not in the tree');
  return block.leaf;
}
