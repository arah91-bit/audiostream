import type { DatabaseSync } from 'node:sqlite';
import { accountNameKey, accountSource, supportedBcrypt } from './accounts.js';
import type { Snapshot } from './import-source.js';

// Host-only, inside the final migration transaction. Supply a fresh, trusted
// read-only SQLite backup of the same installation that provided the API data.
export function importPasswords(db: DatabaseSync, snapshot: DatabaseSync, source: Snapshot): number {
  if (db === snapshot || !db.isTransaction || !db.prepare(`
    SELECT 1 FROM migration_source s JOIN installation_mode m ON m.id = s.id
    WHERE s.id = 1 AND m.mode = 'migration' AND s.url = ? AND s.library = ?
  `).get(source.url, source.libraryId)) throw new Error('Password import requires the prepared migration source.');

  snapshot.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
  if (!snapshot.prepare("SELECT 1 FROM libraries WHERE id = ? AND mediaType = 'book'").get(source.libraryId) ||
      snapshot.prepare('SELECT count(*) AS n FROM users').get()?.n !== source.listeners.length) {
    throw new Error('The password backup does not match the selected library and listener inventory.');
  }
  const remote = snapshot.prepare(`
    SELECT username, isActive, isLocked, json_type(permissions, '$.accessExplicitContent') AS explicit
    FROM users WHERE id = ?
  `);
  const reserved = db.prepare(`
    SELECT disabled, allow_explicit, password_hash IS NULL AS pending, admin FROM listener_accounts
    WHERE id = ? AND name_key = ? AND source = ?
  `);
  const pending: string[] = [];
  for (const listener of source.listeners) {
    const { id, username, disabled, restricted } = listener;
    const user = remote.get(id);
    const allowExplicit = listener.allowExplicit ?? true;
    const local = reserved.get(id, accountNameKey(username), accountSource(source.url));
    if (!local || local.disabled !== Number(disabled) || user?.username !== username ||
        (!disabled && (local.allow_explicit !== Number(allowExplicit) ||
          user.explicit !== (allowExplicit ? 'true' : 'false'))) ||
        (user.isActive !== 0 && user.isActive !== 1) || (user.isLocked !== 0 && user.isLocked !== 1) ||
        (user.isActive === 0 || user.isLocked === 1) !== disabled || (!disabled && restricted)) {
      throw new Error('Listener identity or access changed. Check the password backup and migration inventory.');
    }
    if (!disabled && local.pending && !local.admin) pending.push(id);
  }

  // Never fetch hashes for disabled or already confirmed listeners. Missing
  // and unsupported hashes stay pending for the existing recovery workflow.
  const credential = snapshot.prepare('SELECT pash FROM users WHERE id = ? AND isActive = 1 AND isLocked = 0');
  const apply = db.prepare(`
    UPDATE listener_accounts SET password_hash = ?, code_hash = NULL, code_expiry = NULL
    WHERE id = ? AND disabled = 0 AND admin = 0 AND password_hash IS NULL
  `);
  let imported = 0;
  for (const id of pending) {
    const hash = credential.get(id)?.pash;
    if (supportedBcrypt(hash)) imported += Number(apply.run(hash, id).changes);
  }
  return imported;
}
