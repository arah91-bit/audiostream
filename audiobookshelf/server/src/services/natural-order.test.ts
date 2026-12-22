import { describe, expect, it } from 'vitest';
import {
  compareNatural,
  sortChaptersNaturally,
  type Chapter,
} from '@audiostream/shared';

describe('natural numeric ordering comparator', () => {
  it('orders strings with embedded numbers numerically so "2" precedes "10"', () => {
    const titles = ['Book 10', 'Book 2', 'Book 1', 'Book 20', 'Book 3'];
    expect([...titles].sort(compareNatural)).toEqual([
      'Book 1',
      'Book 2',
      'Book 3',
      'Book 10',
      'Book 20',
    ]);

    const chapters = ['Chapter 10: Finale', 'Chapter 2: Start', 'Chapter 1: Intro'];
    expect([...chapters].sort(compareNatural)).toEqual([
      'Chapter 1: Intro',
      'Chapter 2: Start',
      'Chapter 10: Finale',
    ]);

    expect(compareNatural('2', '10')).toBeLessThan(0);
    expect(compareNatural('book 2', 'Book 10')).toBeLessThan(0);
  });

  it('orders chapters by start offset while using natural title ordering for equal start times', () => {
    const timedChapters: Chapter[] = [
      { id: 10, start: 900, end: 1000, title: 'Chapter 10' },
      { id: 0, start: 0, end: 100, title: 'Prologue' },
      { id: 2, start: 200, end: 300, title: 'Chapter 2' },
      { id: 1, start: 100, end: 200, title: 'Chapter 1' },
    ];
    expect(sortChaptersNaturally(timedChapters).map((c) => c.title)).toEqual([
      'Prologue',
      'Chapter 1',
      'Chapter 2',
      'Chapter 10',
    ]);

    const untimedChapters: Chapter[] = [
      { id: 10, start: 0, end: 0, title: 'Chapter 10' },
      { id: 2, start: 0, end: 0, title: 'Chapter 2' },
      { id: 1, start: 0, end: 0, title: 'Chapter 1' },
    ];
    expect(sortChaptersNaturally(untimedChapters).map((c) => c.title)).toEqual([
      'Chapter 1',
      'Chapter 2',
      'Chapter 10',
    ]);
  });
});
