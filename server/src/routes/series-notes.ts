import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { SeriesNotesStore } from '../db/series-notes-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Registers per-user shared per-series character glossary endpoints backed by SQLite.
 */
export function registerSeriesNotesRoutes(
  app: FastifyInstance,
  store: SeriesNotesStore,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get<{ Querystring: { series?: string } }>(
    '/api/series-notes',
    { preHandler: requireAuth },
    async (request) => {
      const userId = request.session!.user.id;
      const series = request.query?.series?.trim();
      const notes = series ? store.listBySeries(userId, series) : store.listAll(userId);
      return { notes };
    }
  );

  app.post('/api/series-notes', { preHandler: requireAuth }, async (request, reply) => {
    if (!isObject(request.body)) {
      return reply.code(400).send({ error: 'Request body must be a JSON object' });
    }
    const { seriesName, name, role, notes } = request.body;
    if (typeof seriesName !== 'string' || !seriesName.trim()) {
      return reply.code(400).send({ error: 'seriesName is required' });
    }
    if (typeof name !== 'string' || !name.trim()) {
      return reply.code(400).send({ error: 'name is required' });
    }
    if (role !== undefined && typeof role !== 'string') {
      return reply.code(400).send({ error: 'role must be a string' });
    }
    if (notes !== undefined && typeof notes !== 'string') {
      return reply.code(400).send({ error: 'notes must be a string' });
    }

    const userId = request.session!.user.id;
    const note = store.create(userId, {
      seriesName,
      name,
      role: typeof role === 'string' ? role : '',
      notes: typeof notes === 'string' ? notes : '',
    });
    return reply.code(201).send({ note });
  });

  app.put<{ Params: { id: string } }>(
    '/api/series-notes/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const id = decodeURIComponent(request.params.id).trim();
      if (!id) {
        return reply.code(400).send({ error: 'id is required' });
      }
      if (!isObject(request.body)) {
        return reply.code(400).send({ error: 'Request body must be a JSON object' });
      }
      const { name, role, notes } = request.body;
      if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
        return reply.code(400).send({ error: 'name must be a non-empty string' });
      }
      if (role !== undefined && typeof role !== 'string') {
        return reply.code(400).send({ error: 'role must be a string' });
      }
      if (notes !== undefined && typeof notes !== 'string') {
        return reply.code(400).send({ error: 'notes must be a string' });
      }

      const userId = request.session!.user.id;
      const updated = store.update(userId, id, {
        ...(typeof name === 'string' ? { name } : {}),
        ...(typeof role === 'string' ? { role } : {}),
        ...(typeof notes === 'string' ? { notes } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'Character note not found' });
      }
      return { note: updated };
    }
  );

  app.delete<{ Params: { id: string } }>(
    '/api/series-notes/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const id = decodeURIComponent(request.params.id).trim();
      if (!id) {
        return reply.code(400).send({ error: 'id is required' });
      }
      const userId = request.session!.user.id;
      const removed = store.remove(userId, id);
      if (!removed) {
        return reply.code(404).send({ error: 'Character note not found' });
      }
      return { ok: true };
    }
  );
}
