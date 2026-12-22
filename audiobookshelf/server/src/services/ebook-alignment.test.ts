import { hash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AbsClient } from '../clients/abs.js';
import { verifyAlignment, verifyStory } from './ebook-alignment.js';
import { validateEbook, type EbookFile } from './ebook-files.js';
import { refinePassage } from './passage-inference.js';

vi.mock('./passage-inference.js', () => ({ refinePassage: vi.fn() }));

const abs = {} as AbsClient;
const settings = { absApiKey: 'fake', speechUrl: 'http://speech.test' };
const manifest = { session: { duration: 1000 } } as Awaited<ReturnType<AbsClient['getAudioManifest']>>;
const file: EbookFile = {
  format: 'epub', revision: 'v1', bytes: Buffer.alloc(0),
  chapters: [{ title: 'One', paragraphs: ['first ' + 'word '.repeat(999)] },
    { title: 'Two', paragraphs: ['word '.repeat(1000) + 'last'] }],
};
const refine = vi.mocked(refinePassage);
const point = (time: number, word = Math.round(time * 2)) => ({ time: time - 1.5, word, accuracy: 'speech' as const });
const run = () => verifyAlignment(abs, settings, manifest, file);
beforeEach(() => {
  refine.mockReset();
  refine.mockImplementation(async (_abs, _token, _session, time) => point(time));
});

it('returns only interior transcript anchors and uses reader word positions', async () => {
  const anchors = await run();
  expect(anchors).toHaveLength(5);
  expect(anchors[0]).toEqual({ time: 118.5, word: 240 });
  expect(anchors.at(-1)).toEqual({ time: 878.5, word: 1760 });
  const words = refine.mock.calls[0][4];
  expect(words.length).toBe(2001);
  expect(words[0]).toBe('first');
  expect(words[2000]).toBe('last');
  expect(refine).toHaveBeenCalledTimes(5);
});

it('resamples missed clips, errors and distant false positives instead of guessing', async () => {
  refine.mockResolvedValueOnce(null).mockResolvedValueOnce(point(165))
    .mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(point(355))
    .mockResolvedValueOnce(point(500, 1700));
  const anchors = await run();
  expect(anchors).toHaveLength(5);
  expect(anchors.map(p => p.word)).toEqual([330, 710, 910, 1380, 1760]);
  expect(refine).toHaveBeenCalledTimes(8);
});

it('keeps three independent matches widely spread over both assets', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) =>
    time < 200 || Math.abs(time - 500) < 20 || time > 800 ? point(time) : null);
  expect((await run()).map(p => p.word)).toEqual([240, 1000, 1760]);
});

it('omits an inconsistent passage even when it is within the search window', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) => time === 500 ? point(time, 1250) : point(time));
  expect((await run()).map(p => p.word)).toEqual([240, 620, 1380, 1760]);
});

it('declines clustered or repeated evidence and out-of-bounds positions', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) => time < 600 ? point(time) : null);
  expect(await run()).toEqual([]);
  refine.mockImplementation(async (_a, _t, _s, time) => point(time, 1000));
  expect(await run()).toEqual([]);
  refine.mockImplementation(async (_a, _t, _s, time) => point(time, NaN));
  expect(await run()).toEqual([]);
});

it('rejects unusable input before sampling and reports repeated service failures', async () => {
  expect(await verifyAlignment(abs, settings, manifest, { ...file, format: 'pdf' })).toEqual([]);
  expect(await verifyAlignment(abs, settings, manifest, { ...file, chapters: [] })).toEqual([]);
  expect(refine).not.toHaveBeenCalled();
  refine.mockRejectedValue(new Error('offline'));
  await expect(run()).rejects.toThrow('Repeated audio or speech service failures');
});

const heading = 'Café & <Tea>';
const sample = ['A & B — “test” 🎧', '<script>forbidden()</script>', 'word '.repeat(1990).trim()];
const selected = { title: heading, paragraphs: sample };
const collection: EbookFile = {
  ...file, language: 'en', publicationTitle: 'Collection',
  chapters: [{ title: 'Other', paragraphs: ['outside'] }, selected, { title: 'Last', paragraphs: ['elsewhere'] }],
};
const story = (source = collection, title = 'CAFE TEA') => verifyStory(abs, settings, manifest, source, title);

