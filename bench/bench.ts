import { cpus } from 'node:os';
import { gzipSync } from 'node:zlib';
import { Doc } from '../src/engine/index.ts';
import { Rng } from '../tests/prop.ts';
import { trace } from './trace.ts';

const KEYS = 250_000;
const keys = trace(KEYS, 42);

function heap(): number {
  if (globalThis.gc === undefined) return NaN;
  globalThis.gc();
  globalThis.gc();
  return process.memoryUsage().heapUsed;
}

function timed<T>(fn: () => T): [T, number] {
  const t = performance.now();
  const v = fn();
  return [v, performance.now() - t];
}

const rows: [string, string][] = [];
const row = (k: string, v: string): void => { rows.push([k, v]); };
const num = (n: number): string => Math.round(n).toLocaleString('en-US');

function type(peer: number): Doc {
  const d = new Doc(peer);
  for (const k of keys) {
    if ('ins' in k) d.insert(k.at, k.ins);
    else d.delete(k.at, k.del);
  }
  return d;
}

type(1);
let plain = '';
const [, splice] = timed(() => {
  for (const k of keys) plain = 'ins' in k ? plain.slice(0, k.at) + k.ins + plain.slice(k.at) : plain.slice(0, k.at) + plain.slice(k.at + k.del);
});
const h0 = heap();
const [doc, local] = timed(() => type(1));
const h1 = heap();
if (doc.text() !== plain) throw new Error('trace replay is wrong');
doc.seq.check();

row('Trace', `${num(KEYS)} synthetic keystrokes, final text ${num(doc.length)} characters`);
row('Local edits', `${num(KEYS / local * 1000)} ops/s (${num(local)} ms)`);
row('Plain string splice, same trace', `${num(KEYS / splice * 1000)} ops/s`);
row('Heap held by the document', `${((h1 - h0) / 1e6).toFixed(1)} MB`);
row('Elements, tombstones included', num(doc.seq.tree.total - 1));
row('Blocks', `${num(doc.seq.tree.size - 1)}, tree height ${doc.seq.tree.height}`);

const [update, enc] = timed(() => doc.encodeUpdate());
row('Encoded full history', `${num(update.length)} bytes (${(update.length / KEYS).toFixed(2)} bytes per keystroke), ${num(enc)} ms`);
row('Same, gzipped', `${num(gzipSync(update).length)} bytes`);
row('Final text alone', `${num(Buffer.byteLength(plain))} bytes, gzipped ${num(gzipSync(plain).length)}`);

const [copy, dec] = timed(() => { const d = new Doc(2); d.applyUpdate(update); return d; });
if (copy.text() !== plain) throw new Error('decode is wrong');
row('Decode and merge full history', `${num(dec)} ms`);

const small = timed(() => {
  const d = new Doc(2);
  const src = new Doc(1);
  let n = 0;
  for (const k of keys.slice(0, 50_000)) {
    const since = src.version();
    if ('ins' in k) src.insert(k.at, k.ins); else src.delete(k.at, k.del);
    n += d.applyUpdate(src.encodeUpdate(since)).applied;
  }
  if (d.text() !== src.text()) throw new Error('streaming is wrong');
  return n;
});
row('Keystroke stream, one encoded message each', `${num(50_000 / small[1] * 1000)} round trips/s`);

const rng = new Rng(3);
const spots = Array.from({ length: 200_000 }, () => rng.int(doc.length));
const [ids, find] = timed(() => spots.map((i) => doc.seq.idAtIndex(i)));
const [back, inv] = timed(() => ids.map((id) => (id === null ? -1 : doc.seq.indexOf(id))));
if (!back.every((v, i) => v === spots[i])) throw new Error('lookups disagree');
row('index to id', `${num(spots.length / find * 1000)} lookups/s`);
row('id to index', `${num(spots.length / inv * 1000)} lookups/s`);

const [, concurrent] = timed(() => {
  const docs = [1, 2, 3, 4].map((p) => new Doc(p));
  docs[0].insert(0, 'a shared starting point for four people. ');
  for (const d of docs) d.applyUpdate(docs[0].encodeUpdate(d.version()));
  for (let round = 0; round < 25; round++) {
    for (const d of docs) {
      let at = rng.int(d.length + 1);
      for (let i = 0; i < 500; i++) {
        if (i % 25 === 0) at = rng.int(d.length + 1);
        d.insert(at++, 'x');
      }
    }
    for (const a of docs) for (const b of docs) if (a !== b) b.applyUpdate(a.encodeUpdate(b.version()));
  }
  if (docs.some((d) => d.text() !== docs[0].text())) throw new Error('diverged');
});
row('Four peers, 50,000 inserts, 25 offline rounds, merged everywhere', `${num(concurrent)} ms`);

const [snap] = timed(() => doc.snapshot());
row('Snapshot before collection', `${num(snap.length)} bytes`);
const [res, gcMs] = timed(() => doc.gc(new Map([[2, copy.ack()]])));
const after = doc.snapshot();
row('Collection', `${num(res?.removed ?? 0)} tombstones removed, ${num(res?.husks ?? 0)} kept as empty husks, ${num(gcMs)} ms`);
row('Snapshot after collection', `${num(after.length)} bytes`);
const [loaded, load] = timed(() => Doc.load(3, after));
if (loaded.text() !== plain) throw new Error('snapshot is wrong');
row('Load collected snapshot', `${num(load)} ms`);
const [, co] = timed(() => copy.checkout(new Map([[1, 120_000]])));
row('Check out the middle of history', `${num(co)} ms`);

console.log(`Node ${process.version}, ${cpus()[0].model}\n`);
console.log('| Measurement | Result |\n| --- | --- |');
for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
