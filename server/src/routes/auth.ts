import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { SESSION_COOKIE_NAME, unsealSession, type SessionPayload } from '../lib/cookie.js';
import { makeAuthGuard, makeSessionRenewal, matchesSessionServer, setSessionCookie } from '../lib/auth-guard.js';
import { AccountConflict, type Accounts, validNewPassword } from '../standalone/accounts.js';

function text(value: unknown) {
  return typeof value === 'string' ? value : '';
}

// Bound both failed guesses per account and attempted password hashes per address.
// Keep the counters bounded even for requests with a different username each time.
function loginLimiter() {
  const counters = new Map<string, number>();
  let reset = 0;
  return (ip: string, username: string, reply: FastifyReply) => {
    const now = Date.now();
    if (now >= reset) {
      reset = now + 60_000;
      counters.clear();
    }
    const name = 'user:' + username.normalize('NFKC').toLowerCase();
    const byIp = counters.get(ip) ?? 0;
    const byName = counters.get(name) ?? 0;
    if (byIp >= 60 || byName >= 10 || counters.size > 10_000) {
      reply.header('Retry-After', Math.ceil((reset - now) / 1000))
        .code(429).send({ error: 'Too many attempts. Try again in a minute.' });
      return false;
    }
    counters.set(ip, byIp + 1);
    counters.set(name, byName + 1);
    return true;
  };
}

