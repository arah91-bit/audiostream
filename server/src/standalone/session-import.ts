import type { DatabaseSync } from 'node:sqlite';
import type { SessionPayload } from '../lib/cookie.js';
import { handoffKey, proofOf } from '../lib/session-rollout.js';
import type { Snapshot } from './import-source.js';

const exchangeWindow = 30 * 86_400_000;

// Source verification and the snapshot establish authenticity. An embedded
// expiry can shorten this window, never extend it.
function expiry(token: string, limit: number) {
  if (token.split('.').length !== 3) return limit;
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    if (exp === undefined) return limit;
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return 0;
    return Math.min(exp * 1000, limit);
  } catch { return 0; }
}

export function hasRollout(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rollout_source'").get();
}

// Run only after importPasswords has checked the entire source inventory.
// A verified session alone never creates an account. Re-check each observed
// credential against the final snapshot to exclude logout, expiry and rotation.
export function importSessions(db: DatabaseSync, snapshot: DatabaseSync, source: Snapshot, secret: string) {
  if (!hasRollout(db)) return 0;
  if (!secret || !db.isTransaction || !db.prepare(`
    SELECT 1 FROM rollout_source r JOIN migration_source m ON m.id=r.id
    JOIN installation_mode i ON i.id=r.id AND i.mode='migration'
    WHERE r.url=m.url AND r.library=m.library AND m.url=? AND m.library=?
  `).get(source.url, source.libraryId)) throw new Error('Check the original session secret and rollout source.');
  const origin = { absUrl: source.url, absLibraryId: source.libraryId };
  const now = Date.now();
  db.exec(`CREATE TABLE IF NOT EXISTS session_handoff (
    proof TEXT PRIMARY KEY, deadline INTEGER NOT NULL
  )`);
  const promote = db.prepare(`INSERT INTO listener_sessions (token_hash, listener_id, generation, expires)
    SELECT s.proof, a.id, a.generation, ? FROM rollout_sessions s
    JOIN rollout_listeners r ON r.id=s.listener JOIN listener_accounts a ON a.id=r.id
    WHERE s.proof=? AND s.renewable=? AND a.id=? AND a.source=? AND a.username=r.username
      AND NOT r.disabled AND NOT a.disabled AND NOT a.admin
      AND a.password_hash IS NOT NULL AND a.generation=0`);
  const mark = db.prepare('INSERT INTO session_handoff VALUES(?,?)');
  const waiting = db.prepare('SELECT proof, renewable FROM rollout_sessions WHERE listener=?');
  const current = snapshot.prepare(`SELECT refreshToken, unixepoch(expiresAt)*1000 AS expires FROM sessions
    WHERE userId=? AND unixepoch(expiresAt)*1000>?`);
  const legacy = snapshot.prepare('SELECT token FROM users WHERE id=? AND isActive=1 AND isLocked=0');
  let count = 0;
  for (const { id, disabled, restricted } of source.listeners) {
    // The initial rollout grouped explicit-only limits with unsupported
    // restrictions. Use the final inventory and the policy saved by reserve().
    if (disabled || restricted) continue;
    const pending = waiting.all(id);
    if (!pending.length) continue;
    const proofs = new Set(pending.map(row => row.proof));
    function match(token: unknown, renewable: boolean, expires: number) {
      if (!token || typeof token !== 'string' || expires <= now) return;
      const proof = proofOf(handoffKey(secret, origin, id, token, renewable));
      if (!proofs.delete(proof)) return;
      const deadline = expiry(token, Math.min(now + exchangeWindow, expires));
      if (!Number.isFinite(deadline) || deadline <= now) return;
      if (promote.run(deadline, proof, Number(renewable), id, source.url).changes) {
        mark.run(proof, deadline);
        count++;
      }
    }
    if (pending.some(row => row.renewable)) {
      for (const row of current.iterate(id, now)) {
        match(row.refreshToken, true, Number(row.expires));
        if (!proofs.size) break;
      }
    }
    if (pending.some(row => !row.renewable)) {
      match(legacy.get(id)?.token, false, now + exchangeWindow);
    }
  }
  return count;
}

export function sessionExchange(db: DatabaseSync, secret: string, legacyAbsUrl?: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_handoff'").get()) return;
  const source = db.prepare(`SELECT m.url,m.library FROM migration_source m JOIN installation_mode i ON i.id=m.id
    WHERE m.id=1 AND i.mode='standalone'`).get();
  if (!source) return;
  const origin = { absUrl: String(source.url), absLibraryId: String(source.library) };
  const eligible = db.prepare('SELECT 1 FROM session_handoff WHERE proof=? AND deadline>?');
  return (session: SessionPayload) => {
    if (session.local || (session.absServer ?? legacyAbsUrl) !== origin.absUrl) return;
    const key = handoffKey(secret, origin, session.user.id, session.refreshToken || session.absToken,
      Boolean(session.refreshToken));
    if (eligible.get(proofOf(key), Date.now())) return key;
  };
}
