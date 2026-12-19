import { describe, it, expect } from 'vitest';
import { suggest } from '../src/generator.js';
import { STARTS, ENDS } from '../src/words.js';
import { decodeAvatar, parseJpegSize } from '../src/jpeg.js';
import { fakeJpeg, fakeJpegUrl } from './helpers.js';

describe('word lists', () => {
  it('has at least 100 starts and 100 ends, no duplicates', () => {
    expect(STARTS.length).toBeGreaterThanOrEqual(100);
    expect(ENDS.length).toBeGreaterThanOrEqual(100);
    expect(new Set(STARTS.map((s) => s.t)).size).toBe(STARTS.length);
    expect(new Set(ENDS.map((s) => s.t)).size).toBe(ENDS.length);
  });
  it('has a decent spicy / mild split', () => {
    expect(STARTS.filter((s) => !s.s).length).toBeGreaterThan(60);
    expect(ENDS.filter((s) => !s.s).length).toBeGreaterThan(60);
  });
});

describe('suggest()', () => {
  it('returns n distinct sentences', () => {
    const out = suggest(3);
    expect(out).toHaveLength(3);
    expect(new Set(out).size).toBe(3);
    for (const s of out) expect(s).toMatch(/^I .+\.$/);
  });
  it('excludes mild-only when spicy is off', () => {
    const spicyStarts = STARTS.filter((s) => s.s).map((s) => s.t);
    const spicyEnds = ENDS.filter((s) => s.s).map((s) => s.t);
    for (let i = 0; i < 300; i++) {
      for (const text of suggest(3, { spicy: false })) {
        expect(spicyStarts.some((x) => text.startsWith(x))).toBe(false);
        expect(spicyEnds.some((x) => text.includes(x))).toBe(false);
      }
    }
  });
  it('honours exclusions', () => {
    const first = suggest(1)[0];
    for (let i = 0; i < 100; i++) expect(suggest(1, { exclude: [first] })[0]).not.toBe(first);
  });
});

describe('avatar validation', () => {
  it('reads dimensions', () => {
    expect(parseJpegSize(fakeJpeg(128, 128))).toEqual({ width: 128, height: 128 });
  });
  it('accepts a small 128x128 jpeg', () => {
    expect(decodeAvatar(fakeJpegUrl())).toBeInstanceOf(Buffer);
  });
  it('rejects non-jpeg, wrong mime, giant dims, big files, garbage', () => {
    expect(decodeAvatar('data:image/png;base64,AAAA')).toBeNull();
    expect(decodeAvatar('data:image/jpeg;base64,AAAA')).toBeNull();
    expect(decodeAvatar(fakeJpegUrl(2000, 2000))).toBeNull();
    expect(decodeAvatar(fakeJpegUrl(128, 128, 60_000))).toBeNull();
    expect(decodeAvatar(null)).toBeNull();
    expect(decodeAvatar('<script>')).toBeNull();
  });
});
