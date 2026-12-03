import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { NotesStore } from '../db/notes-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

export function registerNotesRoutes(app: FastifyInstance, store: NotesStore, config: AppConfig): void {
  const requireAuth = makeAuthGuard(config);
  const path = '/api/book-notes';
  const schema = {
    querystring: {
      type: 'object',
      required: ['bookId'],
      properties: { bookId: { type: 'string', pattern: '\\S' } },
    },
  };
  type NoteQuery = { bookId: string };

  app.get<{ Querystring: NoteQuery }>(path, { preHandler: requireAuth, schema }, async (request) => ({
    note: store.get(request.session!.user.id, request.query.bookId),
  }));

  app.put<{ Querystring: NoteQuery; Body: { text?: unknown } }>(path, { preHandler: requireAuth, schema }, async (request, reply) => {
    const text = request.body?.text;
    if (typeof text !== 'string') {
      return reply.code(400).send({ error: 'Note text is required' });
    }
    return { note: store.save(request.session!.user.id, request.query.bookId, text) };
  });

  app.delete<{ Querystring: NoteQuery }>(path, { preHandler: requireAuth, schema }, async (request) => {
    store.remove(request.session!.user.id, request.query.bookId);
    return { ok: true };
  });
}
