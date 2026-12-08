import type { DatabaseSync } from 'node:sqlite';

export function indexerPriorities(db: DatabaseSync, route: 'public' | 'personal') {
  const rows = db.prepare('SELECT indexer_id, priority FROM indexer_priorities WHERE route = ?').all(route);
  const priorities = new Map(rows.map(row => [Number(row.indexer_id), Number(row.priority)]));
  return (id: number) => priorities.get(id) ?? 25;
}
