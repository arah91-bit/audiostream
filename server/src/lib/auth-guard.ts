import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  sealSession,
  unsealSession,
  type SessionPayload,
} from './cookie.js';

declare module 'fastify' {
  interface FastifyRequest {
    session?: SessionPayload;
  }
}

export function setSessionCookie(
  reply: FastifyReply,
  payload: SessionPayload,
  config: AppConfig
): void {
  const sealed = sealSession(payload, config.sessionSecret);
  const request = reply.request;
  const secureRequest = request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https';
  const secureListenerUrl = config.listenerUrl ? config.listenerUrl.startsWith('https://') : config.nodeEnv === 'production';
  reply.setCookie(SESSION_COOKIE_NAME, sealed, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: secureRequest || secureListenerUrl,
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
}

export function makeAuthGuard(config: AppConfig) {
  return async function requireAuth(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const raw = request.cookies?.[SESSION_COOKIE_NAME];
    if (!raw) {
      reply.code(401).send({ error: 'Authentication required' });
      return;
    }
    const session = unsealSession(raw, config.sessionSecret);
    if (!session) {
      reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
      reply.code(401).send({ error: 'Invalid session' });
      return;
    }
    request.session = session;
    // Slide cookie expiration forward on activity so mobile users stay logged in.
    setSessionCookie(reply, session, config);
  };
}
