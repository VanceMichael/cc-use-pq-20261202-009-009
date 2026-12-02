import { createHash } from 'node:crypto';
import { sorted } from './model.js';

export function fingerprint(value: unknown) {
  function canonical(input: unknown): string {
    if (Array.isArray(input)) return '[' + input.map(canonical).join(',') + ']';
    if (input !== null && typeof input === 'object') {
      const items = Object.entries(input).filter(([, value]) => value !== undefined);
      items.sort(([a], [b]) => sorted(a, b));
      return '{' + items.map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}';
    }
    return JSON.stringify(input) ?? 'null';
  }
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function rounded(value: number) { return Number(value.toFixed(4)); }

export function median(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  if (ordered.length % 2) return ordered[middle];
  return (ordered[middle - 1] + ordered[middle]) / 2;
}
