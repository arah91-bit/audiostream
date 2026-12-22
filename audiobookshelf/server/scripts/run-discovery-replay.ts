import { json } from 'node:stream/consumers';
import { replayWindow, week, type Listen, type Snapshot } from './discovery-replay.js';

const { sessions, snapshots } = await json(process.stdin) as { sessions: Listen[]; snapshots: Snapshot[] };
const catalog = [...snapshots, ...sessions];
const listeners = new Set(sessions.map(s => s.listener));
const end = Math.max(...sessions.map(s => s.at));
let windows = 0;
let covered = 0;
let samples = 0;
let contributing = 0;
const ranks = { title: new Map<number, number>(), forYou: new Map<number, number>() };
for (const listener of listeners) {
  const history = sessions.filter(s => s.listener === listener);
  const before = samples;
  for (let cutoff = Math.min(...history.map(s => s.at)); cutoff + week <= end; cutoff += week) {
    windows++;
    const result = await replayWindow(history, catalog, cutoff);
    if (!result) continue;
    samples++;
    if (result.available) covered++;
    for (const strategy of ['title', 'forYou'] as const) {
      const rank = result[strategy].indexOf(result.target) + 1;
      ranks[strategy].set(rank, (ranks[strategy].get(rank) ?? 0) + 1);
    }
  }
  if (samples > before) contributing++;
}
console.log(JSON.stringify({ bookSessions: sessions.length, listeners: listeners.size, contributing, windows,
  samples, covered, titleRanks: Object.fromEntries(ranks.title), forYouRanks: Object.fromEntries(ranks.forYou) }, null, 2));
