import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { validDeliveryUrl } from '../services/anna-delivery.js';
import type { EbookImports } from '../services/ebook-imports.js';

type ManualImport = { userId: string; bookId: string; updatedAt: number; url: string };

export function registerOwnerEbookRoutes(app: FastifyInstance, imports: EbookImports, preHandler: preHandlerHookHandler) {
  app.get('/api/owner/ebooks', { preHandler }, async () => ({ items: imports.unresolved() }));

  app.post<{ Body: ManualImport }>('/api/owner/ebooks/import', { preHandler, bodyLimit: 16_384 }, async (request, reply) => {
    const { userId, bookId, updatedAt, url } = request.body ?? {};
    if (typeof userId !== 'string' || !userId || typeof bookId !== 'string' || !bookId ||
        !Number.isSafeInteger(updatedAt)) {
      return reply.code(400).send({ error: 'Select an unresolved ebook import.' });
    }
    const link = typeof url === 'string' && url.length <= 8192 && /^https:\/\//i.test(url) && URL.parse(url);
    if (!link || !validDeliveryUrl(link)) {
      return reply.code(400).send({ error: 'Enter a direct HTTPS link to a public host without credentials or a custom port.' });
    }
    const result = await imports.importUrl(userId, bookId, updatedAt, link);
    if (result === 'conflict') {
      return reply.code(409).send({ error: 'This import changed or is already in progress. Refresh the list.' });
    }
    if (result === 'invalid') {
      return reply.code(422).send({ error: 'Could not import this file. Use a direct public link to a readable EPUB or PDF up to 64 MiB, without redirects.' });
    }
    return { format: result };
  });
}
