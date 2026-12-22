import type { AbsClient } from '../clients/abs.js';
import type { SessionRollout } from './session-rollout.js';
import type { Accounts } from '../standalone/accounts.js';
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
  interface FastifyInstance {
    sessionRollout?: SessionRollout;
    renewListenerSession?: ReturnType<typeof makeSessionRenewal>;
  }
  interface FastifyRequest {
    session?: SessionPayload;
  }
}

export function matchesSessionServer(session: SessionPayload, config: AppConfig): boolean {
  if (session.local) return !session.absServer && !session.refreshToken;
  if (!config.absSessionServer) return true;
  const server = session.absServer ?? config.legacyAbsSessionServer;
  return Boolean(server) && server === config.absSessionServer();
}

export function setSessionCookie(
  reply: FastifyReply,
  payload: SessionPayload,
  config: AppConfig
): void {
  const absServer = payload.local ? undefined : config.absSessionServer?.();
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

export function makeSessionRenewal(abs: Pick<AbsClient, 'refreshSession'>, local?: Accounts,
  exchange?: (session: SessionPayload) => string | undefined) {
  const refreshes = new Map<string, ReturnType<AbsClient['refreshSession']>>();
  return async function renew(session: SessionPayload, force = false): Promise<SessionPayload | null> {
    if (local) {
      const token = session.local ? session.absToken : exchange?.(session);
      if (!token) return null;
      const user = local.resolve(token);
      if (!user || user.id !== session.user.id) return null;
      return { local: true, absToken: token, user };
    }
    if (session.local) return null;
    if (!force && !expiresSoon(session.absToken)) return session;
    const token = session.refreshToken;
    if (!token) return null;
    const key = JSON.stringify([session.absServer, token]);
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
    return { absToken: result.token, refreshToken: result.refreshToken, user: result.user };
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
    if (!session || (session.local && !request.server.renewListenerSession) || !matchesSessionServer(session, config)) {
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
      const rollout = request.server.sessionRollout;
      if (!active) {
        rollout?.forget(session);
        reply.code(401).send({ error: 'Sign in again to reconnect' });
        return;
      }
      if (rollout) await rollout.observe(active, session).catch(() => {
        request.log.warn('Unable to verify listener for the rollout. Will retry.');
      });
      if (active.local && request.server.localAccess && !(await request.server.localAccess.authorize(request, active))) {
        reply.code(404).send({ error: 'Unavailable' });
        return;
      }
      request.session = active;
      if (active !== session || !active.refreshToken) setSessionCookie(reply, active, config);
    } catch {
      reply.code(503).send({ error: session.local ? 'AudioStream is unavailable' : 'Audiobookshelf is unavailable' });
    }
  };
}
