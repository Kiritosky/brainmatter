export type DiffLine = { op: ' ' | '+' | '-'; text: string };

const MAX_LINES = 2000;

/** A final newline ends the last line; it does not start another. */
const lines = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

/** Line by line, by the longest common subsequence. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = lines(before);
  const b = lines(after);
  // shortcut: the table is quadratic, so bigger texts show as fully replaced.
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    return [...a.map((text) => ({ op: '-' as const, text })), ...b.map((text) => ({ op: '+' as const, text }))];
  }
  const w = b.length + 1;
  const lcs = new Uint16Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) out.push({ op: ' ', text: a[i++] }), j++;
    else if (i < a.length && (j === b.length || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) out.push({ op: '-', text: a[i++] });
    else out.push({ op: '+', text: b[j++] });
  }
  return out;
}

/** Changes with `context` lines around them; longer stretches of unchanged lines become one `…` row. */
export function hunks(lines: DiffLine[], context = 2): (DiffLine | { op: '…'; skipped: number })[] {
  const near = lines.map(() => false);
  lines.forEach((d, k) => {
    if (d.op !== ' ') for (let i = Math.max(0, k - context); i <= Math.min(lines.length - 1, k + context); i++) near[i] = true;
  });
  const out: (DiffLine | { op: '…'; skipped: number })[] = [];
  let skipped = 0;
  lines.forEach((d, i) => {
    if (near[i]) {
      if (skipped) out.push({ op: '…', skipped });
      skipped = 0;
      out.push(d);
    } else skipped++;
  });
  if (skipped && out.length) out.push({ op: '…', skipped });
  return out;
}

/** Files added (+), removed (-) and changed (~, same path, other content), by path and blob. */
export function fileChanges(before: { filename: string; blob_id: string }[], after: { filename: string; blob_id: string }[]) {
  const was = new Map(before.map((f) => [f.filename, f.blob_id]));
  const now = new Map(after.map((f) => [f.filename, f.blob_id]));
  return [
    ...[...now].filter(([p]) => !was.has(p)).map(([path]) => ({ op: '+' as const, path })),
    ...[...was].filter(([p]) => !now.has(p)).map(([path]) => ({ op: '-' as const, path })),
    ...[...now].filter(([p, b]) => was.has(p) && was.get(p) !== b).map(([path]) => ({ op: '~' as const, path })),
  ];
}
