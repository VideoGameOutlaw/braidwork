import { NIL, RIGHT } from './types.ts';
import type { Id, Side } from './types.ts';
import type { Leaf } from './btree.ts';

/**
 * A run of elements that are consecutive in the sequence, in their author's counters, and in the Fugue tree
 * (each element is the only right child of the one before it). Left children may only hang off the first
 * element and right children only off the last one; a block is split whenever that would be violated.
 */
export class Block {
  peer: number;
  ctr: number;
  len: number;
  /** Null once the text was garbage collected. */
  text: string | null;
  /** Deletions that cover these elements and were not retracted. */
  dead = 0;
  /** Deleted for good in the collected base version. Nothing can refer to such an element any more. */
  husk = false;
  parent: Id;
  side: Side;
  ro: Id;
  left: Block[] | null = null;
  right: Block[] | null = null;
  leaf: Leaf | null = null;

  constructor(peer: number, ctr: number, len: number, text: string | null, parent: Id, side: Side, ro: Id) {
    this.peer = peer;
    this.ctr = ctr;
    this.len = len;
    this.text = text;
    this.parent = parent;
    this.side = side;
    this.ro = ro;
  }

  get deleted(): boolean {
    return this.dead > 0;
  }

  get visible(): number {
    return this.deleted ? 0 : this.len;
  }

  get last(): number {
    return this.ctr + this.len - 1;
  }

  static root(): Block {
    const b = new Block(0, 0, 1, null, NIL, RIGHT, NIL);
    b.dead = 1;
    b.husk = true;
    return b;
  }
}
