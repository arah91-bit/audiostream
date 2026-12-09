import type { DatabaseSync } from 'node:sqlite';
import type { BrowseSection, CatalogBook } from '@audiostream/shared';

interface Snapshot {
  baseline: number;
  revision: number;
  sections: BrowseSection[];
}

const interval = 2 * 3600;

function rotate(previous: BrowseSection[], candidates: BrowseSection[], allowance: number, isExcluded: (book: CatalogBook) => boolean) {
  const originals = new Set(previous.flatMap(row => row.items.map(book => book.id)));
  const rows = previous.map(row => ({ ...row, items: row.items.filter(book => !isExcluded(book)) }));
  const vacancies = 60 - rows.reduce((total, row) => total + row.items.length, 0);
  const additions = candidates.flatMap(row => row.items.filter(book => !originals.has(book.id))
    .map(book => ({ row, book }))).slice(0, Math.min(60, vacancies + allowance));
  let toRemove = Math.max(0, additions.length - vacancies);
  for (const row of rows) {
    const removed = row.items.splice(0, toRemove);
    toRemove -= removed.length;
  }
  for (const { row, book } of additions) {
    let target = rows.find(existing => existing.id === row.id);
    if (!target) {
      target = { ...row, items: [] };
      rows.push(target);
    }
    target.items.push(book);
  }
  return rows.filter(row => row.items.length);
}

export class BrowseFeedStore {
  constructor(private readonly db: DatabaseSync) {}

  get(listener: string): Snapshot | undefined {
    const row = this.db.prepare('SELECT * FROM browse_feeds WHERE listener = ?').get(listener);
    if (row) return { revision: Number(row.revision), baseline: Number(row.baseline), sections: JSON.parse(String(row.sections)) };
  }

  update(listener: string, previous: Snapshot | undefined, seconds: number, candidates: BrowseSection[], isExcluded: (book: CatalogBook) => boolean) {
    const intervals = previous ? Math.max(0, Math.floor((seconds - previous.baseline) / interval)) : 0;
    const baseline = previous ? previous.baseline + intervals * interval : seconds;
    const sections = previous?.sections.length
      ? rotate(previous.sections, candidates, Math.min(12, intervals), isExcluded) : candidates;
    // Only a computation based on the current revision can publish its feed and spend credit.
    const result = this.db.prepare(`
      INSERT INTO browse_feeds (listener, baseline, revision, sections) VALUES (?, ?, 1, ?)
      ON CONFLICT(listener) DO UPDATE SET baseline = excluded.baseline,
        revision = browse_feeds.revision + 1, sections = excluded.sections
      WHERE browse_feeds.revision = ?
    `).run(listener, baseline, JSON.stringify(sections), previous?.revision ?? 0);
    return result.changes ? sections : this.get(listener)!.sections;
  }
}
