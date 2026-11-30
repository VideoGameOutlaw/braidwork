/** A small property-testing kit: seeded randomness, a history generator's runner, and a shrinker. */
export class Rng {
  private s: number;
  constructor(seed: number) { this.s = (seed ^ 0x9e3779b9) >>> 0; }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number { return Math.floor(this.next() * n); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(xs: readonly T[]): T { return xs[this.int(xs.length)]; }
  shuffle<T>(xs: T[]): T[] {
    for (let i = xs.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [xs[i], xs[j]] = [xs[j], xs[i]];
    }
    return xs;
  }
}

export interface Failure<T> { seed: number; steps: T[]; original: number; error: Error; shrinks: number }

function attempt<T>(run: (steps: readonly T[]) => void, steps: readonly T[]): Error | null {
  try {
    run(steps);
    return null;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

/** Delta debugging over the step list, then per-step simplification, until nothing smaller still fails. */
export function shrink<T>(
  run: (steps: readonly T[]) => void, start: readonly T[], simplify: (step: T) => T[],
): { steps: T[]; shrinks: number; error: Error } {
  let steps = [...start];
  let error = attempt(run, steps) ?? new Error('does not fail');
  let shrinks = 0;
  const accept = (next: T[]): boolean => {
    const e = attempt(run, next);
    if (e === null) return false;
    steps = next;
    error = e;
    shrinks++;
    return true;
  };
  for (let progress = true; progress;) {
    progress = false;
    for (let size = Math.ceil(steps.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
      for (let i = 0; i < steps.length;) {
        if (accept([...steps.slice(0, i), ...steps.slice(i + size)])) progress = true;
        else i += size;
      }
    }
    for (let i = 0; i < steps.length; i++) {
      for (const simpler of simplify(steps[i])) {
        if (accept([...steps.slice(0, i), simpler, ...steps.slice(i + 1)])) { progress = true; break; }
      }
    }
  }
  return { steps, shrinks, error };
}

export function forAll<T>(opts: {
  runs: number; seed: number; generate: (rng: Rng) => T[]; run: (steps: readonly T[]) => void; simplify: (step: T) => T[];
}): Failure<T> | null {
  for (let i = 0; i < opts.runs; i++) {
    const seed = opts.seed + i;
    const steps = opts.generate(new Rng(seed));
    if (attempt(opts.run, steps) === null) continue;
    const s = shrink(opts.run, steps, opts.simplify);
    return { seed, original: steps.length, ...s };
  }
  return null;
}

export function report<T>(f: Failure<T>): string {
  return `seed ${f.seed}, shrunk ${f.original} -> ${f.steps.length} steps\n${f.steps.map((s) => JSON.stringify(s)).join('\n')}\n${f.error.stack ?? ''}`;
}
