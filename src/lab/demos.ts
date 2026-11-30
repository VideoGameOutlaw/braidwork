import type { Net } from './net.ts';

export interface Stage {
  net: Net;
  say: (html: string) => void;
  /** Wait on the lab clock. Rejects when another demo takes over. */
  wait: (ms: number) => Promise<void>;
  caret: (peer: number, index: number) => void;
  fresh: () => void;
}

export interface Demo { id: string; title: string; run: (s: Stage) => Promise<void> }

const ALONE = [[0], [1], [2], [3]];

async function type(s: Stage, peer: number, at: number, text: string, pace = 60): Promise<void> {
  const { doc } = s.net.stations[peer];
  // The caret follows its letter, because the visitor may type along.
  let spot = doc.relative(Math.min(at, doc.length));
  for (const ch of text) {
    let i = doc.resolve(spot) ?? doc.length;
    doc.insert(i, ch);
    i += ch.length;
    spot = doc.relative(i);
    s.caret(peer, i);
    await s.wait(pace);
  }
}

async function erase(s: Stage, peer: number, at: number, n: number, pace = 60): Promise<void> {
  const { doc } = s.net.stations[peer];
  for (let k = n - 1; k >= 0; k--) {
    if (at + k >= doc.length) continue;
    doc.delete(at + k, 1);
    s.caret(peer, at + k);
    await s.wait(pace);
  }
}

function mark(s: Stage, peer: number, at: number, len: number, type: string): void {
  const { doc } = s.net.stations[peer];
  const n = Math.min(len, doc.length - at);
  if (n > 0) doc.format(at, n, type, 'on');
}

function begin(s: Stage, text: string): void {
  s.fresh();
  s.net.stations[0].doc.insert(0, text);
  s.net.stations[0].undo.boundary();
  s.net.settle();
  s.net.isolate(ALONE);
}

async function heal(s: Stage): Promise<void> {
  s.net.cuts.clear();
  for (let i = 0; i < 400 && !s.net.converged; i++) await s.wait(50);
}

export const DEMOS: readonly Demo[] = [
  {
    id: 'interleave',
    title: 'Interleaving',
    run: async (s) => {
      begin(s, 'Bring thread: .');
      s.say('All links are cut. Four people type into the same gap, and one of them types backwards.');
      await s.wait(700);
      const back = async (): Promise<void> => {
        for (const ch of [...' red wool'].reverse()) { const { doc } = s.net.stations[1]; const i = Math.min(14, doc.length); doc.insert(i, ch); s.caret(1, i); await s.wait(70); }
      };
      await Promise.all([type(s, 0, 14, ' blue silk', 70), back(), type(s, 2, 14, ' gold linen', 70), type(s, 3, 14, ' brown hemp', 70)]);
      await s.wait(500);
      s.say('The links are tied again. A list ordered by position or timestamp could shuffle these letters together.');
      await heal(s);
      s.say('Every phrase arrives whole, because each letter hangs off the letter it was typed after or before.');
    },
  },
  {
    id: 'bold',
    title: 'Concurrent bold',
    run: async (s) => {
      begin(s, 'Wash the cloth in cold water.');
      s.say('Indigo bolds "Wash the cloth". Madder bolds "the cloth in cold". Weld types inside it. Walnut adds italics.');
      await s.wait(900);
      mark(s, 0, 0, 14, 'bold');
      await s.wait(500);
      mark(s, 1, 5, 17, 'bold');
      await s.wait(500);
      await type(s, 2, 8, ' finished', 70);
      mark(s, 3, 18, 10, 'italic');
      await s.wait(500);
      s.say('Marks are anchored to letters, not to indices, so merging them needs no arithmetic.');
      await heal(s);
      s.say('The bold ranges join into their union, the new word is bold because it landed inside, and italics overlay.');
    },
  },
  {
    id: 'delete',
    title: 'Delete against insert',
    run: async (s) => {
      begin(s, 'Cut the loose threads today.');
      s.say('Madder deletes "the loose threads" while Indigo, not seeing it, adds a word inside that phrase.');
      await s.wait(700);
      await Promise.all([erase(s, 1, 4, 17, 55), type(s, 0, 13, 'weft ', 130)]);
      await s.wait(400);
      s.say('Deletion removes only the letters that Madder saw. Tombstones remember where they stood.');
      await heal(s);
      s.say('Indigo\'s word survives in place. The hatched blocks below are the tombstones; collect them when all agree.');
    },
  },
  {
    id: 'undo',
    title: 'Undo around others',
    run: async (s) => {
      begin(s, 'Dye the yarn.');
      await heal(s);
      s.say('Indigo inserts two words and everyone receives them. Then Walnut writes between the two.');
      await type(s, 0, 8, 'soft old ');
      s.net.stations[0].undo.boundary();
      await heal(s);
      await type(s, 3, 13, 'red ');
      await heal(s);
      await s.wait(800);
      s.say('Now Indigo undoes. Only the letters Indigo typed may go.');
      await s.wait(900);
      s.net.stations[0].undo.undo();
      await heal(s);
      s.say('Walnut\'s letters stay. The undo is an ordinary operation, so it syncs, merges and can be redone.');
    },
  },
];

/** The history the lab opens with: a short, scripted working session on the simulated network. */
export function openingSession(net: Net): void {
  const run = (ms: number): void => { for (let t = 0; t < ms; t += 25) net.tick(25); };
  const [a, b, c, d] = net.stations.map((s) => s.doc);
  const find = (doc: typeof a, s: string): number => Math.max(0, doc.text().indexOf(s));
  a.insert(0, 'Notes for the spring blanket\n');
  run(900);
  a.format(0, 28, 'bold', 'on');
  b.insert(b.length, 'The warp is undyed linen, forty ends.');
  run(120);
  c.insert(c.length, '\nWeld for the border.');
  d.insert(find(d, 'spring'), 'early ');
  run(1200);
  a.insert(a.length, '\nKeep the tension even.');
  b.delete(find(b, 'forty'), 5);
  b.insert(find(b, ' ends'), 'sixty');
  run(160);
  c.insert(find(c, '\n') + 1, 'Four shafts, broken twill.\n');
  c.format(find(c, 'broken twill'), 12, 'italic', 'on');
  run(1000);
  net.isolate([[0, 1], [2, 3]]);
  a.insert(find(a, 'Keep'), 'Wind it slowly. ');
  d.insert(d.length, '\nWalnut hulls soak overnight.');
  run(500);
  b.insert(b.length, '\nMadder wants warm water, never hot.');
  c.delete(find(c, 'early '), 6);
  run(800);
  d.format(find(d, 'overnight'), 9, 'bold', 'on');
  net.cuts.clear();
  run(1600);
  b.format(find(b, 'never hot'), 9, 'italic', 'on');
  c.insert(find(c, ' for the border'), ' yellow');
  run(300);
  a.insert(a.length, '\nIndigo last, three dips.');
  d.insert(find(d, 'soak'), 'must ');
  run(1500);
  net.settle();
  b.insert(find(b, 'three'), 'at least ');
  run(400);
  d.insert(d.length, ' Then rinse.');
  net.settle();
}
