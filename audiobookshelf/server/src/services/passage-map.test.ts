import { expect, it } from 'vitest';
import { passageCandidates, project, refineAudioTime } from './passage-map.js';

it('projects in both directions, including an explicit rewind', () => {
  const anchors = [{ time: 0, word: 0 }, { time: 20, word: 45 }, { time: 60, word: 205 }];
  expect(project(anchors, 40, 'time')).toBe(125);
  expect(project(anchors, 125, 'word')).toBe(40);
  expect(project(anchors, 9, 'word')).toBe(4);
});

it('uses agreeing transcript phrases to locate a passage despite a spelling error', () => {
  const words = 'A few unrelated opening words. In the early morning the village baker placed several warm loaves by the window and opened the shop. Later the village baker waited by the door.'.split(' ');
  const transcript = 'In the early morning the village baker placed several warm loafs by the window and opened the shop.';
  expect(passageCandidates(words, transcript)[0]?.word).toBe(5);
  expect(passageCandidates(words, 'the village')).toEqual([]);
});

const recording = [
  {time: 0, word: 0}, {time: 1000, word: 2000},
  {time: 5000, word: 10000}, {time: 6000, word: 12000},
];

it('confirms a large text-to-audio correction with another spoken passage before seeking', async () => {
  const initial = { time: 2998.5, word: 6429 };
  const probes: number[] = [];
  const corrected = await refineAudioTime(recording, 6000, initial, async time => {
    probes.push(time);
    return {time: time - 1.5, word: 5991};
  });
  expect(probes).toEqual([2784]);
  expect(corrected).toBe(2787);
});

it('retains the saved projection on inconclusive or contradictory evidence', async () => {
  const initial = { time: 2998.5, word: 6429 };
  expect(await refineAudioTime(recording, 6000, initial)).toBeUndefined();
  for (const second of [null, {time: 2782.5, word: 5000}, {time: 2782.5, word: 6300}]) {
    expect(await refineAudioTime(recording, 6000, initial, async () => second)).toBeUndefined();
  }
  const fail = async () => { throw Error('should not sample'); };
  expect(await refineAudioTime(recording, 6000, {time: 2998.5, word: 6137}, fail)).toBe(2930);
  expect(await refineAudioTime(recording, 6000, {time: 2998.5, word: 10873}, fail)).toBeUndefined();
  expect(await refineAudioTime(recording, 6000, {time: 2998.5, word: 9142}, fail)).toBeUndefined();
});

const outOfOrder = [
  { time: 10, word: 1020, segment: 1 }, { time: 70, word: 1140, segment: 1 }, { time: 130, word: 1260, segment: 1 },
  { time: 200, word: 50, segment: 2 }, { time: 260, word: 170, segment: 2 }, { time: 320, word: 290, segment: 2 },
];

it('never interpolates across a break, a backward span, or ambiguous repeated words', () => {
  expect(project(outOfOrder, 240, 'time')).toBe(130);
  expect(project(outOfOrder, 160, 'time')).toBeNull();
  expect(project(outOfOrder, 800, 'word')).toBeNull();
  expect(project(outOfOrder.map(({word, time}) => ({ word, time })), 120, 'time')).toBeNull();
  const ambiguous = outOfOrder.map(a => a.segment === 2 ? { ...a, word: a.word + 1000 } : a);
  expect(project(ambiguous, 1200, 'word')).toBeNull();
  expect(project(ambiguous, 110, 'time')).toBeNull();
});

it('keeps fine text-to-audio corrections inside their confirmed segment', async () => {
  expect(await refineAudioTime(outOfOrder, 170, { time: 259, word: 178 })).toBe(255);
  expect(await refineAudioTime(outOfOrder, 170, { time: 259, word: 1140 })).toBeUndefined();
  expect(await refineAudioTime(outOfOrder, 51, { time: 200, word: 90 })).toBeUndefined();
  expect(await refineAudioTime(outOfOrder, 500, { time: 259, word: 178 })).toBeUndefined();
});
