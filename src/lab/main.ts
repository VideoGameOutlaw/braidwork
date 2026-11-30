import './style.css';
import { Braid } from './braid.ts';
import { DEMOS, openingSession } from './demos.ts';
import type { Stage } from './demos.ts';
import { Editor } from './editor.ts';
import { Net } from './net.ts';
import { THREADS } from './palette.ts';
import { drawCloth, LinkPanel, TreePanel } from './panels.ts';

function el<T extends HTMLElement>(id: string, kind: new () => T): T {
  const e = document.getElementById(id);
  if (!(e instanceof kind)) throw new Error(`missing #${id}`);
  return e;
}

const net = new Net(4, 11);
openingSession(net);

const editors = [0, 1, 2, 3].map((i) => new Editor(net, i, el('editors', HTMLDivElement)));
const braid = new Braid(net, el('braid', HTMLCanvasElement));
const links = new LinkPanel(net, el('links', HTMLDivElement));
const tree = new TreePanel(el('tree', HTMLDivElement), el('detail', HTMLParagraphElement));
const scrub = el('scrub', HTMLInputElement);
const caption = el('caption', HTMLParagraphElement);
const cloth = el('cloth', HTMLDivElement);
const clothTitle = el('cloth-title', HTMLHeadingElement);

let stale = true;
let treeStale = true;
const touched = (): void => { stale = true; treeStale = true; };

function watch(): void {
  for (const s of net.stations) s.doc.subscribe(touched);
  net.loom.subscribe(touched);
  touched();
}
watch();

// History

braid.onScrub = (at) => {
  scrub.max = String(net.wefts.length);
  scrub.value = String(at ?? net.wefts.length);
  touched();
};
scrub.addEventListener('input', () => {
  const v = Number(scrub.value);
  braid.set(v >= net.wefts.length ? null : v);
});
el('live', HTMLButtonElement).addEventListener('click', () => braid.set(null));

// Links

const latency = el('latency', HTMLInputElement);
const loss = el('loss', HTMLInputElement);
const readout = (): void => {
  net.latency = Number(latency.value);
  net.loss = Number(loss.value) / 100;
  el('latency-out', HTMLOutputElement).value = `${latency.value} ms`;
  el('loss-out', HTMLOutputElement).value = `${loss.value}%`;
};
latency.addEventListener('input', readout);
loss.addEventListener('input', readout);
readout();
el('split', HTMLButtonElement).addEventListener('click', () => net.isolate([[0, 1], [2, 3]]));
el('alone', HTMLButtonElement).addEventListener('click', () => net.isolate([[0], [1], [2], [3]]));
el('heal', HTMLButtonElement).addEventListener('click', () => net.cuts.clear());
el('gc', HTMLButtonElement).addEventListener('click', () => {
  const r = net.collect();
  const done = r.filter((n) => n !== null);
  caption.textContent = done.length === 0
    ? 'Nothing collected. No peer has heard from all the others yet.'
    : `Collected ${done.reduce((a, b) => a + b, 0)} tombstones on ${done.length} of 4 peers.${done.length < 4 ? ' The others still wait for messages.' : ''} Deletions someone can still undo are kept.`;
  touched();
});

// Tree tabs

const tabs = el('tabs', HTMLDivElement);
THREADS.forEach((t, i) => {
  const b = document.createElement('button');
  b.textContent = t.name;
  b.style.setProperty('--c', t.base);
  b.setAttribute('aria-pressed', String(i === 0));
  b.addEventListener('click', () => {
    tree.peer = i;
    tabs.querySelectorAll('button').forEach((x, j) => x.setAttribute('aria-pressed', String(i === j)));
    treeStale = true;
  });
  tabs.append(b);
});

// Demos

let turn = 0;
let pausedUntil: { at: number; go: () => void; stop: () => void }[] = [];

function stage(mine: number): Stage {
  return {
    net,
    say: (text) => { if (mine === turn) caption.textContent = text; },
    wait: (ms) => new Promise((go, stop) => {
      if (mine !== turn) stop(new Error('superseded'));
      else pausedUntil.push({ at: net.now + ms, go, stop: () => stop(new Error('superseded')) });
    }),
    caret: (peer, index) => editors[peer].showCaret(index),
    fresh: () => {
      net.reset();
      editors.forEach((e) => e.attach());
      braid.set(null);
      watch();
    },
  };
}

function start(id: string): Promise<void> {
  const demo = DEMOS.find((d) => d.id === id);
  if (demo === undefined) return Promise.resolve();
  turn++;
  const old = pausedUntil;
  pausedUntil = [];
  for (const p of old) p.stop();
  document.querySelectorAll('#demos button').forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-id') === id)));
  return demo.run(stage(turn)).catch((e: unknown) => {
    if (!(e instanceof Error && e.message === 'superseded')) throw e;
  });
}

for (const d of DEMOS) {
  const b = document.createElement('button');
  b.textContent = d.title;
  b.dataset['id'] = d.id;
  b.setAttribute('aria-pressed', 'false');
  b.addEventListener('click', () => { void start(d.id); });
  el('demos', HTMLDivElement).append(b);
}

// Clock

let last = performance.now();
let statsAt = 0;

function frame(t: number): void {
  const dt = Math.min(100, t - last);
  last = t;
  net.tick(dt);
  const due = pausedUntil.filter((p) => p.at <= net.now);
  if (due.length > 0) {
    pausedUntil = pausedUntil.filter((p) => p.at > net.now);
    for (const p of due) p.go();
  }
  for (const e of editors) e.render();
  braid.draw();
  links.draw();
  if (stale) {
    stale = false;
    scrub.max = String(net.wefts.length);
    if (braid.at === null) scrub.value = scrub.max;
    drawCloth(cloth, net.loom, braid.at === null ? null : net.versionAt(braid.at));
    clothTitle.textContent = braid.at === null ? 'The cloth, as woven' : `The cloth after ${braid.at} of ${net.wefts.length} passes`;
    el('where', HTMLOutputElement).value = braid.at === null ? 'now' : `${braid.at} / ${net.wefts.length}`;
  }
  if (treeStale) {
    treeStale = false;
    tree.draw(net.stations[tree.peer].doc);
  }
  if (t - statsAt > 250) {
    statsAt = t;
    const s = net.stats;
    const agree = net.converged;
    const badge = el('agree', HTMLSpanElement);
    badge.textContent = agree ? 'All four agree' : 'The copies differ';
    badge.classList.toggle('no', !agree);
    el('stats', HTMLParagraphElement).textContent = `${s.sent} messages, ${(s.bytes / 1024).toFixed(1)} KB, ${s.lost} lost or cut`;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

Object.assign(window, { lab: { net, start, editors, braid } });
