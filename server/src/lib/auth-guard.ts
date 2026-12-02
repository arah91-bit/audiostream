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
  interface FastifyRequest {
    session?: SessionPayload;
  }
}

type RotatedCredentials = Pick<SessionPayload, 'absToken' | 'absRefreshToken'>;

interface AuthRequestContext {
  session?: SessionPayload;
  failure?: 'expired' | 'unavailable';
  signedOut?: boolean;
  latest(session: SessionPayload): SessionPayload;
  rotate(
    refreshToken: string,
    refresh: () => Promise<RotatedCredentials>
  ): Promise<RotatedCredentials>;
}

export const absAuthContext = new AsyncLocalStorage<AuthRequestContext>();

export function registerAuthSessionHooks(app: FastifyInstance, config: AppConfig): void {
  const inFlight = new Map<string, Promise<RotatedCredentials>>();
  const rotated = new Map<string, {
    credentials: RotatedCredentials;
    timer: NodeJS.Timeout;
  }>();

  // Requests can carry the same encrypted cookie even after a rotation completes.
  // Keep the replacement briefly so stragglers never retry a superseded token.
  function latest(session: SessionPayload): SessionPayload {
    let credentials: RotatedCredentials = session;
    while (credentials.absRefreshToken) {
      const next = rotated.get(credentials.absRefreshToken)?.credentials;
      if (!next) break;
      const unchanged = next.absRefreshToken === credentials.absRefreshToken;
      credentials = next;
      if (unchanged) break;
    }
    return credentials === session ? session : { ...session, ...credentials };
  }

  async function rotate(
    refreshToken: string,
    refresh: () => Promise<RotatedCredentials>
  ): Promise<RotatedCredentials> {
    const previous = rotated.get(refreshToken);
    if (previous) return previous.credentials;
    const pending = inFlight.get(refreshToken);
    if (pending) return pending;

    const refreshRequest = refresh().then((credentials) => {
      const timer = setTimeout(() => rotated.delete(refreshToken), 60_000);
      timer.unref();
      rotated.set(refreshToken, { credentials, timer });
      return credentials;
    }).finally(() => inFlight.delete(refreshToken));
    inFlight.set(refreshToken, refreshRequest);
    return refreshRequest;
  }

  app.addHook('onRequest', (_request, _reply, done) => {
    absAuthContext.run({ latest, rotate }, done);
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    const context = absAuthContext.getStore();
    if (!context?.session) return payload;
    if (context.signedOut) return payload;
    if (context.failure === 'expired') {
      reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
      reply.code(401).type('application/json');
      return JSON.stringify({ error: 'Audiobookshelf session expired' });
    }
    setSessionCookie(reply, context.latest(context.session), config);
    if (context.failure === 'unavailable') {
      reply.code(503).type('application/json');
      return JSON.stringify({ error: 'Audiobookshelf is temporarily unavailable' });
    }
    return payload;
  });

  app.addHook('onClose', async () => {
    for (const { timer } of rotated.values()) clearTimeout(timer);
    rotated.clear();
  });
}

export function setSessionCookie(
  reply: FastifyReply,
  payload: SessionPayload,
  config: AppConfig
): void {
  const sealed = sealSession(payload, config.sessionSecret);
  reply.setCookie(SESSION_COOKIE_NAME, sealed, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.nodeEnv === 'production',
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
    const context = absAuthContext.getStore();
    if (context) context.session = session;
    else setSessionCookie(reply, session, config);
  };
}
