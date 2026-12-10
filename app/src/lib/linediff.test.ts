import { describe, expect, test } from 'bun:test';
import { hunks, lineDiff } from './linediff';

const l = (s: string) => ({ op: s[0], text: s.slice(1) });

describe('lineDiff', () => {
  test('marks the changed line', () => {
    expect(lineDiff('a\nb\nc', 'a\nx\nc')).toEqual([' a', '-b', '+x', ' c'].map(l));
  });
  test('identical input has only context lines', () => {
    expect(lineDiff('a\nb', 'a\nb').every((d) => d.op === ' ')).toBe(true);
  });
  test('empty before has only additions', () => {
    expect(lineDiff('', 'a\nb')).toEqual(['+a', '+b'].map(l));
  });
  test('huge input falls back to all removed, then all added', () => {
    const big = Array.from({ length: 2001 }, (_, i) => `l${i}`).join('\n');
    const d = lineDiff(big, 'x');
    expect(d.length).toBe(2002);
    expect(d[0].op).toBe('-');
    expect(d[2001]).toEqual({ op: '+', text: 'x' });
  });
});

describe('hunks', () => {
  test('collapses far context on both sides of a change', () => {
    const before = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l5', 'X');
    const h = hunks(lineDiff(before, after), 2);
    expect(h[0]).toEqual({ op: '…', skipped: 3 });
    expect(h.at(-1)).toEqual({ op: '…', skipped: 2 });
    expect(h.filter((d) => d.op !== '…').length).toBe(6);
  });
  test('no change shows nothing', () => {
    expect(hunks(lineDiff('a\nb', 'a\nb'), 2)).toEqual([]);
  });
});
