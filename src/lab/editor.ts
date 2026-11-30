import type { Attrs, Id, Span } from '../engine/index.ts';
import type { Cursor, Net } from './net.ts';
import { thread } from './palette.ts';

/**
 * A contenteditable surface that never lets the browser edit the DOM, except during IME composition. Every
 * other input is translated into CRDT edits and the DOM is redrawn from the document. A composition is left
 * alone until it ends, then the difference is applied by element id, so remote edits that arrived in the
 * meantime are not disturbed.
 */
export class Editor {
  readonly el: HTMLElement;
  private readonly surface: HTMLElement;
  private readonly carets: HTMLElement;
  private readonly net: Net;
  private readonly index: number;
  private composing = false;
  private beforeIds: Id[] = [];
  private beforeText = '';
  private pending: Attrs | null = null;
  private dirty = true;
  private unsubscribe: () => void = () => {};
  private cursor: Cursor | null = null;
  private drawing = false;
  private caretKey = '';

  constructor(net: Net, index: number, host: HTMLElement) {
    this.net = net;
    this.index = index;
    const t = thread(index + 1);
    this.el = document.createElement('section');
    this.el.className = 'editor';
    this.el.style.setProperty('--thread', t.base);
    this.el.style.setProperty('--thread-ink', t.ink);
    this.el.style.setProperty('--thread-light', t.light);
    this.el.innerHTML = `
      <header><h3>${t.name}</h3>
        <div class="tools" role="toolbar" aria-label="${t.name} formatting">
          <button data-do="bold" title="Bold" aria-label="Bold"><b>B</b></button>
          <button data-do="italic" title="Italic" aria-label="Italic"><i>I</i></button>
          <button data-do="link" title="Link" aria-label="Link"><u>L</u></button>
          <button data-do="undo" title="Undo your last edit" aria-label="Undo"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 6h7a3.5 3.5 0 0 1 0 7H6M6 3 3 6l3 3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button>
          <button data-do="redo" title="Redo" aria-label="Redo"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M13 6H6a3.5 3.5 0 0 0 0 7h4M10 3l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button>
        </div></header>
      <div class="page"><div class="surface" contenteditable="true" role="textbox" aria-multiline="true"
        aria-label="${t.name}'s copy of the document" spellcheck="false" autocapitalize="off"></div><div class="carets" aria-hidden="true"></div></div>
      <footer></footer>`;
    host.append(this.el);
    this.surface = this.find('.surface');
    this.carets = this.find('.carets');
    this.el.querySelectorAll('button').forEach((b) => {
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => this.command(b.dataset['do'] ?? ''));
    });
    this.surface.addEventListener('beforeinput', (e) => this.beforeInput(e));
    this.surface.addEventListener('input', () => { if (!this.composing) this.reconcile(); });
    this.surface.addEventListener('compositionstart', () => { this.composing = true; this.capture(); });
    this.surface.addEventListener('compositionend', () => { this.composing = false; this.reconcile(); });
    this.surface.addEventListener('keydown', (e) => this.key(e));
    this.surface.addEventListener('blur', () => { this.moved(null); });
    this.surface.addEventListener('scroll', () => this.drawCarets());
    document.addEventListener('selectionchange', () => this.selectionChanged());
    this.attach();
  }

  private find(sel: string): HTMLElement {
    const e = this.el.querySelector<HTMLElement>(sel);
    if (e === null) throw new Error(`missing ${sel}`);
    return e;
  }

  private get station() { return this.net.stations[this.index]; }
  private get doc() { return this.station.doc; }

  /** Follow the station's document. Called again after the lab is reset. */
  attach(): void {
    this.unsubscribe();
    this.unsubscribe = this.doc.subscribe(() => { this.dirty = true; });
    this.cursor = null;
    this.dirty = true;
  }

  private command(name: string): void {
    if (this.composing) return;
    if (this.dirty) this.render(true);
    const sel = this.selection();
    if (name === 'undo' || name === 'redo') {
      if (name === 'undo') this.station.undo.undo();
      else this.station.undo.redo();
      this.render(true);
      return;
    }
    if (sel === null) return;
    const [from, to] = sel;
    if (from === to) {
      if (name === 'link') return;
      const cur = this.pending ?? (from > 0 ? this.doc.attrsAt(from - 1) : {});
      const next = { ...cur };
      delete next['link'];
      if (next[name] === undefined) next[name] = 'on';
      else delete next[name];
      this.pending = next;
      return;
    }
    let all = true;
    for (let i = from; i < to; i++) if (this.doc.attrsAt(i)[name] === undefined) { all = false; break; }
    this.station.undo.boundary();
    this.doc.format(from, to - from, name, all ? null : name === 'link' ? 'https://example.org/' : 'on');
    this.station.undo.boundary();
    this.render(true);
  }

  private key(e: KeyboardEvent): void {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    const cmd = k === 'b' ? 'bold' : k === 'i' ? 'italic' : k === 'z' ? (e.shiftKey ? 'redo' : 'undo') : k === 'y' ? 'redo' : '';
    if (cmd === '') return;
    e.preventDefault();
    this.command(cmd);
  }

  private beforeInput(e: InputEvent): void {
    if (e.isComposing || e.inputType === 'insertCompositionText' || e.inputType === 'deleteCompositionText') {
      if (!this.composing) this.capture();
      return;
    }
    if (!e.cancelable) { this.capture(); return; }
    e.preventDefault();
    const sel = this.selection();
    if (sel === null) return;
    const [from, to] = sel;
    const type = e.inputType;
    if (type === 'historyUndo' || type === 'historyRedo') this.command(type === 'historyUndo' ? 'undo' : 'redo');
    else if (type === 'formatBold' || type === 'formatItalic') this.command(type.slice(6).toLowerCase());
    else if (type === 'insertParagraph' || type === 'insertLineBreak') this.replace(from, to, '\n');
    else if (type === 'insertReplacementText' || type === 'insertTranspose' || type === 'insertFromDrop') {
      const [a, b] = this.target(e) ?? [from, to];
      this.replace(a, b, (e.data ?? e.dataTransfer?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n'));
    } else if (type.startsWith('insert')) {
      this.replace(from, to, (e.data ?? e.dataTransfer?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n'));
    } else if (type.startsWith('delete')) {
      // The browser knows about grapheme, word and line boundaries; take its range.
      const [a, b] = from !== to ? [from, to] : this.target(e) ?? [type.endsWith('Forward') ? from : Math.max(0, from - 1), type.endsWith('Forward') ? Math.min(from + 1, this.doc.length) : from];
      this.replace(a, b, '');
    }
  }

  private target(e: InputEvent): [number, number] | null {
    const r = e.getTargetRanges()[0];
    if (r === undefined || !this.surface.contains(r.startContainer)) return null;
    return [this.offset(r.startContainer, r.startOffset), this.offset(r.endContainer, r.endOffset)];
  }

  private replace(from: number, to: number, text: string): void {
    const { doc } = this;
    if (this.dirty) return this.byId(from, to, text);
    if (from !== to) this.station.undo.boundary();
    if (to > from) doc.delete(from, to - from);
    if (text !== '') {
      if (this.pending !== null) doc.insert(from, text, this.pending);
      else doc.insert(from, text);
      if (/\s/.test(text)) this.station.undo.boundary();
    }
    this.pending = null;
    this.place(from + text.length);
    this.render(true);
  }

  /** Edit by the ids that were on screen, whatever has happened to the document since it was drawn. */
  private byId(from: number, to: number, text: string): void {
    const ids = this.beforeIds;
    this.doc.deleteIds(ids.slice(from, to).map((id) => ({ ...id, len: 1 })));
    // The anchor may have been collected meanwhile; fall back to the nearest letter before it that was not.
    let at = 0;
    for (let i = Math.min(from, ids.length) - 1; i >= 0; i--) {
      const r = this.doc.resolve({ id: ids[i], stick: 'left' });
      if (r !== null) { at = r; break; }
    }
    if (text !== '') {
      if (this.pending !== null) this.doc.insert(at, text, this.pending);
      else this.doc.insert(at, text);
    }
    this.pending = null;
    this.place(at + text.length);
    this.render(true);
  }

  private capture(): void {
    this.beforeText = this.plain();
  }

  private plain(): string {
    return this.surface.textContent ?? '';
  }

  /** Apply whatever the browser did to the DOM as a minimal edit against the ids that were on screen. */
  private reconcile(): void {
    const now = this.plain();
    const old = this.beforeText;
    if (now === old) {
      // A cancelled composition changes nothing; the caret goes back to where it was.
      this.render(true);
      return;
    }
    let head = 0;
    while (head < old.length && head < now.length && old[head] === now[head]) head++;
    let tail = 0;
    while (tail < old.length - head && tail < now.length - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
    this.byId(head, old.length - tail, now.slice(head, now.length - tail));
  }

  private offset(node: Node, off: number): number {
    const r = document.createRange();
    r.setStart(this.surface, 0);
    r.setEnd(node, off);
    return Math.min(r.toString().length, this.dirty || this.composing ? this.beforeIds.length : this.doc.length);
  }

  private point(index: number): [Node, number] {
    let rest = index;
    const walk = document.createTreeWalker(this.surface, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) {
      const len = n.nodeValue?.length ?? 0;
      if (rest < len || (rest === len && !(n.nodeValue ?? '').endsWith('\n'))) return [n, rest];
      rest -= len;
    }
    const br = this.surface.lastChild;
    return [this.surface, br instanceof HTMLBRElement ? this.surface.childNodes.length - 1 : this.surface.childNodes.length];
  }

  /** The DOM selection as ordered text offsets. */
  private selection(): [number, number] | null {
    const s = getSelection();
    if (s === null || s.anchorNode === null || s.focusNode === null) return null;
    if (!this.surface.contains(s.anchorNode) || !this.surface.contains(s.focusNode)) return null;
    const a = this.offset(s.anchorNode, s.anchorOffset);
    const b = this.offset(s.focusNode, s.focusOffset);
    return a < b ? [a, b] : [b, a];
  }

  private selectionChanged(): void {
    if (this.drawing || this.composing || this.dirty || document.activeElement !== this.surface) return;
    const s = getSelection();
    if (s === null || s.anchorNode === null || s.focusNode === null || !this.surface.contains(s.anchorNode)) return;
    const a = this.offset(s.anchorNode, s.anchorOffset);
    const h = this.offset(s.focusNode, s.focusOffset);
    // The low end of a selection sticks to its first letter, so text arriving before it stays outside.
    const anchor = this.doc.relative(a, a < h ? 'right' : 'left');
    const head = this.doc.relative(h, h < a ? 'right' : 'left');
    const same = this.cursor !== null && JSON.stringify(this.cursor) === JSON.stringify({ anchor, head });
    if (!same) {
      this.pending = null;
      this.station.undo.boundary();
      this.moved({ anchor, head });
    }
  }

  private moved(c: Cursor | null): void {
    this.cursor = c;
    this.net.moveCursor(this.index, c);
  }

  private place(index: number): void {
    const p = this.doc.relative(index);
    this.moved({ anchor: p, head: p });
  }

  /** Used by the scripted demos to show where the pretend user is. */
  showCaret(index: number): void { this.place(index); }

  render(force = false): void {
    if (this.composing) return;
    if (this.dirty || force) {
      this.drawing = true;
      this.dirty = false;
      const spans = this.doc.spans();
      const frag = document.createDocumentFragment();
      for (const s of spans) frag.append(spanNode(s));
      const last = spans[spans.length - 1]?.text ?? '';
      if (last === '' || last.endsWith('\n')) frag.append(document.createElement('br'));
      this.surface.replaceChildren(frag);
      this.beforeIds = this.doc.pieces().flatMap((p) => Array.from({ length: p.len }, (_, i) => ({ peer: p.peer, ctr: p.ctr + i })));
      if (document.activeElement === this.surface && this.cursor !== null) {
        let [i, j] = [this.doc.resolve(this.cursor.anchor) ?? this.doc.length, this.doc.resolve(this.cursor.head) ?? this.doc.length];
        // Deleting everything selected can leave the ends crossed around text that arrived in between.
        if (this.cursor.anchor.stick === 'right' && i > j) i = j;
        else if (this.cursor.head.stick === 'right' && j > i) j = i;
        const a = this.point(i);
        const h = this.point(j);
        getSelection()?.setBaseAndExtent(a[0], a[1], h[0], h[1]);
      }
      this.drawing = false;
      this.caretKey = '';
      this.status();
    }
    const key = `${this.surface.clientWidth} ${document.activeElement === this.surface} ${JSON.stringify([[...this.station.cursors], this.cursor])}`;
    if (key === this.caretKey) return;
    this.caretKey = key;
    this.drawCarets();
  }

  private drawCarets(): void {
    const box = this.carets.getBoundingClientRect();
    const out: HTMLElement[] = [];
    const own = document.activeElement === this.surface ? [] : this.cursor === null ? [] : [[this.index, this.cursor] as const];
    for (const [peer, c] of [...this.station.cursors, ...own]) {
      const at = this.doc.resolve(c.head);
      if (at === null) continue;
      const t = thread(peer + 1);
      const [n, o] = this.point(at);
      const r = document.createRange();
      r.setStart(n, o);
      let rect = r.getClientRects()[0];
      if (rect === undefined) {
        const el = n instanceof Element ? n.childNodes[o] : n.parentElement;
        rect = el instanceof Element ? el.getBoundingClientRect() : this.surface.getBoundingClientRect();
      }
      const y = rect.top - box.top;
      if (y < -4 || y > box.height - 8) continue;
      const caret = document.createElement('i');
      caret.style.cssText = `left:${rect.left - box.left}px;top:${y}px;height:${Math.max(14, rect.height)}px;background:${t.base}`;
      caret.dataset['name'] = t.name;
      caret.style.setProperty('--c', t.base);
      out.push(caret);
    }
    this.carets.replaceChildren(...out);
  }

  private status(): void {
    const d = this.doc;
    const dead = d.seq.tree.total - 1 - d.length;
    const wait = d.pendingOps;
    this.find('footer').textContent = `${d.length} letters, ${dead} tombstones${wait > 0 ? `, ${wait} waiting for a cause` : ''}`;
  }
}

function spanNode(s: Span): Node {
  let node: Node = document.createTextNode(s.text);
  const wrap = (tag: string): void => {
    const e = document.createElement(tag);
    e.append(node);
    node = e;
  };
  if (s.attrs['italic'] !== undefined) wrap('em');
  if (s.attrs['bold'] !== undefined) wrap('strong');
  if (s.attrs['link'] !== undefined) wrap('u');
  return node;
}
