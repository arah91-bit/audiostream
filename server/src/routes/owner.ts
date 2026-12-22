import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { OWNER_COOKIE_NAME, type OwnerAccess } from '../lib/owner-access.js';

export function registerOwnerRoutes(app: FastifyInstance, ownerAccess: OwnerAccess, preHandler: preHandlerHookHandler): void {
  app.get('/api/owner/session', { preHandler }, async (_request, reply) => {
    return reply.code(204).send();
  });

  app.post<{ Body: { code?: unknown } }>('/api/owner/claim', { bodyLimit: 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const code = request.body?.code;
    const token = typeof code === 'string' && ownerAccess.claim(code.trim());
    if (!token) {
      return reply.code(401).send({ error: 'The owner code is invalid, expired, or already used.' });
    }

    return reply.setCookie(OWNER_COOKIE_NAME, token, {
      path: '/api/owner',
      httpOnly: true,
      sameSite: 'strict',
      secure: request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https',
      maxAge: 30 * 24 * 60 * 60,
    }).code(204).send();
  });
}
