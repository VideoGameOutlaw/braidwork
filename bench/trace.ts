import { Rng } from '../tests/prop.ts';

export type Key = { at: number; ins: string } | { at: number; del: number };

/**
 * A synthetic typing trace. It is generated, not recorded: bursts of forward typing, short backspace runs,
 * cursor jumps that are mostly local, and a few larger cuts. One entry is one keystroke.
 */
export function trace(keystrokes: number, seed: number): Key[] {
  const rng = new Rng(seed);
  const out: Key[] = [];
  let len = 0;
  let caret = 0;
  let burst = 0;
  while (out.length < keystrokes) {
    if (burst === 0) {
      burst = 4 + rng.int(60);
      const r = rng.next();
      if (r < 0.55) caret = Math.max(0, Math.min(len, caret + rng.int(400) - 200));
      else if (r < 0.70) caret = rng.int(len + 1);
      else if (r < 0.85) caret = len;
    }
    burst--;
    const r = rng.next();
    if (r < 0.16 && caret > 0) {
      for (let k = 1 + rng.int(5); k > 0 && caret > 0 && out.length < keystrokes; k--) {
        caret--;
        len--;
        out.push({ at: caret, del: 1 });
      }
    } else if (r < 0.163 && len - caret > 40) {
      const n = 5 + rng.int(30);
      out.push({ at: caret, del: n });
      len -= n;
    } else {
      out.push({ at: caret, ins: rng.chance(0.17) ? ' ' : String.fromCharCode(97 + rng.int(26)) });
      caret++;
      len++;
    }
  }
  return out;
}
