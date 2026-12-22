import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { listAudiobookLibraries } from '../lib/audiobookshelf-connection.js';
import QRCode from 'qrcode';
import { ConfigurationError, type InstallationConfiguration } from '../lib/installation-configuration.js';

export function registerOwnerConfigurationRoutes(
  app: FastifyInstance,
  configuration: InstallationConfiguration,
  preHandler: preHandlerHookHandler,
  standalone = false, allowSource = true,
): void {
  app.get('/api/owner/configuration', { preHandler }, async () => configuration.view());
  app.get('/api/owner/configuration/pairing-qr', { preHandler }, async (_request, reply) => {
    const { listenerUrl } = configuration.snapshot();
    if (!listenerUrl) return reply.code(404).send({ error: 'Set a listener URL first.' });
    const image = await QRCode.toBuffer(listenerUrl, { type: 'png' });
    return reply.type('image/png').send(image);
  });
  if (!standalone) app.post<{ Body: { absUrl?: string; absApiKey?: string } }>(
    '/api/owner/configuration/audiobookshelf/libraries',
    { preHandler, bodyLimit: 16_384 },
    async (request, reply) => {
      try {
        const libraries = await listAudiobookLibraries(
          request.body?.absUrl, request.body?.absApiKey, configuration.snapshot(),
        );
        return { libraries };
      } catch (error) {
        if (!(error instanceof ConfigurationError)) throw error;
        return reply.code(400).send({ error: error.message });
      }
    },
  );
  app.patch('/api/owner/configuration', { preHandler, bodyLimit: 128_000 }, async (request, reply) => {
    try {
      const keys = Object.keys(request.body ?? {});
      if (keys.some(key => (standalone && key.startsWith('abs')) || (!allowSource && key.startsWith('spokarr')))) {
        return reply.code(400).send({ error: 'Integration unavailable in this installation.' });
      }
      await configuration.update(request.body);
      return configuration.view();
    } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error;
      request.log.warn(error.toJSON(), 'Rejected owner configuration');
      return reply.code(400).send({
        error: `${error.file} (${error.setting}) — ${error.message}`,
        diagnostic: error.toJSON(),
      });
    }
  });
}
