import type { FastifyInstance } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME } from '../lib/cookie.js';
import { makeAuthGuard, setSessionCookie } from '../lib/auth-guard.js';

export function registerAuthRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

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
          { absToken: result.token, user: result.user },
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

  app.post('/api/auth/logout', async (_request, reply) => {
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get(
    '/api/auth/me',
    { preHandler: requireAuth },
    async (request) => {
      return { user: request.session!.user };
    }
  );
}
