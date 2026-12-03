import { describe, expect, it } from 'vitest';
import type { AudioTrack, Chapter } from '@audiostream/shared';
import { groupChaptersByPart } from './chapters';

function ch(id: number, start: number, end: number, title: string): Chapter {
  return { id, start, end, title };
}

function track(index: number, startOffset: number, duration: number): AudioTrack {
  return {
    index,
    ino: `ino-${index}`,
    startOffset,
    duration,
    mimeType: 'audio/mp4',
    streamUrl: `/api/player/stream/item-1/ino-${index}`,
  };
}

describe('groupChaptersByPart', () => {
  it('returns an empty array when there are no chapters', () => {
    expect(groupChaptersByPart([])).toEqual([]);
  });

  it('keeps single-part books in one unlabelled group with chapter durations', () => {
    const groups = groupChaptersByPart([
      ch(0, 0, 45, 'Opening Credits'),
      ch(1, 45, 1245, 'Chapter 1'),
      ch(2, 1245, 2445, 'Chapter 2'),
    ]);

    expect(groups).toEqual([
      {
        partNumber: null,
        partLabel: null,
        chapters: [
          { chapter: ch(0, 0, 45, 'Opening Credits'), duration: 45 },
          { chapter: ch(1, 45, 1245, 'Chapter 1'), duration: 1200 },
          { chapter: ch(2, 1245, 2445, 'Chapter 2'), duration: 1200 },
        ],
      },
    ]);
  });

  it('groups chapters by explicit Part markers (numeric, Roman, and sticky headers)', () => {
    const groups = groupChaptersByPart([
      ch(0, 0, 30, 'Opening Credits'),
      ch(1, 30, 630, 'Part I: The Beginning'),
      ch(2, 630, 1230, 'Chapter 1: Shadows'),
      ch(3, 1230, 2000, 'Part II - The Reckoning'),
      ch(4, 2000, 2600, 'Chapter 2: Light'),
    ]);

    expect(groups.map((g) => g.partLabel)).toEqual([null, 'Part 1', 'Part 2']);
    expect(groups[0].chapters.map((c) => c.chapter.title)).toEqual(['Opening Credits']);
    expect(groups[1].chapters.map((c) => c.chapter.title)).toEqual([
      'Part I: The Beginning',
      'Chapter 1: Shadows',
    ]);
    expect(groups[2].chapters.map((c) => c.chapter.title)).toEqual([
      'Part II - The Reckoning',
      'Chapter 2: Light',
    ]);
    expect(groups[1].chapters[0].duration).toBe(600);
  });

  it('groups chapters by multi-part audio tracks when partCount matches tracks', () => {
    const groups = groupChaptersByPart(
      [
        ch(0, 0, 1200, 'Prologue'),
        ch(1, 1200, 2400, 'Into the Storm'),
        ch(2, 2400, 3600, 'The Highstorm'),
        ch(3, 3600, 4800, 'Epilogue'),
      ],
      {
        partCount: 2,
        tracks: [track(0, 0, 2400), track(1, 2400, 2400)],
      }
    );

    expect(groups.map((g) => g.partLabel)).toEqual(['Part 1', 'Part 2']);
    expect(groups[0].chapters.map((c) => c.chapter.title)).toEqual([
      'Prologue',
      'Into the Storm',
    ]);
    expect(groups[1].chapters.map((c) => c.chapter.title)).toEqual([
      'The Highstorm',
      'Epilogue',
    ]);
  });

  it('groups chapters by numbering resets for multi-part editions without tracks or Part prefixes', () => {
    const groups = groupChaptersByPart(
      [
        ch(0, 0, 900, 'Chapter 1'),
        ch(1, 900, 1800, 'Chapter 2'),
        ch(2, 1800, 2700, 'Chapter 1'),
        ch(3, 2700, 3600, 'Chapter 2'),
      ],
      { partCount: 2 }
    );

    expect(groups.map((g) => g.partLabel)).toEqual(['Part 1', 'Part 2']);
    expect(groups[0].chapters).toHaveLength(2);
    expect(groups[1].chapters).toHaveLength(2);
  });
});
