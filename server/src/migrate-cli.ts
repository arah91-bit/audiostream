import { readFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { InstallationDocuments, isObject } from './lib/installation-documents.js';
import { replay } from './standalone/replay.js';
import { backup, DatabaseSync } from 'node:sqlite';
import { loadConfig } from './config.js';
import { openDatabase } from './db/sqlite.js';
import { installationSource } from './standalone/mode.js';
import { migrate } from './standalone/migration.js';
import { readSource, sourceCover } from './standalone/import-source.js';

async function main() {
  const [step, sourceRoot, ...flags] = process.argv.slice(2);
  const config = loadConfig();
  process.umask(0o077);
  if (step === 'preserve' || step === 'replay') {
    const db = new DatabaseSync(config.dbPath, { open: true });
    try {
      if (db.prepare('SELECT mode FROM installation_mode').get()?.mode !== 'standalone') {
        throw new Error('Preserve and replay require standalone mode.');
      }
      const path = config.dbPath + '.' + step + '-' + Date.now() + '.db';
      await backup(db, path);
      console.log('SQLite backup', path);
      if (step === 'replay') {
        if (!sourceRoot || config.dbPath === sourceRoot)
          throw new Error('Specify a preserved database path.');
        const saved = new DatabaseSync(sourceRoot, { readOnly: true });
        try {
          saved.exec('PRAGMA trusted_schema=OFF');
          console.log(replay(db, saved));
        } finally {
          saved.close();
        }
      }
    } finally {
      db.close();
    }
    return;
  }
  const identityFlag = '--identity-snapshot=';
  const path = flags.find(flag => flag.startsWith(identityFlag))?.slice(identityFlag.length);
  const recovery = flags.includes('--allow-recovery');
  if (
    (step !== 'check' && step !== 'prepare' && step !== 'cutover') ||
    !sourceRoot ||
    (flags.length && step !== 'cutover') ||
    flags.length !== Number(recovery) + Number(!!path) || (path && !isAbsolute(path))
  ) {
    throw new Error(
      'Usage: migrate-cli.js check|prepare|cutover /absolute/abs/library/path [--identity-snapshot=/private/abs.sqlite] [--allow-recovery]. Supply an ABS admin API key on stdin.',
    );
  }
  const { url, libraryId } = installationSource(config.dbPath);
  if (!url || !libraryId) throw new Error('No saved migration source. Start the transition release first.');
  const key = readFileSync(0, 'utf8').trim();
  const snapshot = await readSource(url, libraryId, sourceRoot, key);
  const db = openDatabase(config.dbPath);
  let identity: DatabaseSync | undefined;
  try {
    let credentials;
    if (path) {
      const documents = new InstallationDocuments(dirname(config.dbPath), ['config.json', 'secrets.json']);
      const checkpoint = documents.readCheckpoint();
      const saved = checkpoint?.values;
      if (checkpoint?.pending || !isObject(saved) || typeof saved.sessionSecret !== 'string' || !saved.sessionSecret) {
        throw new Error('Verify the saved session secret before migrating identities.');
      }
      identity = new DatabaseSync(path, { readOnly: true });
      credentials = { snapshot: identity, sessionSecret: saved.sessionSecret };
    }
    if (step === 'cutover') {
      const path = config.dbPath + '.before-cutover-' + Date.now() + '.db';
      await backup(db, path);
      console.log('Pre-cutover SQLite backup', path);
    }
    const report = await migrate(db, config.mediaDir!, snapshot, step, recovery,
      (item) => sourceCover(url, item, key), credentials);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    identity?.close();
    db.close();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
