import { expect, it } from 'vitest';
import { matchesUncreditedListing, type LocalRecording } from './personal-recording.js';

const recording = (title: string, authors: string[]): LocalRecording => ({
  minutes: 70, year: '', abridged: false, graphicAudio: false, metadata: { title, authors, narrators: [], language: 'English' },
});

it('matches a series novel label and subtitle punctuation without accepting another volume', () => {
  const novel = recording('Vanish: A Rizzoli & Isles Novel', ['Tess Gerritsen']);
  expect(matchesUncreditedListing('Vanish by Tess Gerritsen [ENG / MP3]', novel)).toBe(true);
  expect(matchesUncreditedListing('Vanish 2 by Tess Gerritsen [ENG / MP3]', novel)).toBe(false);
  expect(matchesUncreditedListing('Atlantic: Storms & Seas by Simon Winchester [ENG / MP3]',
    recording('Atlantic', ['Simon Winchester']), 'Storms and Seas')).toBe(true);
});

it('requires a matching subtitle and multiple known credits for a partial anthology author list', () => {
  const book = recording('Forward', ['Author One', 'Author Two', 'Author Three']);
  const hit = 'Forward: Stories by Author Three, Author One [ENG / M4B]';
  expect(matchesUncreditedListing(hit, book, 'Stories')).toBe(true);
  expect(matchesUncreditedListing(hit, book, 'Another subtitle')).toBe(false);
  expect(matchesUncreditedListing(hit.replace('Author Three', 'Other Writer'), book, 'Stories')).toBe(false);
});