it('packages only the exact story using escaped, unaltered paragraphs and reader-compatible anchors', async () => {
  const result = await story();
  expect(result?.anchors).toHaveLength(5);
  const derived = result!.file;
  expect(derived.publicationTitle).toBe(heading);
  expect(derived.language).toBe('en');
  expect(derived.revision).not.toBe(collection.revision);
  expect(derived.revision).toBe(hash('sha256', derived.bytes));
  expect(derived.chapters).toHaveLength(1);
  expect(derived.chapters[0].epub?.label).toBe(heading);
  expect(derived.chapters[0].paragraphs).toEqual(sample);
  expect(derived.bytes.includes('<script>')).toBe(false);
  expect(derived.bytes.includes('outside')).toBe(false);
  expect(await validateEbook(derived.bytes)).toEqual(derived);
  expect(refine.mock.calls[0][4]).toEqual(sample.join(' ').split(' '));
  expect(collection.chapters[1]).toBe(selected);
});

it('derives stable revisions and differentiates both title and paragraph changes', async () => {
  const first = await story();
  expect((await story())?.file.revision).toBe(first?.file.revision);
  const retitled = await story({ ...collection, chapters: [{ ...selected, title: 'Second' }] }, 'Second');
  const changed = await story({ ...collection, chapters: [{ ...selected, paragraphs: [...sample, 'more'] }] });
  expect(new Set([first!.file.revision, retitled!.file.revision, changed!.file.revision]).size).toBe(3);
});

it('accepts contiguous exact navigation labels, rejecting separated duplicate titles', async () => {
  const epub = { label: heading, path: '1.xhtml', anchors: [], links: [], images: [] };
  const one = { title: 'I', paragraphs: sample.slice(0, 2), epub };
  const two = { title: 'II', paragraphs: sample.slice(2), epub: { ...epub, path: '2.xhtml' } };
  const result = await story({ ...collection, chapters: [one, two] });
  expect(result?.file.chapters[0].paragraphs).toEqual(sample);
  refine.mockClear();
  expect(await story({ ...collection, chapters: [one, collection.chapters[0], two] })).toBeUndefined();
  expect(refine).not.toHaveBeenCalled();
});

it('does not infer story boundaries from partial matches, body text or a collection title', async () => {
  for (const title of ['Café', 'Collection', 'A & B — “test” 🎧', '', '...']) {
    expect(await story(collection, title)).toBeUndefined();
  }
  expect(await story({ ...collection, format: 'pdf' })).toBeUndefined();
  expect(await story({ ...collection, chapters: [{ title: heading, paragraphs: ['small'] }] })).toBeUndefined();
  expect(await story({ ...collection, chapters: [{ title: heading, paragraphs: [...sample, '\u0000'] }] })).toBeUndefined();
  expect(refine).not.toHaveBeenCalled();
});

it('requires independent speech evidence over the selected section and respects shutdown', async () => {
  refine.mockImplementation(async (_a, _t, _s, time) => time < 200 || time > 800 ? point(time) : null);
  expect(await story()).toBeUndefined();
  expect(refine).toHaveBeenCalled();
  refine.mockClear();
  await expect(verifyStory(abs, settings, manifest, collection, heading, AbortSignal.abort())).rejects.toThrow();
  expect(refine).not.toHaveBeenCalled();
  refine.mockRejectedValue(new Error('offline'));
  await expect(story()).rejects.toThrow('Repeated audio or speech service failures');
});

it('requires five coherent speech hits for a partial reading and keeps the endpoints within the narrated text', async () => {
  const { withAudioEndpoints } = await import('./passage-map.js');
  refine.mockImplementation(async (_a, _t, _s, time) => point(time, Math.round(60 + time)));
  const anchors = await run();
  expect(anchors).toHaveLength(5);
  const bounded = withAudioEndpoints(anchors,1000,2000);
  expect(bounded.at(-1)?.word).toBeCloseTo(1062,0);
  expect(bounded[0].word).toBeCloseTo(62,0);
  refine.mockImplementation(async (_a,_t,_s,time) => point(time, time > 600 && time < 800 ? 900 : Math.round(60+time)));
  expect(await run()).toEqual([]);
});

it('avoids transcribing an entire omnibus against a short recording', async () => {
  const giant = { ...file, chapters: [{title:'Omnibus',paragraphs:['word '.repeat(30000)]}] };
  expect(await verifyAlignment(abs, settings, manifest, giant)).toEqual([]);
  expect(refine).not.toHaveBeenCalled();
});
