import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { InstallationDocuments, isObject } from './lib/installation-documents.js';
import { startRollout, type SourceListener } from './lib/session-rollout.js';

async function start() {
  const path = process.env.DB_PATH;
  if (!path || process.argv[2] !== 'start') throw new Error('Specify DB_PATH and rollout-cli.js start.');
  const checkpoint = new InstallationDocuments(dirname(path), ['config.json', 'secrets.json']).readCheckpoint();
  const saved = checkpoint?.values;
  if (!isObject(saved) || checkpoint?.pending || !saved.absUrl || !saved.absLibraryId || !saved.absApiKey) {
    throw new Error('Check the saved installation and Audiobookshelf connection first.');
  }
  const source = { absUrl: String(saved.absUrl), absLibraryId: String(saved.absLibraryId) };
  const response = await fetch(source.absUrl + '/api/users', {
    headers: { Authorization: 'Bearer ' + saved.absApiKey },
    signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  if (!response.ok) throw new Error('Unable to read the source listener inventory.');
  const { users } = await response.json() as { users: SourceListener[] };
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='saved_books'").get()) {
      throw new Error('Expected an existing installation.');
    }
    startRollout(db, source, users);
    console.log(db.prepare(`SELECT count(*) AS accounts, sum(restricted) AS restricted,
      sum(disabled) AS disabled FROM rollout_listeners`).get());
  } finally { db.close(); }
}

start().catch(() => {
  console.error('Rollout setup failed. Check the database, source credentials and listener inventory.');
  process.exitCode = 1;
});
