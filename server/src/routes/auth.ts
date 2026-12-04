import type { FastifyInstance } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, unsealSession } from '../lib/cookie.js';
import { makeAuthGuard, makeSessionRenewal, matchesSessionServer, setSessionCookie } from '../lib/auth-guard.js';

export function registerAuthRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);
  const renew = makeSessionRenewal(abs);
  app.decorate('renewListenerSession', renew);

  app.post<{ Body: { username?: string; password?: string } }>(
    '/api/auth/login',
    async (request, reply) => {
      const username = (request.body?.username ?? '').trim();
      const password = request.body?.password ?? '';
      if (!username || !password) {
        return reply
          .code(400)
          .send({ error: 'Username and password are required' });
      }
      try {
        const result = await abs.login(username, password);
        setSessionCookie(
          reply,
          { absToken: result.token, refreshToken: result.refreshToken, user: result.user },
          config
        );
        return { user: result.user };
      } catch {
        return reply
          .code(401)
          .send({ error: 'Invalid Audiobookshelf username or password' });
      }
    }
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const raw = request.cookies?.[SESSION_COOKIE_NAME];
    const session = raw && unsealSession(raw, config.sessionSecret);
    if (session && session.refreshToken && matchesSessionServer(session, config)) {
      void abs.logout(session.refreshToken).catch(() => {});
    }
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get(
    '/api/auth/me',
    { preHandler: requireAuth },
    async (request, reply) => {
      const session = request.session!;
      try {
        if (await abs.sessionIsValid(session.absToken)) return { user: session.user };
        const refreshed = await renew(session, true);
        if (refreshed) {
          setSessionCookie(reply, refreshed, config);
          return { user: refreshed.user };
        }
        return reply.code(401).send({ error: 'Sign in again to reconnect' });
      } catch {
        return reply.code(503).send({ error: 'Audiobookshelf is unavailable' });
      }
    }
  );
}
