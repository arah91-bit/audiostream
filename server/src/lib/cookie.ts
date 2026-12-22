import crypto from 'node:crypto';
import type { AuthUser } from '@audiostream/shared';

export const SESSION_COOKIE_NAME = 'audiostream_session';
// 400 days (browser max) — refreshed on every authenticated request for permanent mobile login.
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 400;

export interface SessionPayload {
  // Local tokens are opaque and can only be resolved by this installation.
  local?: true;
  absToken: string;
  absServer?: string;
  refreshToken?: string;
  user: AuthUser;
}

// Older releases recognize only ABS cookies. Separate keys prevent rollback
// from treating a standalone identity as an authenticated ABS listener.
const localPrefix = 'local.';
function deriveKey(secret: string, local = false): Buffer {
  return local
    ? crypto.createHmac('sha256', secret).update('audiostream/local-session/v1').digest()
    : crypto.createHash('sha256').update(secret).digest();
}

export function sealSession(payload: SessionPayload, secret: string): string {
  const key = deriveKey(secret, payload.local);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return (payload.local ? localPrefix : '') + Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

export function unsealSession(
  token: string,
  secret: string
): SessionPayload | null {
  try {
    const local = token.startsWith(localPrefix);
    const buf = Buffer.from(local ? token.slice(localPrefix.length) : token, 'base64url');
    if (buf.length < 29) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const encrypted = buf.subarray(28);
    const key = deriveKey(secret, local);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]);
    const parsed = JSON.parse(decrypted.toString('utf8')) as SessionPayload;
    if (!parsed?.absToken || !parsed?.user?.id || !!parsed.local !== local) return null;
    return parsed;
  } catch {
    return null;
  }
}
