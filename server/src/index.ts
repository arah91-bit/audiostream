import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { AbsClient } from './clients/abs.js';
import { SpokarrClient } from './clients/spokarr.js';
import { loadConfig } from './config.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerLibraryRoutes } from './routes/library.js';
import { registerPlayerRoutes } from './routes/player.js';
import { GrabOrchestrator } from './services/orchestrator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const config = loadConfig();
  const app = Fastify({ logger: true });

  await app.register(cookie);

  const abs = new AbsClient(config.absUrl, config.absLibraryId);
  const spokarr = new SpokarrClient(
    config.spokarrUrl,
    config.spokarrAdminUser,
    config.spokarrAdminPass
  );
  const orchestrator = new GrabOrchestrator(spokarr, config.pushbulletApiKey);

  app.get('/api/health', async () => ({ ok: true }));

  registerAuthRoutes(app, abs, config);
  registerLibraryRoutes(app, abs, spokarr, config);
  registerJobRoutes(app, orchestrator, config);
  registerPlayerRoutes(app, abs, config);

  const webDist = path.resolve(__dirname, '../../web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  await app.listen({ port: config.port, host: '0.0.0.0' });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
