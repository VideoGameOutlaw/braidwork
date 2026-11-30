import type { Id } from '../engine/index.ts';
import type { Net } from './net.ts';
import { thread } from './palette.ts';

const LEFT = 92;
const NARROW = 34;
const WIDE = 60;

interface Pt { x: number; y: number }
interface Step { peer: number; lanes: number[] }

/**
 * Draws the operation graph as a braid. Time runs left to right with one column per run of ops. A peer's
 * thread keeps its lane until it merges another peer's work, and then the two threads swap lanes, so every
 * crossing in the cloth is a merge. A fine filament leads from the exact op that was merged to the knot.
 */
export class Braid {
  private readonly canvas: HTMLCanvasElement;
  private readonly net: Net;
  /** Number of columns shown as present. Null follows the live edge. */
  at: number | null = null;
  onScrub: ((at: number | null) => void) | null = null;
  private scroll = 0;
  private pitch = NARROW;
  private drawn = '';

  constructor(net: Net, canvas: HTMLCanvasElement) {
    this.net = net;
    this.canvas = canvas;
    let held = false;
    const move = (e: PointerEvent): void => {
      const x = e.clientX - canvas.getBoundingClientRect().left;
      const col = Math.round((x - LEFT + this.scroll) / this.pitch);
      const n = this.net.wefts.length;
      this.set(col >= n ? null : Math.max(0, col));
    };
    canvas.addEventListener('pointerdown', (e) => { held = true; canvas.setPointerCapture(e.pointerId); move(e); });
    canvas.addEventListener('pointermove', (e) => { if (held) move(e); });
    canvas.addEventListener('pointerup', () => { held = false; });
    canvas.addEventListener('pointercancel', () => { held = false; });
  }

  set(at: number | null): void {
    this.at = at;
    this.onScrub?.(at);
  }

  private layout(): Step[] {
    let lanes = this.net.stations.map((_, i) => i);
    const steps: Step[] = [{ peer: 0, lanes }];
    for (const w of this.net.wefts) {
      lanes = [...lanes];
      for (const d of w.deps) {
        const a = lanes[w.peer - 1];
        lanes[w.peer - 1] = lanes[d.peer - 1];
        lanes[d.peer - 1] = a;
      }
      steps.push({ peer: w.peer, lanes });
    }
    return steps;
  }

