import type { GroupingCorrection } from '@audiostream/shared';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { GroupingCorrectionStore } from '../db/grouping-correction-store.js';
import { dedupeAbsItems, discoverySearchCandidates, searchDiscoveryLibrary, searchOptionalCatalogs, type OptionalCatalog } from '../services/catalog.js';
import { discoveryGroupingPreview } from '../services/discovery-grouping.js';

const url = '/api/owner/grouping';
const keyList = {
  type: 'array', minItems: 1, maxItems: 250, uniqueItems: true,
  items: { type: 'string', pattern: '^[0-9a-f]{64}$' },
};

export function registerGroupingCorrectionRoutes(
  app: FastifyInstance,
  requireOwner: preHandlerHookHandler,
  store: GroupingCorrectionStore,
  abs: AbsClient,
  spokarr: SpokarrClient,
  catalogs: readonly OptionalCatalog[],
  configuredAbsKey: () => string,
): void {
  app.get<{ Querystring: { q: string; compare?: string } }>(
    url,
    {
      preHandler: requireOwner,
      schema: { querystring: {
        type: 'object', required: ['q'], properties: { q: { type: 'string', maxLength: 500 }, compare: { type: 'string', maxLength: 500 } },
      } },
    },
    async (request, reply) => {
      const query = request.query.q.trim();
      if (!query) return reply.code(400).send({ error: 'Enter a book title to search.' });
      const token = request.session?.absToken || configuredAbsKey();
      const queries = [...new Set([query, request.query.compare?.trim()].filter((value): value is string => Boolean(value)))];
      const results = await Promise.all(queries.map(async (term) => {
        const [library, spokarrBooks, additional] = await Promise.all([
          token ? searchDiscoveryLibrary(abs, token, term).catch((err) => {
            request.log.warn({ err }, 'Owner Audiobookshelf search failed');
            return null;
          }) : null,
          spokarr.search(term, 50).catch(() => []),
          searchOptionalCatalogs(catalogs, term),
        ]);
        return { library, spokarrBooks, additional };
      }));
      const library = dedupeAbsItems(results.flatMap((result) => result.library ?? []));
      const spokarrBooks = results.flatMap((result) => result.spokarrBooks);
      const additional = [...new Map(results.flatMap((result) => result.additional).map((candidate) => [
        JSON.stringify([candidate.book.id, candidate.book.editions.map(({ id }) => id), candidate.book.defaultEdition.id]),
        candidate,
      ])).values()];
      return {
        libraryAvailable: results.every((result) => result.library !== null),
        items: discoveryGroupingPreview(discoverySearchCandidates(library, spokarrBooks, additional), store),
      };
    },
  );

  app.post<{ Body: GroupingCorrection }>(
    url,
    {
      preHandler: requireOwner,
      schema: { body: {
        type: 'object', required: ['operation', 'left', 'right'],
        properties: { operation: { type: 'string', enum: ['combine', 'separate'] }, left: keyList, right: keyList },
      } },
    },
    async (request, reply) => {
      const { left, right } = request.body;
      const selected = new Set(left);
      if (right.some((key) => selected.has(key))) {
        return reply.code(400).send({ error: 'Choose two distinct sets of recordings.' });
      }
      store.save(request.body);
      return { ok: true };
    },
  );
}
