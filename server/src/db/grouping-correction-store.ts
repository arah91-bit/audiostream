import type { DatabaseSync } from 'node:sqlite';
import type { GroupingCorrection } from '@audiostream/shared';

type Operation = GroupingCorrection['operation'];
type Rule = { left_key: string; right_key: string; operation: Operation };

export type GroupingRules = Map<string, Map<string, Operation>>;

function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export class GroupingCorrectionStore {
  constructor(private readonly db: DatabaseSync) {}

  read(keys: ReadonlySet<string>): GroupingRules {
    const rules: GroupingRules = new Map();
    const matches = this.db.prepare(`
      WITH visible_keys AS (SELECT value FROM json_each(?))
      SELECT left_key, right_key, operation FROM discovery_grouping_corrections
      WHERE left_key IN visible_keys AND right_key IN visible_keys
    `).all(JSON.stringify([...keys])) as Rule[];
    for (const { left_key, right_key, operation } of matches) {
      const left = rules.get(left_key) ?? new Map<string, Operation>();
      left.set(right_key, operation);
      rules.set(left_key, left);
    }
    return rules;
  }

  save({ operation, left, right }: GroupingCorrection): void {
    const upsert = this.db.prepare(`
      INSERT INTO discovery_grouping_corrections (left_key, right_key, operation) VALUES (?, ?, ?)
      ON CONFLICT (left_key, right_key) DO UPDATE SET operation = excluded.operation
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Preserve both sides of the correction even when their source
      // metadata diverges on a later refresh.
      for (const group of [left, right]) {
        for (const [index, a] of group.entries()) {
          for (const b of group.slice(index + 1)) {
            upsert.run(...orderedPair(a, b), 'combine');
          }
        }
      }
      for (const a of left) {
        for (const b of right) upsert.run(...orderedPair(a, b), operation);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
