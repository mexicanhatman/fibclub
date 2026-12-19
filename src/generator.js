import { STARTS, ENDS } from './words.js';

/**
 * Produce `n` distinct ridiculous claims.
 * @param {number} n
 * @param {{spicy?: boolean, rng?: () => number, exclude?: Iterable<string>}} [opts]
 */
export function suggest(n = 3, { spicy = true, rng = Math.random, exclude = [] } = {}) {
  const starts = STARTS.filter((x) => spicy || !x.s);
  const ends = ENDS.filter((x) => spicy || !x.s);
  const seen = new Set(exclude);
  const out = [];
  let guard = 0;
  while (out.length < n && guard++ < 1000) {
    const a = starts[Math.floor(rng() * starts.length)].t;
    const b = ends[Math.floor(rng() * ends.length)].t;
    const text = `${a} ${b}.`;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}
