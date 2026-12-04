import { buildApp } from './app.js';
import { loadConfig, loadLegacyInstallationSettings } from './config.js';

async function main() {
  const config = loadConfig();
  const app = await buildApp({
    config,
    initialInstallationSettings: loadLegacyInstallationSettings(config.dbPath),
    logger: true,
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