export function registerAuthRoutes(
  app: FastifyInstance,
  abs: Pick<AbsClient, 'login' | 'logout' | 'refreshSession' | 'sessionIsValid'>,
  config: AppConfig,
  accounts: Accounts,
  standalone: boolean,
  exchange?: (session: SessionPayload) => string | undefined,
): void {
  const requireAuth = makeAuthGuard(config);
  const renew = makeSessionRenewal(abs, standalone ? accounts : undefined, exchange);
  app.decorate('renewListenerSession', renew);
  const allowed = loginLimiter();
  const server = () => config.absSessionServer?.() ?? config.absUrl;
  const read = (request: FastifyRequest) => {
    const raw = request.cookies?.[SESSION_COOKIE_NAME];
    return raw ? unsealSession(raw, config.sessionSecret) : null;
  };

  app.get('/api/auth/mode', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const session = read(request);
    const claimable = !standalone && !app.sessionRollout && !!session && !session.local && matchesSessionServer(session, config)
      && accounts.claimable(server(), session.user);
    return { standalone, claimable };
  });

  app.post<{ Body: { username?: string; password?: string } }>(
    '/api/auth/login', { bodyLimit: 16_384 },
    async (request, reply) => {
      const username = text(request.body?.username).trim();
      const password = text(request.body?.password);
      if (!username || !password) {
        return reply.code(400).send({ error: 'Username and password are required' });
      }
      if (!allowed(request.ip, username, reply)) return;
      if (standalone) {
        const result = await accounts.login(username, password);
        if (!result) return reply.code(401).send({ error: 'Invalid username or password' });
        setSessionCookie(reply, { local: true, absToken: result.token, user: result.user }, config);
        return { user: result.user };
      }
      try {
        const result = await abs.login(username, password);
        const session = { absToken: result.token, refreshToken: result.refreshToken, user: result.user };
        await app.sessionRollout?.observe(session).catch(() => request.log.warn('Unable to record listener rollout.'));
        setSessionCookie(reply, session, config);
        return { user: result.user };
      } catch {
        return reply.code(401).send({ error: 'Invalid Audiobookshelf username or password' });
      }
    }
  );

  app.post<{ Body: { password?: string; newPassword?: string } }>(
    '/api/auth/claim', { preHandler: requireAuth, bodyLimit: 32_768 },
    async (request, reply) => {
      const { user } = request.session!;
      const url = server();
      if (standalone || app.sessionRollout || !accounts.claimable(url, user)) {
        return reply.code(409).send({ error: 'This account is unavailable for migration.' });
      }
      const password = text(request.body?.password);
      const replacement = request.body?.newPassword;
      if (!password || (replacement !== undefined && !validNewPassword(replacement))) {
        return reply.code(400).send({ error: 'Confirm your password. A new password must be 12–1024 characters.' });
      }
      if (!allowed(request.ip, user.username, reply)) return;
      const verified = await abs.login(user.username, password).catch(() => null);
      if (!verified || verified.user.id !== user.id) {
        return reply.code(401).send({ error: 'Unable to confirm the current password.' });
      }
      if (!await accounts.claim(url, verified.user, replacement ?? password)) {
        return reply.code(409).send({ error: 'This account is unavailable for migration.' });
      }
      // ABS still authorizes media requests during migration. Never present a
      // standalone token to the old server or an ABS cookie to local playback.
      setSessionCookie(reply, {
        absToken: verified.token, refreshToken: verified.refreshToken, user: verified.user,
      }, config);
      return { user: verified.user };
    },
  );

  app.post<{ Body: { username?: string; password?: string; code?: string } }>(
    '/api/auth/recover', { bodyLimit: 16_384 },
    async (request, reply) => {
      if (!standalone) return reply.code(409).send({ error: 'Local sign-in is not enabled yet.' });
      const username = text(request.body?.username).trim();
      const code = text(request.body?.code).trim();
      const password = request.body?.password;
      if (!username || !code || !validNewPassword(password)) {
        return reply.code(400).send({ error: 'Enter your username, code and a password of 12–1024 characters.' });
      }
      if (!allowed(request.ip, username, reply)) return;
      if (await accounts.redeem(username, code, password)) {
        const result = await accounts.login(username, password);
        if (result) {
          setSessionCookie(reply, { local: true, absToken: result.token, user: result.user }, config);
          return { user: result.user };
        }
      }
      return reply.code(401).send({ error: 'Invalid, expired or already used setup code.' });
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const session = read(request);
    if (session?.local) accounts.logout(session.absToken);
    else if (session && standalone) {
      const key = exchange?.(session);
      if (key) accounts.logout(key);
    } else if (session && matchesSessionServer(session, config)) {
      app.sessionRollout?.forget(session);
      if (session.refreshToken) void abs.logout(session.refreshToken).catch(() => {});
    }
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: requireAuth }, async (request, reply) => {
    const session = request.session!;
    if (standalone) return { user: session.user };
    try {
      if (await abs.sessionIsValid(session.absToken)) return { user: session.user };
      app.sessionRollout?.forget(session);
      const refreshed = await renew(session, true);
      if (refreshed) {
        await app.sessionRollout?.observe(refreshed).catch(() => request.log.warn('Unable to record listener rollout.'));
        setSessionCookie(reply, refreshed, config);
        return { user: refreshed.user };
      }
      return reply.code(401).send({ error: 'Sign in again to reconnect' });
    } catch {
      return reply.code(503).send({ error: 'Audiobookshelf is unavailable' });
    }
  });
}

export function registerAccountRoutes(
  app: FastifyInstance, accounts: Accounts, preHandler: preHandlerHookHandler, standalone: boolean
) {
  app.get('/api/owner/accounts', { preHandler }, async () => ({ accounts: accounts.list() }));
  const issue = (reply: FastifyReply, generate: () => string) => {
    if (!standalone) return reply.code(409).send({ error: 'Local sign-in is not enabled yet.' });
    try {
      return { code: generate() };
    } catch (error) {
      if (error instanceof AccountConflict) return reply.code(409).send({ error: error.message });
      throw error;
    }
  };
  app.post<{ Body: { username?: string } }>('/api/owner/accounts', { preHandler, bodyLimit: 1024 },
    async (request, reply) => issue(reply, () => accounts.invite(text(request.body?.username))));
  app.post<{ Params: { id: string } }>('/api/owner/accounts/:id/recovery', { preHandler },
    async (request, reply) => issue(reply, () => accounts.recover(request.params.id)));
}
