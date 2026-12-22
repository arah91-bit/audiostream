import type { DatabaseSync } from 'node:sqlite';
import { dirname, resolve } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import type { AppConfig } from '../config.js';
import { InstallationDocuments, isObject } from '../lib/installation-documents.js';

export function installationSource(dbPath: string) {
  if (dbPath === ':memory:') return {};
  const directory = dirname(resolve(dbPath));
  const checkpoint = new InstallationDocuments(directory, ['config.json', 'secrets.json']).readCheckpoint();
  const file = resolve(directory, 'config.json');
  const saved = checkpoint?.values ?? (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
  if (!isObject(saved)) throw new Error('Invalid source configuration');
  return { url: String(saved.absUrl || ''), libraryId: String(saved.absLibraryId || '') };
}

export function resolveMode(db: DatabaseSync, config: AppConfig, initial?: Readonly<Record<string, string>>) {
  db.exec(`CREATE TABLE IF NOT EXISTS installation_mode (
    id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('standalone','migration'))
  )`);
  const previous = db.prepare('SELECT mode FROM installation_mode WHERE id=1').get()?.mode;
  if (previous === 'standalone') {
    if (config.mode === 'migration')
      throw new Error('Restore a pre-migration backup to return to migration mode.');
    return 'standalone';
  }
  const source = installationSource(config.dbPath);
  const hasLegacy = !!(
    source.url ||
    initial?.absUrl ||
    config.absUrl ||
    db
      .prepare(
        `SELECT 1 FROM user_preferences UNION ALL SELECT 1 FROM playback_changes
      UNION ALL SELECT 1 FROM saved_books UNION ALL SELECT 1 FROM play_queue UNION ALL SELECT 1 FROM reading_positions
      UNION ALL SELECT 1 FROM ebook_imports LIMIT 1`,
      )
      .get()
  );
  if (previous === 'migration' || (!previous && hasLegacy)) {
    if (config.mode === 'standalone')
      throw new Error('Migrate this existing library with migrate-cli before enabling standalone mode.');
    db.prepare("INSERT OR IGNORE INTO installation_mode VALUES(1, 'migration')").run();
    return 'migration';
  }
  const mode = config.mode !== 'migration' ? 'standalone' : 'migration';
  db.prepare('INSERT OR IGNORE INTO installation_mode VALUES(1, ?)').run(mode);
  return mode;
}
