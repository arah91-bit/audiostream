import { rankedAudioFormats, qualityRuleIds, type QualityProfiles } from '@audiostream/shared';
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
          productionPreference: {type:'string', enum:['either','standard','dramatized']},
          preferredBitrateKbps: {type:'integer', minimum:0, maximum:2000},
          languageRanks: {type:'object',minProperties:1,maxProperties:80,patternProperties:{'^[a-z]{2,3}$':{type:'integer',minimum:1,maximum:50}},additionalProperties:false},
          fallbackLanguage:{type:'string',pattern:'^[a-z]{2,3}$'}, inferTitleLanguage:{type:'boolean'},
          preferredLanguage: {type:'string', maxLength:80},
          preferredNarrator: {type:'string', maxLength:160},
          preferUnabridged: { type: 'boolean' },
          formatPriorities: { type: 'object', additionalProperties: false,
            properties: Object.fromEntries(rankedAudioFormats.map(format => [format, {type:'integer', minimum:1, maximum:50}])) },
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
  app.get('/api/owner/assigned-profiles', {preHandler}, async () => store.assignments());
  app.put<{Params:{id:string}; Body:{profileId:string}}>('/api/owner/assigned-profiles/:id', {preHandler}, async (request,reply) => {
    const profile = store.read().profiles.find(item => item.id === request.body?.profileId);
    if (!profile) return reply.code(400).send({error:'Choose a saved profile.'});
    if (!store.reassign(request.params.id,profile)) return reply.code(404).send({error:'Recording not found.'});
    return {ok:true};
  });
  app.get(url, { preHandler }, async () => store.read());
  app.put<{ Body: QualityProfiles }>(url, { preHandler, schema: { body } }, async (request, reply) => {
    const activeProfileId = request.body.activeProfileId;
    const profiles = request.body.profiles.map(({ id, name, preferInstantPlayback, rules, preferUnabridged, formatPriorities, productionPreference, preferredBitrateKbps, preferredLanguage, languageRanks, fallbackLanguage, inferTitleLanguage, preferredNarrator }) => ({
      id, name: name.trim(), preferInstantPlayback, preferUnabridged, formatPriorities, productionPreference, preferredBitrateKbps, preferredLanguage, languageRanks, fallbackLanguage, inferTitleLanguage, preferredNarrator,
      rules: rules.map(({ id, enabled }) => ({ id, enabled })),
    }));
    if (profiles.some(p => p.languageRanks && !Object.hasOwn(p.languageRanks,p.fallbackLanguage ?? 'en')))
      return reply.code(400).send({error:'Include the fallback language in the allowed language list.'});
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
