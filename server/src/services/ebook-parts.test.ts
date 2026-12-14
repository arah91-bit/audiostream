import { expect, it } from 'vitest';
import type { PlaybackSession } from '@audiostream/shared';
import { audioParts, partParagraphs, sliceRecording } from './ebook-parts.js';

const session = {
  duration: 4000, title: 'Books 1-2',
  chapters: ['Book 1: First', 'Book 1: First: Chapter 1', 'Book 2: Second', 'Book 2: Second: Prologue']
    .map((title,i) => ({ title, start: i * 1000, end: (i+1)*1000, id: i })),
  tracks: [{ startOffset: 0, duration: 4000, ino: 'live-track' }],
} as PlaybackSession;

it('maps books in one audio track without restarting at the beginning of the file', () => {
  const parts = audioParts(session);
  expect(parts).toEqual([{ title: 'First', number: 1, start: 0, end: 2000 },
    { title: 'Second', number: 2, start: 2000, end: 4000 }]);
  const second = sliceRecording(session, parts[1]);
  expect(second.tracks[0]).toMatchObject({ ino: 'live-track', startOffset: -2000 });
  expect(second.duration).toBe(2000);
  expect(second.chapters[0].start).toBe(0);
  expect(session.tracks[0].startOffset).toBe(0);
});

it('accepts numbered works in a collection and declines chapter files and ambiguous titles', () => {
  const many = { ...session, chapters: [], tracks: [session.tracks[0], { ...session.tracks[0], startOffset: 2000 }] };
  expect(audioParts(many, ['01 A Work.m4b','02 Other Work.m4b'])).toHaveLength(2);
  expect(audioParts(many, ['01 Chapter 1.mp3','02 Chapter 2.mp3'])).toEqual([]);
  expect(audioParts({ ...many, title: 'A Novel' }, ['01 Some.m4b','02 Other.m4b'])).toEqual([]);
  expect(audioParts(many, ['01 Same.m4b','02 Same.m4b'])).toEqual([]);
});

it('selects a named part across chapters but excludes its neighbours and rejects duplicate headings', () => {
  const cs = [{ title: 'PART I', paragraphs: ['PART I','THE','VISITORS'] },
    { title: 'Chapter 1', paragraphs: ['story'] }, { title: 'PART II', paragraphs: ['PART II','OTHERS'] }];
  expect(partParagraphs(cs, 'The Visitors')).toEqual(['PART I','THE','VISITORS','story']);
  expect(partParagraphs([...cs,...cs], 'The Visitors')).toBeUndefined();
  expect(partParagraphs(cs, 'Visitors')).toBeUndefined();
});
