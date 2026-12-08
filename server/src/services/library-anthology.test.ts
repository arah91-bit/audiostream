import { expect, it, vi } from 'vitest';
import { AbsClient } from '../clients/abs.js';
import { spokarrDiscoveryCandidates } from './catalog.js';
import { libraryAnthology } from './library-anthology.js';

it('requires each catalog entry and keeps the printed contents order', async () => {
  const candidate = spokarrDiscoveryCandidates([{
    asin: 'B000000001', title: 'Collected stories', authors: ['A Writer', 'B Writer'],
    narrators: ['A Reader', 'B Reader'], language: 'en', minutes: 10,
  }])[0];
  candidate.book.summary = 'Z by A Writer, read by A Reader\nA by B Writer, read by B Reader';
  const abs = new AbsClient('http://example.invalid', 'lib');
  const find = vi.spyOn(abs, 'findItemByAsinOrTitle').mockImplementation(async (_token, _asin, title) => title);
  vi.spyOn(abs, 'getAudioManifest').mockImplementation(async (_token, id) => ({
    id, libraryId: 'lib', path: '/library', trackPaths: [id + '.m4b'], trackSizes: [128], language: 'en',
    asin: null, narrators: [], session: {
      title: id, authors: [id === 'Z' ? 'A Writer' : 'B Writer'], duration: 300,
      tracks: [{ ino: id, duration: 300, startOffset: 0, index: 1, mimeType: 'audio/mp4', streamUrl: '' }],
      chapters: [], sessionId: id, libraryItemId: id, authorName: '', narratorName: null, seriesName: null,
      series: [], coverUrl: '', currentTime: 0,
    },
  }));
  const assemble = () => libraryAnthology(abs, 'lib', 'listener-token', candidate, new AbortController().signal);
  expect((await assemble())?.files.map(file => file.workTitle)).toEqual(['Z', 'A']);
  find.mockResolvedValueOnce('Z').mockResolvedValueOnce(null);
  expect(await assemble()).toBeNull();
});
