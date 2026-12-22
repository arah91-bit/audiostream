import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { BookSettingsStore } from '../db/book-settings-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

export function parseBookSpeed(value: unknown): { valid: true; speed: number | null } | { valid: false; error: string } {
  if (value === null) {
    return { valid: true, speed: null };
  }
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0.5 ||
    value > 3
  ) {
    return { valid: false, error: 'speed must be null or a number between 0.5 and 3' };
  }
  return { valid: true, speed: Math.round(value * 100) / 100 };
}

/**
 * Registers per-LibraryItem playback settings routes backed by SQLite.
 */
export function registerBookSettingsRoutes(
  app: FastifyInstance,
  store: BookSettingsStore,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/book-settings', { preHandler: requireAuth }, async (request) => {
    const userId = request.session!.user.id;
    return { bookSpeeds: store.listSpeeds(userId) };
  });

  app.put<{ Params: { itemId: string }; Body: { speed?: unknown } }>(
    '/api/book-settings/:itemId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const itemId = request.params.itemId.trim();
      if (!itemId) {
        return reply.code(400).send({ error: 'Library item ID is required' });
      }
      if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || request.body.speed === undefined) {
        return reply.code(400).send({ error: 'speed must be null or a number between 0.5 and 3' });
      }
      const parsed = parseBookSpeed(request.body.speed);
      if (!parsed.valid) {
        return reply.code(400).send({ error: parsed.error });
      }
      const userId = request.session!.user.id;
      const updated = store.setSpeed(userId, itemId, parsed.speed);
      return {
        ...updated,
        bookSpeeds: store.listSpeeds(userId),
      };
    }
  );

  app.delete<{ Params: { itemId: string } }>(
    '/api/book-settings/:itemId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const itemId = request.params.itemId.trim();
      if (!itemId) {
        return reply.code(400).send({ error: 'Library item ID is required' });
      }
      const userId = request.session!.user.id;
      store.setSpeed(userId, itemId, null);
      return {
        ok: true,
        bookSpeeds: store.listSpeeds(userId),
      };
    }
  );
}
