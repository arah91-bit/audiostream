import { loadConfig } from './config.js';
import { OwnerAccess } from './lib/owner-access.js';

const command = process.argv[2];
if (command === 'code' || command === 'establish') {
  const ownerAccess = new OwnerAccess(loadConfig().dbPath);
  try {
    console.log(command === 'code' ? ownerAccess.issueCode() : ownerAccess.establish());
  } finally {
    ownerAccess.close();
  }
} else {
  console.error('Usage: node server/dist/owner-cli.js <code|establish>');
  process.exitCode = 1;
}
