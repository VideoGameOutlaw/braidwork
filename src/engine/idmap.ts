import type { Block } from './block.ts';

const CHUNK = 256;

/** One peer's blocks ordered by counter, kept in bounded chunks. Lookups are two binary searches. */
class PeerIndex {
  chunks: Block[][] = [];

  private chunkOf(ctr: number): number {
    let lo = 0;
    let hi = this.chunks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.chunks[mid][0].ctr <= ctr) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private slot(chunk: Block[], ctr: number): number {
    let lo = 0;
    let hi = chunk.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (chunk[mid].ctr <= ctr) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  find(ctr: number): Block | null {
    if (this.chunks.length === 0) return null;
    const chunk = this.chunks[this.chunkOf(ctr)];
    const i = this.slot(chunk, ctr);
    if (i < 0) return null;
    const b = chunk[i];
    return ctr < b.ctr + b.len ? b : null;
  }

  /** The first block that ends after ctr. */
  seek(ctr: number): Block | null {
    if (this.chunks.length === 0) return null;
    const c = this.chunkOf(ctr);
    const chunk = this.chunks[c];
    const i = this.slot(chunk, ctr);
    if (i >= 0 && ctr < chunk[i].ctr + chunk[i].len) return chunk[i];
    return chunk[i + 1] ?? this.chunks[c + 1]?.[0] ?? null;
  }

  add(block: Block): void {
    if (this.chunks.length === 0) {
      this.chunks.push([block]);
      return;
    }
    const c = this.chunkOf(block.ctr);
    const chunk = this.chunks[c];
    chunk.splice(this.slot(chunk, block.ctr) + 1, 0, block);
    if (chunk.length > CHUNK) this.chunks.splice(c + 1, 0, chunk.splice(CHUNK >> 1));
  }

  remove(block: Block): void {
    const c = this.chunkOf(block.ctr);
    const chunk = this.chunks[c];
    const i = this.slot(chunk, block.ctr);
    if (chunk[i] !== block) throw new Error('block is not indexed');
    chunk.splice(i, 1);
    if (chunk.length === 0) this.chunks.splice(c, 1);
  }
}

export class IdMap {
  private peers = new Map<number, PeerIndex>();

  find(peer: number, ctr: number): Block | null {
    return this.peers.get(peer)?.find(ctr) ?? null;
  }

  seek(peer: number, ctr: number): Block | null {
    return this.peers.get(peer)?.seek(ctr) ?? null;
  }

  add(block: Block): void {
    let index = this.peers.get(block.peer);
    if (index === undefined) {
      index = new PeerIndex();
      this.peers.set(block.peer, index);
    }
    index.add(block);
  }

  remove(block: Block): void {
    this.peers.get(block.peer)?.remove(block);
  }
}
