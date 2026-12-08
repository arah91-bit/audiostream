import { expect, it, vi } from 'vitest';
import { collectReleaseResults } from './collect-release-results.js';

it('starts the collection window on the first match and ignores a late result', async () => {
  vi.useFakeTimers();
  try {
    let match!: (rows: string[]) => void;
    let late!: (rows: string[]) => void;
    const results = collectReleaseResults([Promise.resolve([]), new Promise<string[]>(r => { match=r; }),
      new Promise<string[]>(r => { late=r; })]);
    await vi.advanceTimersByTimeAsync(8000);
    match(['first']);
    await vi.advanceTimersByTimeAsync(2000);
    const { choices } = await results;
    late(['late']);
    await Promise.resolve();
    expect(choices).toEqual(['first']);
  } finally { vi.useRealTimers(); }
});
