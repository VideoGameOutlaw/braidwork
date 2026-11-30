import type { Change, Doc } from './doc.ts';

interface Entry { changes: Change[]; open: boolean }

/**
 * Per-user undo. Undoing an insert deletes whatever of it is left. Undoing a deletion or a mark retracts that
 * operation, so the text keeps its identity and place, and everyone else's work on it still counts. Redo
 * makes the edit again as a new operation.
 */
export class UndoManager {
  private undoStack: Entry[] = [];
  private redoStack: Entry[] = [];
  private sink: 'undo' | 'redo' | 'record' = 'record';
  private readonly doc: Doc;
  private readonly limit: number;

  /** `limit` bounds the steps kept. A deletion can only be collected once it left every undo stack. */
  constructor(doc: Doc, limit = 200) {
    this.doc = doc;
    this.limit = limit;
    doc.onLocal = (change) => this.record(change);
    doc.retractable = () => this.oldest();
  }

  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }

  /** Close the current group. The next edit starts a new undo step. */
  boundary(): void {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top !== undefined) top.open = false;
  }

  /** Forget all steps and give up the right to retract, so that others can collect. */
  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  private record(change: Change): void {
    const stack = this.sink === 'undo' ? this.redoStack : this.undoStack;
    if (this.sink === 'record') this.redoStack = [];
    const top = stack[stack.length - 1];
    if (top !== undefined && top.open) top.changes.push(change);
    else stack.push({ changes: [change], open: true });
    if (stack.length > this.limit) stack.shift();
  }

  undo(): boolean { return this.run(this.undoStack, 'undo'); }
  redo(): boolean { return this.run(this.redoStack, 'redo'); }

  private run(stack: Entry[], mode: 'undo' | 'redo'): boolean {
    const entry = stack.pop();
    if (entry === undefined) return false;
    const other = mode === 'undo' ? this.redoStack : this.undoStack;
    for (const e of other) e.open = false;
    this.sink = mode;
    try {
      for (let i = entry.changes.length - 1; i >= 0; i--) this.revert(entry.changes[i]);
    } finally {
      this.sink = 'record';
    }
    for (const e of other) e.open = false;
    for (const e of stack) e.open = false;
    return true;
  }

  private revert(c: Change): void {
    if (c.kind === 'ins' || c.kind === 'undel') this.doc.deleteIds(c.runs);
    else if (c.kind === 'del') this.doc.undelete(c.ops);
    else if (c.kind === 'mark') this.doc.unmark(c.op);
    else this.doc.remark(c.op);
  }

  /** The lowest counter of a deletion that undo or redo could still retract. */
  private oldest(): number {
    let min = this.doc.version().get(this.doc.peer) ?? 0;
    for (const e of [...this.undoStack, ...this.redoStack]) {
      for (const c of e.changes) if (c.kind === 'del') for (const op of c.ops) min = Math.min(min, op.ctr);
    }
    return min;
  }
}
