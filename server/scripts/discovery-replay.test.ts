import { expect, it } from 'vitest';
import { replayWindow } from './discovery-replay.js';

const day = 86_400_000;
const book = (id: string, title: string, genre: string, at = 0) =>
  ({ id, metadata: { title, genres: [genre] }, at });
const fleet = book('seed', 'Engaging the Enemy', 'Fleet Battles');
const romance = book('rose', 'First Bloom', 'Romance');
const rose = book('love', 'Engaging Hearts', 'Romance');
const target = book('target', 'Victory at Dawn', 'Fleet Battles');
const late = book('late', 'A Distant Fleet', 'Fleet Battles', 2 * day);
const listen = (item: typeof fleet, start: number, seconds: number, duration = 0) => ({
  ...item, listener: 'fixture', start, at: start + seconds * 1000, seconds, duration,
});

it('replays the next sustained new work against only the catalog and profile visible at the cutoff', async () => {
  const history = [listen(romance, 0, 2400), listen(fleet, day / 2, 3600),
    listen(rose, day + 100, 120), listen(target, day * 2, 600, 2400)];
  const result = await replayWindow(history, [fleet, romance, rose, target, late], day);
  expect(result?.target).toBe('::victoryatdawn');
  expect(result?.title).toEqual(['::engaginghearts']);
  expect(result?.forYou).toEqual(['::victoryatdawn', '::engaginghearts']);
  expect(result?.available).toBe(true);
});

it('counts a previously unseen catalog work as a miss and excludes a split overlapping sample', async () => {
  const unknown = book('unknown', 'New Arrival', 'Fleet Battles', 2 * day);
  const history = [listen(fleet, 0, 3600), listen(rose, day + 1, 700),
    listen(rose, day + 2, 700), listen(unknown, 2 * day, 1200)];
  const result = await replayWindow(history, [fleet, rose, unknown], day);
  expect(result?.available).toBe(false);
  expect(result?.target).toBe('::newarrival');
  expect(result?.forYou).toEqual([]);
  expect(result?.title).toEqual(['::engaginghearts']);
});

it('surfaces the fleet novel over the title collision for a fleet-only listener', async () => {
  const result = await replayWindow([listen(fleet, 0, 3600), listen(target, day * 2, 1200)],
    [fleet, target, rose], day);
  expect(result?.forYou).toEqual(['::victoryatdawn']);
  expect(result?.title).toEqual(['::engaginghearts']);
});