  /** Redraws only when the history, the scrub position or the size changed. */
  draw(): void {
    const c = this.canvas;
    const w = c.clientWidth;
    const h = c.clientHeight;
    const tail = this.net.wefts[this.net.wefts.length - 1];
    const key = `${w} ${h} ${devicePixelRatio} ${this.at} ${this.net.wefts.length} ${tail?.peer} ${tail?.units}`;
    if (key === this.drawn) return;
    this.drawn = key;
    const dpr = Math.min(2, devicePixelRatio);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    const g = c.getContext('2d');
    if (g === null) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const { wefts, stations } = this.net;
    const n = stations.length;
    const COL = this.pitch = Math.max(NARROW, Math.min(WIDE, (w - LEFT - 100) / Math.max(1, wefts.length)));
    const steps = this.layout();
    const right = w - 40;
    const focus = this.at ?? wefts.length;
    const want = Math.max(0, LEFT + focus * COL - (this.at === null ? right - 60 : w / 2));
    const most = Math.max(0, LEFT + wefts.length * COL - right + 60);
    this.scroll = Math.min(want, most);
    const first = Math.max(0, Math.floor((this.scroll - LEFT) / COL) - 2);
    const last = Math.min(wefts.length, Math.ceil((this.scroll + w - LEFT) / COL) + 2);
    const X = (col: number): number => LEFT + col * COL - this.scroll;
    const gap = (h - 58) / (n - 1);
    const Y = (lane: number): number => 29 + lane * gap;
    const point = (col: number, peer: number): Pt => ({ x: X(col), y: Y(steps[col].lanes[peer - 1]) });
    const column = (id: Id): number => wefts.findIndex((e) => e.peer === id.peer && id.ctr >= e.ctr && id.ctr < e.end) + 1;

    // Loom: faint warp ends behind the braid.
    g.strokeStyle = 'rgba(90,70,45,.13)';
    g.lineWidth = 1;
    for (let k = first; k <= last + 40 && X(k) < w; k++) {
      g.beginPath();
      g.moveTo(Math.round(X(k)) + 0.5, 10);
      g.lineTo(Math.round(X(k)) + 0.5, h - 10);
      g.stroke();
    }

    // Filaments: the true edges of the graph.
    for (let k = Math.max(1, first); k <= last; k++) {
      const e = wefts[k - 1];
      for (const d of e.deps) {
        const src = column(d);
        if (src === 0) continue;
        const a = point(src, d.peer);
        const b = point(k, e.peer);
        g.beginPath();
        g.moveTo(a.x, a.y);
        const mid = (a.x + b.x) / 2;
        g.bezierCurveTo(mid, a.y, mid, b.y, b.x, b.y);
        g.strokeStyle = thread(d.peer).base;
        g.globalAlpha = 0.6;
        g.lineWidth = 1.2;
        g.setLineDash([1, 3]);
        g.stroke();
        g.setLineDash([]);
        g.globalAlpha = 1;
      }
    }

    const strand = (peer: number, a: Pt, b: Pt, over: boolean): void => {
      const t = thread(peer);
      const path = new Path2D();
      path.moveTo(a.x - 0.5, a.y);
      const m = (a.x + b.x) / 2;
      path.bezierCurveTo(m, a.y, m, b.y, b.x + 0.5, b.y);
      g.lineCap = 'butt';
      if (over && a.y !== b.y) this.stroke(g, path, '#e9dfcb', 15);
      this.stroke(g, path, t.dark, 10);
      this.stroke(g, path, t.base, 8);
      // Two dashed passes give the ply of a twisted yarn.
      g.setLineDash([4, 6]);
      g.lineDashOffset = -a.x * 0.2;
      g.globalAlpha = 0.6;
      this.stroke(g, path, t.light, 3.2);
      g.lineDashOffset = -a.x * 0.2 + 5;
      g.globalAlpha = 0.4;
      this.stroke(g, path, t.dark, 4);
      g.globalAlpha = 1;
      g.setLineDash([]);
    };

    for (let k = first; k < last; k++) {
      const mover = steps[k + 1].peer;
      const peers = stations.map((_, i) => i + 1);
      const still = (p: number): number => (steps[k].lanes[p - 1] === steps[k + 1].lanes[p - 1] ? 0 : p === mover ? 2 : 1);
      peers.sort((a, b) => still(a) - still(b));
      for (const p of peers) strand(p, point(k, p), point(k + 1, p), still(p) > 0);
    }
    for (let p = 1; p <= n; p++) {
      // Working ends run on to the edge, and the beginning is tied to the beam.
      const end = point(wefts.length, p);
      if (end.x < w) strand(p, end, { x: w + 10, y: end.y }, false);
      if (this.scroll < LEFT) strand(p, { x: Math.min(X(0), 8), y: Y(p - 1) }, point(0, p), false);
    }

    for (let k = Math.max(1, first); k <= last; k++) {
      const e = wefts[k - 1];
      this.knot(g, point(k, e.peer), e.peer, e.kind, e.units, e.deps.length > 0);
    }

    if (this.at !== null) {
      const x = X(this.at) + COL / 2;
      g.globalCompositeOperation = 'destination-out';
      g.fillStyle = 'rgba(0,0,0,.74)';
      g.fillRect(x, 0, w - x, h);
      g.globalCompositeOperation = 'source-over';
      g.fillStyle = '#4a3524';
      g.fillRect(x - 1, 4, 2, h - 8);
      g.fillRect(x - 7, 2, 14, 7);
      g.fillRect(x - 7, h - 9, 14, 7);
    }

    // Beam with the peer names, always on top of the cloth.
    const fade = g.createLinearGradient(0, 0, LEFT, 0);
    fade.addColorStop(0, 'rgba(0,0,0,1)');
    fade.addColorStop(0.75, 'rgba(0,0,0,.97)');
    fade.addColorStop(1, 'rgba(0,0,0,0)');
    g.globalCompositeOperation = 'destination-out';
    g.fillStyle = fade;
    g.fillRect(0, 0, LEFT, h);
    g.globalCompositeOperation = 'source-over';
    const now = steps[Math.max(0, Math.min(first, steps.length - 1))].lanes;
    g.font = 'italic 15px "Iowan Old Style", Palatino, Georgia, serif';
    g.textBaseline = 'middle';
    for (let p = 1; p <= n; p++) {
      const y = Y(now[p - 1]);
      const t = thread(p);
      g.fillStyle = t.base;
      g.beginPath();
      g.roundRect(0, y - 10, 6, 20, 2);
      g.fill();
      g.fillStyle = t.ink;
      g.fillText(t.name, 14, y);
    }
  }

  private stroke(g: CanvasRenderingContext2D, path: Path2D, color: string, width: number): void {
    g.strokeStyle = color;
    g.lineWidth = width;
    g.stroke(path);
  }

  private knot(g: CanvasRenderingContext2D, p: Pt, peer: number, kind: string, units: number, merge: boolean): void {
    const t = thread(peer);
    const r = 5.5 + Math.min(4, Math.sqrt(units) * 0.8);
    if (merge) {
      g.beginPath();
      g.arc(p.x, p.y, r + 5, 0, Math.PI * 2);
      g.fillStyle = '#efe7d6';
      g.fill();
      g.strokeStyle = t.dark;
      g.lineWidth = 2;
      g.stroke();
    }
    g.beginPath();
    if (kind === 'mark' || kind === 'unmark') {
      g.moveTo(p.x, p.y - r - 1);
      g.lineTo(p.x + r + 1, p.y);
      g.lineTo(p.x, p.y + r + 1);
      g.lineTo(p.x - r - 1, p.y);
      g.closePath();
    } else g.arc(p.x, p.y, r, 0, Math.PI * 2);
    g.fillStyle = kind === 'del' || kind === 'unmark' ? '#efe7d6' : t.base;
    g.fill();
    g.lineWidth = 2;
    g.strokeStyle = t.dark;
    g.stroke();
  }
}
