export interface Thread { name: string; base: string; dark: string; light: string; ink: string }

/** Four dye-pot colours. `ink` is the variant that is dark enough for text on linen. */
export const THREADS: readonly Thread[] = [
  { name: 'Indigo', base: '#34507f', dark: '#1d3155', light: '#8ba4cc', ink: '#263f6b' },
  { name: 'Madder', base: '#b0402c', dark: '#71231a', light: '#e39a84', ink: '#8f2f20' },
  { name: 'Weld', base: '#d0a126', dark: '#866312', light: '#f1d886', ink: '#735409' },
  { name: 'Walnut', base: '#6b4a34', dark: '#3d281b', light: '#b3937a', ink: '#543826' },
];

export function thread(peer: number): Thread {
  return THREADS[(peer - 1) % THREADS.length];
}
