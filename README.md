# Braidwork

[Open the live demo](https://videogameoutlaw.github.io/braidwork/)

Braidwork is a collaborative rich text CRDT engine in strict TypeScript, with a lab page where four editors share one document over a network you can break.

![Four editors, the operation graph drawn as a braid, and the block tree](docs/hero.png)

> Built by Claude Opus 5.5, published as an experiment.

## Features

- A FugueMax sequence CRDT stored as run-length blocks in an order-statistic B+ tree.
- Peritext-style marks: bold and italic grow at their end, links and comments do not.
- Version vectors, causal buffering, state vector sync that sends only missing operations.
- Compact binary updates and snapshots: varint and run-length columns, with a checksum.
- Undo and redo per user. Undone deletions keep the identity of the text.
- Tombstone collection once every peer has acknowledged a deletion.
- Any version at or above the collected floor can be checked out in one pass over the tree.
- Cursors as relative positions.
- No runtime dependencies. Node 22 runs the sources and tests directly.

## How it works

**Order.** Every UTF-16 code unit has an id, (peer, counter), and a place in a tree: left or right child of another element. To insert between visible neighbours a and b, the new element becomes a left child of b when b lies inside a's subtree, and a right child of a otherwise. Right siblings are ordered by their right origin, furthest first, then by id. An in-order walk gives the text. A run someone types is a chain in this tree, so two runs typed in the same place cannot interleave, forwards or backwards.

**Blocks.** A chain of elements with consecutive counters is one block. Right children may only hang off a block's last element and left children off its first; blocks split and fuse to keep that true. The blocks sit in a B+ tree whose nodes carry visible and total lengths. Index to id descends that tree. Id to index finds the block with binary searches in a per-peer index, then climbs. Both are O(log n).

**Origins are always visible elements.** Textbook Fugue may use a tombstone as an origin. Braidwork does not. Once a peer has seen a deletion, nothing it creates refers to the deleted element. Each peer's acknowledgement carries its version and a promise: it will not retract its own deletions below some counter, because they left its undo history. When all acknowledged versions contain a deletion, its author has given it up, and this replica has every operation the authors of those versions made, no operation that refers to the tombstone can still arrive. Collection drops its text, then removes tombstones that have no children and are not needed to order siblings (including siblings a snapshot would replay) or anchor a mark. The rest remain as empty run-length husks. Deletions that can still be undone keep their text. History below the collected version is gone; new peers start from a snapshot.

**Marks.** A mark stores its start as "before this element" and its end as "before" the next element (it grows) or "after" the last one (it does not). Per element and type, the mark with the highest Lamport clock wins, then the highest peer. If tombstones hide a boundary between the neighbours of an insertion, the inserting peer adds a mark that settles the new text's formatting.

**Causality.** Each operation lists its foreign heads. Every id an operation names is checked against the version it depends on; a bad operation is rejected without holding up other peers. An operation waits in a buffer until its author's earlier operations and those heads are present. Duplicates and overlaps are trimmed to the exact counter.

**Undo.** Undoing an insertion deletes what remains of it. Undoing a deletion emits an operation that retracts exactly that deletion. An element is visible while no unretracted deletion covers it, so text that two people deleted returns when both undo. Undoing a mark retracts the mark, and whatever it covered falls back to the next winner, including text others typed inside it. Redo makes a new operation.

**The lab.** Each thread is a peer and each bead a run of operations. A peer that merges another's work swaps lanes with it, and a dotted filament marks the exact dependency. Drag on the braid to travel through history. Click a link's thread to cut it.

## Tests

```
npm ci
npm test               # types, unit tests and property tests
npm run fuzz           # 20,000 histories per main property, several minutes
npm run bench
npm run build
npm run test:browser   # needs Playwright's Chromium
```

`tests/prop.ts` is a small property-testing kit with its own generator and shrinker; a test plants a bug and requires the shrinker to reduce it to two steps. `src/reference/naive.ts` is a separate, quadratic implementation that shares no logic with the engine. Random histories of inserts, deletes, marks, undo, partitions, reordering, duplication, partial resends, reloads and collections are checked for:

- equal text and marks on every replica and in the reference,
- origins equal to the ones the reference derives,
- each element staying between the neighbours it was typed between,
- concurrent runs staying contiguous (2,000 cases),
- past versions equal to what was on screen then,
- collection never changing a document, with edits before and after it converging to an uncollected reference,
- a single user's undo stack returning through every earlier state and redo through every later one,
- undoing all of one user's edits leaving exactly the text and formatting the other user's edits alone produce, for edits made without seeing each other,
- snapshots and updates with mutated bytes and a repaired checksum being refused or applied without breaking the replica.

`tests/review.test.ts` holds the schedules from an independent review of an earlier version.

The browser test covers typing, selection, word delete, emoji, paste, IME composition during a remote edit, cancelled and formatted compositions, selections under remote edits, partitions, loss, scrubbing, every demo, and collection.

## Benchmarks

The trace is synthetic: generated bursts of typing, backspaces, jumps and cuts. It is not a recording, and its letters are random, which makes the text compress worse than prose. This is one run of `npm run bench` while the machine was heavily overloaded (load average above 400 on 16 threads), so the times are pessimistic; sizes and counts do not depend on load. An earlier version under less load did 347,988 local edits/s against 328,924 for the plain string, and 1.3 million index lookups/s.

Node v22.23.1, Intel(R) Xeon(R) CPU E5-1680 v2 @ 3.00GHz

| Measurement | Result |
| --- | --- |
| Trace | 250,000 synthetic keystrokes, final text 61,561 characters |
| Local edits | 76,977 ops/s (3,248 ms) |
| Plain string splice, same trace | 77,128 ops/s |
| Heap held by the document | 33.8 MB |
| Elements, tombstones included | 159,565 |
| Blocks | 55,124, tree height 4 |
| Encoded full history | 500,846 bytes (2.00 bytes per keystroke), 255 ms |
| Same, gzipped | 270,907 bytes |
| Final text alone | 61,561 bytes, gzipped 36,758 |
| Decode and merge full history | 1,708 ms |
| Keystroke stream, one encoded message each | 3,024 round trips/s |
| index to id | 162,215 lookups/s |
| id to index | 116,493 lookups/s |
| Four peers, 50,000 inserts, 25 offline rounds, merged everywhere | 807 ms |
| Snapshot before collection | 500,847 bytes |
| Collection | 85,067 tombstones removed, 12,937 kept as empty husks, 1,189 ms |
| Snapshot after collection | 178,422 bytes |
| Load collected snapshot | 470 ms |
| Check out the middle of history | 377 ms |



## Use

```ts
import { Doc, UndoManager } from './src/engine/index.ts';

const a = new Doc(1);               // peer ids are unique positive integers
const b = new Doc(2);
const undo = new UndoManager(a);

a.insert(0, 'warp and weft');
a.format(0, 4, 'bold', 'on');
b.applyUpdate(a.encodeUpdate(b.version()));
b.spans();                          // [{ text: 'warp', attrs: { bold: 'on' } }, ...]
undo.undo();
```

`npm run dev` starts the lab.

## Limitations

- Positions are UTF-16 code units. The lab editor takes grapheme boundaries from the browser; the engine does not protect surrogate pairs from concurrent splits.
- Skipping tombstones as origins departs from the Fugue paper. Its proof of maximal non-interleaving does not carry over automatically; the property here is tested, not proven.
- Collection needs to know every peer that can still write. A peer that is never heard from blocks it. Operations from a forgotten peer that refer to collected text are rejected, so that peer must start again from a snapshot.
- Undo history holds back collection: up to 200 steps per user are kept until they are dropped with `clear()` or pushed out.
- A peer id must never be reused with an older state. `Doc.load` refuses an id found in the snapshot unless told to resume, and then the caller must have stored everything that peer sent.
- A growing mark ends before the next visible letter. If deleted text lies in between, the mark reaches over it and can cover text that someone inserted there unseen.
- Marks of one type replace each other. Comments that should overlap need distinct types such as `comment:17`.
- Tombstones with living descendants remain as husks. In the benchmark about one in eight stayed. Mark operations are never collected.
- Placing a concurrent sibling, and inserting locally next to tombstones, can walk a chain of fragments, so those steps are not O(log n). Computing spans sweeps the document, and mark lookups at one position scan all marks. Documents with very many marks will be slow.
- Updates are validated, but there is no authentication: a peer can forge operations in another's name.
- The lab runs four replicas in one page on simulated links. The editor draws the whole document on each change and is not meant for long texts. IME was tested with Chromium's composition events only.

## License

MIT
