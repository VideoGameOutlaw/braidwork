import { Leaf } from '../engine/btree.ts';
import type { TreeNode } from '../engine/btree.ts';
import type { Block } from '../engine/block.ts';
import type { Doc, Version } from '../engine/index.ts';
import { Net } from './net.ts';
import { thread, THREADS } from './palette.ts';

const SVG = 'http://www.w3.org/2000/svg';
const PEGS = [[34, 26], [206, 26], [34, 124], [206, 124]] as const;

function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** Four pegs and six threads. Clicking a thread cuts or ties that link; shuttles are messages in flight. */
export class LinkPanel {
  private readonly lines = new Map<string, SVGElement>();
  private readonly shuttles: SVGElement;
  private readonly net: Net;

  constructor(net: Net, host: HTMLElement) {
    this.net = net;
    const root = svg('svg', { viewBox: '0 0 240 150', role: 'group', 'aria-label': 'Links between the four peers' });
    for (let a = 0; a < 4; a++) {
      for (let b = a + 1; b < 4; b++) {
        const [x1, y1] = PEGS[a];
        const [x2, y2] = PEGS[b];
        const g = svg('g', { class: 'link', tabindex: 0, role: 'switch', 'aria-label': `${THREADS[a].name} to ${THREADS[b].name}` });
        g.append(svg('line', { x1, y1, x2, y2, class: 'hit' }), svg('line', { x1, y1, x2, y2, class: 'cord' }));
        const toggle = (): void => { this.net.toggle(a, b); this.draw(); };
        g.addEventListener('click', toggle);
        g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        this.lines.set(Net.link(a, b), g);
        root.append(g);
      }
    }
    this.shuttles = svg('g', {});
    root.append(this.shuttles);
    PEGS.forEach(([x, y], i) => {
      root.append(svg('circle', { cx: x, cy: y, r: 13, fill: THREADS[i].base, stroke: THREADS[i].dark, 'stroke-width': 2 }));
      const label = svg('text', { x, y: y + (i < 2 ? -18 : 25), 'text-anchor': 'middle', fill: THREADS[i].ink });
      label.textContent = THREADS[i].name;
      root.append(label);
    });
    host.append(root);
  }

  draw(): void {
    for (const [k, g] of this.lines) {
      const cut = this.net.cuts.has(k);
      g.classList.toggle('cut', cut);
      g.setAttribute('aria-checked', String(!cut));
    }
    if (this.net.packets.length === 0 && !this.shuttles.hasChildNodes()) return;
    this.shuttles.replaceChildren(...this.net.packets.filter((p) => p.payload.t !== 'cursor').slice(-60).map((p) => {
      const f = Math.min(1, (this.net.now - p.sent) / Math.max(1, p.due - p.sent));
      const [x1, y1] = PEGS[p.from];
      const [x2, y2] = PEGS[p.to];
      const big = p.payload.t === 'ops';
      return svg('ellipse', {
        cx: x1 + (x2 - x1) * f, cy: y1 + (y2 - y1) * f, rx: big ? 5.5 : 2, ry: big ? 3 : 2,
        fill: THREADS[p.from].base, stroke: '#efe7d6', 'stroke-width': big ? 1 : 0,
      });
    }));
  }
}

/** The text of a chosen version, with an underline in the colour of whoever wrote each letter. */
export function drawCloth(host: HTMLElement, loom: Doc, at: Version | null): void {
  const spans = at === null ? null : loom.checkout(at);
  const frag = document.createDocumentFragment();
  if (spans === null) {
    for (const p of loom.pieces()) {
      const e = document.createElement('span');
      e.textContent = p.text;
      e.style.setProperty('--c', thread(p.peer).base);
      if (p.winners.get('bold')?.value != null) e.style.fontWeight = '700';
      if (p.winners.get('italic')?.value != null) e.style.fontStyle = 'italic';
      frag.append(e);
    }
  } else {
    for (const s of spans) {
      const e = document.createElement('span');
      e.textContent = s.text;
      e.className = 'past';
      if (s.attrs['bold'] !== undefined) e.style.fontWeight = '700';
      if (s.attrs['italic'] !== undefined) e.style.fontStyle = 'italic';
      frag.append(e);
    }
  }
  host.replaceChildren(frag);
}

/** The order-statistic tree of one replica, drawn as nested boxes down to the run-length blocks. */
export class TreePanel {
  peer = 0;
  private readonly host: HTMLElement;
  private readonly detail: HTMLElement;

  constructor(host: HTMLElement, detail: HTMLElement) {
    this.host = host;
    this.detail = detail;
  }

  draw(doc: Doc): void {
    const { tree } = doc.seq;
    this.host.replaceChildren(this.node(doc, tree.root, 0));
    this.detail.textContent = `${tree.size - 1} blocks hold ${tree.total - 1} letters in a tree of height ${tree.height}. Point at a block.`;
  }

  private node(doc: Doc, n: TreeNode, depth: number): HTMLElement {
    const box = document.createElement('div');
    box.className = n instanceof Leaf ? 'leaf' : 'inner';
    const tag = document.createElement('span');
    tag.className = 'weight';
    tag.textContent = `${depth === 0 ? 'root ' : ''}${n.vis} of ${n.tot - (depth === 0 ? 1 : 0)}`;
    tag.title = 'visible letters of all letters below this node';
    box.append(tag);
    const row = document.createElement('div');
    row.className = 'row';
    if (n instanceof Leaf) for (const b of n.items) { if (b.peer !== 0) row.append(this.block(doc, b)); }
    else for (const c of n.items) row.append(this.node(doc, c, depth + 1));
    box.append(row);
    return box;
  }

  private block(doc: Doc, b: Block): HTMLElement {
    const e = document.createElement('span');
    e.className = b.husk ? 'block husk' : b.deleted ? 'block dead' : 'block';
    const t = thread(b.peer);
    e.style.setProperty('--c', t.base);
    e.style.setProperty('--d', t.dark);
    if (t.name === 'Weld' && !b.deleted) e.style.color = '#33261a';
    const text = (b.text ?? '').replace(/\n/g, '↵');
    e.textContent = b.text === null ? `${b.len}` : text.length > 13 ? `${text.slice(0, 12)}…` : text;
    e.addEventListener('pointerenter', () => {
      const name = (p: number): string => thread(p).name;
      const up = b.parent.peer === 0 ? 'the start' : `${name(b.parent.peer)} ${b.parent.ctr}`;
      this.detail.textContent = `${name(b.peer)} ${b.ctr} to ${b.last}, ${b.husk ? 'collected husk' : b.deleted ? 'tombstone' : 'visible'}. `
        + `${b.side === 1 ? 'Right' : 'Left'} child of ${up}. Index ${doc.seq.tree.visibleBefore(b)}.`;
    });
    return e;
  }
}
