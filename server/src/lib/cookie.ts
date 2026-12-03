import crypto from 'node:crypto';
import type { AuthUser } from '@audiostream/shared';

export const SESSION_COOKIE_NAME = 'audiostream_session';
// 400 days (browser max) — refreshed on every authenticated request for permanent mobile login.
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 400;

export interface SessionPayload {
  absToken: string;
  absServer?: string;
  refreshToken?: string;
  user: AuthUser;
}

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

export function sealSession(payload: SessionPayload, secret: string): string {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

export function unsealSession(
  token: string,
  secret: string
): SessionPayload | null {
  try {
    const buf = Buffer.from(token, 'base64url');
    if (buf.length < 29) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const encrypted = buf.subarray(28);
    const key = deriveKey(secret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]);
    const parsed = JSON.parse(decrypted.toString('utf8')) as SessionPayload;
    if (!parsed?.absToken || !parsed?.user?.id) return null;
    return parsed;
  } catch {
    return null;
  }
}
