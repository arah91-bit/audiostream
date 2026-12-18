import type { FastifyInstance, FastifyReply } from 'fastify';
import { AbsHttpError, type AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import {
  absAuthContext,
  matchesSessionServer,
  makeSessionRenewal,
  makeAuthGuard,
  setSessionCookie,
} from '../lib/auth-guard.js';
import { SESSION_COOKIE_NAME, unsealSession, type SessionPayload } from '../lib/cookie.js';
import type { AbsEvents } from '../services/abs-events.js';

function unavailable(reply: FastifyReply) {
  return reply
    .code(503)
    .send({ error: 'Audiobookshelf is temporarily unavailable' });
}

function clearSession(reply: FastifyReply) {
  const context = absAuthContext.getStore();
  if (context) context.signedOut = true;
  reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
}

export function registerAuthRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig,
  events: Pick<AbsEvents, 'disconnectSession'>
): void {
  const requireAuth = makeAuthGuard(config);
  const renew = makeSessionRenewal(abs);
  app.decorate('renewListenerSession', renew);

  function disconnectSession(session: SessionPayload, allDevices = false) {
    const latest = absAuthContext.getStore()?.rotated ?? session;
    events.disconnectSession(session.user.id, allDevices ? undefined : [session.absToken, latest.absToken]);
  }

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
        const result = await abs.login(username, password, request.headers['user-agent']);
        setSessionCookie(
          reply,
          { absToken: result.token, refreshToken: result.refreshToken, user: result.user },
          config
        );
        return { user: result.user };
      } catch (error) {
        if (!(error instanceof AbsHttpError) || ![401, 403].includes(error.status)) {
          return unavailable(reply);
        }
        return reply
          .code(401)
          .send({ error: 'Invalid Audiobookshelf username or password' });
      }
    }
  );

  app.post<{ Querystring: { allDevices?: string } }>(
    '/api/auth/logout',
    async (request, reply) => {
      const allDevices = request.query.allDevices === '1';
      const context = absAuthContext.getStore();
      const raw = request.cookies[SESSION_COOKIE_NAME];
      const decoded = raw ? unsealSession(raw, config.sessionSecret) : null;
      const session = decoded && matchesSessionServer(decoded, config) ? decoded : null;
      if (allDevices && !session) {
        return reply.code(401).send({ error: 'Authentication required' });
      }
      try {
        if (session?.refreshToken) {
          if (allDevices) {
            if (context) context.session = session;
            const result = await abs.listAuthSessions(session.absToken, session.refreshToken);
            if (!result.supported) {
              return reply.code(501).send({ error: 'All-device sign out requires Audiobookshelf session management' });
            }
          }
          const current = context?.rotated ?? session;
          await abs.logout(current.refreshToken!, allDevices);
        } else if (allDevices) {
          return reply.code(501).send({ error: 'All-device sign out requires Audiobookshelf session management' });
        }
      } catch (error) {
        if (allDevices && (!(error instanceof AbsHttpError) || error.status !== 401)) {
          return unavailable(reply);
        }
      }
      if (session) disconnectSession(session, allDevices);
      clearSession(reply);
      return { ok: true };
    }
  );

  app.get('/api/auth/me', { preHandler: requireAuth }, async (request, reply) => {
    try {
      await abs.checkSession(request.session!.absToken);
      return { user: (absAuthContext.getStore()?.rotated ?? request.session!).user };
    } catch (error) {
      if (error instanceof AbsHttpError && error.status === 401) {
        disconnectSession(request.session!);
        clearSession(reply);
        return reply.code(401).send({ error: 'Audiobookshelf session expired' });
      }
      return unavailable(reply);
    }
  });

  app.get('/api/auth/sessions', { preHandler: requireAuth }, async (request, reply) => {
    const { absToken, refreshToken } = request.session!;
    if (!refreshToken) return { supported: false, sessions: [] };
    try {
      return await abs.listAuthSessions(absToken, refreshToken);
    } catch {
      return unavailable(reply);
    }
  });

  app.delete<{ Params: { id: string } }>(
    '/api/auth/sessions/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { absToken, refreshToken } = request.session!;
      if (!refreshToken) {
        return reply.code(501).send({ error: 'Audiobookshelf session management is unavailable' });
      }
      try {
        const { sessions, supported } = await abs.listAuthSessions(absToken, refreshToken);
        if (!supported) {
          return reply.code(501).send({ error: 'Audiobookshelf session management is unavailable' });
        }
        const session = sessions.find(item => item.id === request.params.id);
        if (!session) return reply.code(404).send({ error: 'Audiobookshelf session not found' });
        await abs.revokeAuthSession(absToken, session.id);
        if (session.current) {
          disconnectSession(request.session!);
          clearSession(reply);
        }
        return { signedOut: session.current };
      } catch {
        return unavailable(reply);
      }
    }
  );
}
