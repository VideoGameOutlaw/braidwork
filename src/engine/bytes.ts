/** Varint byte streams and run-length encoded columns. */
export class ByteWriter {
  private buf = new Uint8Array(256);
  private n = 0;

  byte(v: number): void {
    if (this.n === this.buf.length) this.grow(1);
    this.buf[this.n++] = v;
  }

  private grow(extra: number): void {
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.n + extra));
    next.set(this.buf);
    this.buf = next;
  }

  /** Unsigned LEB128, safe up to 2^53. */
  uint(v: number): void {
    let x = v;
    while (x >= 128) {
      this.byte((x % 128) | 128);
      x = Math.floor(x / 128);
    }
    this.byte(x);
  }

  /** Zigzag signed varint. */
  int(v: number): void {
    this.uint(v < 0 ? -v * 2 - 1 : v * 2);
  }

  bytes(b: Uint8Array): void {
    if (this.n + b.length > this.buf.length) this.grow(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }

  /** Length-prefixed UTF-16 code units as varints. Lone surrogates survive, unlike with UTF-8. */
  text(s: string): void {
    this.uint(s.length);
    for (let i = 0; i < s.length; i++) this.uint(s.charCodeAt(i));
  }

  done(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

export class ByteReader {
  private at = 0;
  private readonly buf: Uint8Array;

  constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  get remaining(): number { return this.buf.length - this.at; }

  byte(): number {
    if (this.at >= this.buf.length) throw new Error('truncated data');
    return this.buf[this.at++];
  }

  uint(): number {
    let v = 0;
    let scale = 1;
    for (;;) {
      const b = this.byte();
      v += (b & 127) * scale;
      if (b < 128) break;
      scale *= 128;
      if (scale > 2 ** 53) throw new Error('varint too long');
    }
    if (v > Number.MAX_SAFE_INTEGER) throw new Error('varint out of range');
    return v;
  }

  int(): number {
    const v = this.uint();
    return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
  }

  bytes(n: number): Uint8Array {
    if (n > this.remaining) throw new Error('truncated data');
    const out = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  text(): string {
    const n = this.uint();
    if (n > this.remaining) throw new Error('truncated data');
    const parts: string[] = [];
    let units: number[] = [];
    for (let i = 0; i < n; i++) {
      const unit = this.uint();
      if (unit > 0xffff) throw new Error('corrupt text');
      units.push(unit);
      if (units.length === 4096) { parts.push(String.fromCharCode(...units)); units = []; }
    }
    parts.push(String.fromCharCode(...units));
    return parts.join('');
  }
}

/**
 * A column of signed integers. A header h > 0 means "the next value repeats h times" and h < 0 means
 * "-h literal values follow".
 */
export class Column {
  private values: number[] = [];

  push(v: number): void { this.values.push(v); }

  write(out: ByteWriter): void {
    const v = this.values;
    const body = new ByteWriter();
    for (let i = 0; i < v.length;) {
      let run = 1;
      while (i + run < v.length && v[i + run] === v[i]) run++;
      if (run >= 2) {
        body.int(run);
        body.int(v[i]);
        i += run;
        continue;
      }
      let j = i + 1;
      while (j < v.length && !(j + 1 < v.length && v[j] === v[j + 1])) j++;
      body.int(i - j);
      for (; i < j; i++) body.int(v[i]);
    }
    const bytes = body.done();
    out.uint(bytes.length);
    out.bytes(bytes);
  }
}

export class ColumnReader {
  private readonly src: ByteReader;
  private repeat = 0;
  private literal = 0;
  private value = 0;

  constructor(from: ByteReader) {
    this.src = new ByteReader(from.bytes(from.uint()));
  }

  next(): number {
    if (this.repeat > 0) { this.repeat--; return this.value; }
    if (this.literal > 0) { this.literal--; return this.src.int(); }
    const h = this.src.int();
    if (h > 0) { this.repeat = h - 1; this.value = this.src.int(); return this.value; }
    if (h === 0) throw new Error('corrupt column');
    this.literal = -h - 1;
    return this.src.int();
  }

  /** Every value must have been used. */
  end(): void {
    if (this.repeat !== 0 || this.literal !== 0 || this.src.remaining !== 0) throw new Error('trailing column data');
  }
}

/** 32-bit FNV-1a. Guards against truncation and bit rot, not against attackers. */
export function checksum(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
  return h >>> 0;
}
