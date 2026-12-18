import type { AbsClient } from '../clients/abs.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  sealSession,
  unsealSession,
  type SessionPayload,
} from './cookie.js';

declare module 'fastify' {
  interface FastifyInstance {
    renewListenerSession?: ReturnType<typeof makeSessionRenewal>;
  }
  interface FastifyRequest {
    session?: SessionPayload;
  }
}

export function matchesSessionServer(session: SessionPayload, config: AppConfig): boolean {
  if (!config.absSessionServer) return true;
  const server = session.absServer ?? config.legacyAbsSessionServer;
  return Boolean(server) && server === config.absSessionServer();
}

interface AuthRequestContext {
  session?: SessionPayload;
  rotated?: SessionPayload;
  failure?: 'expired' | 'unavailable';
  signedOut?: boolean;
  renew?: ReturnType<typeof makeSessionRenewal>;
}

// Keep retries inside the request that supplied the cookie. Background jobs and
// administrator requests must never borrow credentials from another listener.
export const absAuthContext = new AsyncLocalStorage<AuthRequestContext>();

export function registerAuthSessionHooks(app: FastifyInstance, config: AppConfig) {
  app.addHook('onRequest', (_request, _reply, done) => {
    absAuthContext.run({ renew: app.renewListenerSession }, done);
  });
  app.addHook('onSend', async (_request, reply, payload) => {
    const context = absAuthContext.getStore();
    if (!context?.session || context.signedOut) return payload;
    if (context.failure === 'expired') {
      reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
      reply.code(401).type('application/json');
      return JSON.stringify({ error: 'Audiobookshelf session expired' });
    }
    if (context.rotated) setSessionCookie(reply, context.rotated, config);
    if (context.failure === 'unavailable') {
      reply.code(503).type('application/json');
      return JSON.stringify({ error: 'Audiobookshelf is temporarily unavailable' });
    }
    return payload;
  });
}

export function setSessionCookie(
  reply: FastifyReply,
  payload: SessionPayload,
  config: AppConfig
): void {
  const absServer = config.absSessionServer?.();
  const sealed = sealSession({ ...payload, absServer }, config.sessionSecret);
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

function expiresSoon(token: string): boolean {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return typeof claims.exp === 'number' && claims.exp <= Date.now() / 1000 + 30;
  } catch {
    return false;
  }
}

export function makeSessionRenewal(abs: AbsClient) {
  const refreshes = new Map<string, ReturnType<AbsClient['refreshSession']>>();
  return async function renew(session: SessionPayload, force = false): Promise<SessionPayload | null> {
    if (!force && !expiresSoon(session.absToken)) return session;
    const token = session.refreshToken;
    if (!token) return null;
    const key = JSON.stringify([session.absServer, session.user.id, token]);
    let refresh = refreshes.get(key);
    if (!refresh) {
      refresh = abs.refreshSession(token);
      refreshes.set(key, refresh);
      // Concurrent requests may still carry the previous cookie after rotation.
      void refresh.then(
        () => setTimeout(() => refreshes.delete(key), 10_000).unref(),
        () => refreshes.delete(key)
      );
    }
    const result = await refresh;
    if (!result || result.user.id !== session.user.id || !result.refreshToken) return null;
    return { ...session, absToken: result.token, refreshToken: result.refreshToken, user: result.user };
  };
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
    if (!session || !matchesSessionServer(session, config)) {
      reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
      reply.code(401).send({ error: 'Invalid session' });
      return;
    }
    const listenerId = request.headers['x-audiostream-listener'];
    if (listenerId !== undefined && listenerId !== session.user.id) {
      reply.code(409).send({ error: 'Sign in to the original listener account' });
      return;
    }
    try {
      const renew = request.server.renewListenerSession;
      const active = renew ? await renew(session) : session;
      if (!active) {
        reply.code(401).send({ error: 'Sign in again to reconnect' });
        return;
      }
      request.session = active;
      const context = absAuthContext.getStore();
      if (context) context.session = active;
      if (active !== session || !active.refreshToken) setSessionCookie(reply, active, config);
    } catch {
      reply.code(503).send({ error: 'Audiobookshelf is unavailable' });
    }
  };
}
