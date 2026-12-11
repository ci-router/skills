import { dirname, join, relative } from 'node:path';

export const dollars = (microUsd) => {
  if (microUsd == null) return 'n/a';
  const value = microUsd / 1_000_000;
  return `$${value.toFixed(value !== 0 && Math.abs(value) < 0.1 ? 4 : 2)}`;
};
export const centsToDollars = (cents) =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
export const sec = (value) => {
  if (value == null) return 'n/a';
  if (value < 90) return `${Math.round(value * 10) / 10}s`;
  return `${Math.floor(value / 60)}m ${String(Math.round(value % 60)).padStart(2, '0')}s`;
};
export const num = (n) => (n == null ? 'n/a' : Number(n).toLocaleString('en-US'));
export const pct = (n) => (n == null ? 'n/a' : `${Math.round(n)}%`);

/** A fixed-width text table. */
export function table(head, rows) {
  const all = [head, ...rows].map((row) => row.map((cell) => String(cell ?? '')));
  const widths = head.map((_, i) => Math.max(...all.map((row) => row[i].length)));
  const line = (row) => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd();
  return [line(all[0]), line(widths.map((w) => '-'.repeat(w))), ...all.slice(1).map(line)].join('\n');
}

/** Replace control characters in text that came from an API or from GitHub before it is printed. */
export const safe = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

export const out = (text = '') => process.stdout.write(`${text}\n`);

/** `node <path>` to a sibling script, relative to the current directory, so a printed command runs as written. */
export const hint = (script) => {
  const path = relative(process.cwd(), join(dirname(process.argv[1] ?? '.'), script)) || script;
  return `node ${path}`;
};
