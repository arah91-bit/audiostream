import { qualityRuleIds, type QualityProfiles } from '@audiostream/shared';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { QualityProfileStore } from '../db/quality-profile-store.js';

const body = {
  type: 'object',
  required: ['activeProfileId', 'profiles'],
  properties: {
    activeProfileId: { type: 'string' },
    profiles: {
      type: 'array', minItems: 1, maxItems: 50,
      items: {
        type: 'object',
        required: ['id', 'name', 'preferInstantPlayback', 'rules'],
        properties: {
          id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' },
          name: { type: 'string', minLength: 1, maxLength: 80 },
          preferInstantPlayback: { type: 'boolean' },
          rules: {
            type: 'array', minItems: qualityRuleIds.length, maxItems: qualityRuleIds.length,
            items: {
              type: 'object',
              required: ['id', 'enabled'],
              properties: {
                id: { type: 'string', enum: qualityRuleIds },
                enabled: { type: 'boolean' },
              },
            },
          },
        },
      },
    },
  },
};

export function registerQualityProfileRoutes(
  app: FastifyInstance,
  store: QualityProfileStore,
  preHandler: preHandlerHookHandler,
): void {
  const url = '/api/owner/quality-profiles';
  app.get(url, { preHandler }, async () => store.read());
  app.put<{ Body: QualityProfiles }>(url, { preHandler, schema: { body } }, async (request, reply) => {
    const activeProfileId = request.body.activeProfileId;
    const profiles = request.body.profiles.map(({ id, name, preferInstantPlayback, rules }) => ({
      id, name: name.trim(), preferInstantPlayback,
      rules: rules.map(({ id, enabled }) => ({ id, enabled })),
    }));
    const ids = new Set(profiles.map(({ id }) => id));
    const names = new Set(profiles.map(({ name }) => name.toLowerCase()));
    if (!ids.has(activeProfileId) || ids.size !== profiles.length || names.size !== profiles.length ||
      profiles.some(({ name, rules }) => !name || new Set(rules.map(({ id }) => id)).size !== qualityRuleIds.length)) {
      return reply.code(400).send({ error: 'Give each profile a unique name and ID, list each quality rule once, and select an active profile.' });
    }
    const settings = { activeProfileId, profiles };
    store.save(settings);
    return settings;
  });
}
