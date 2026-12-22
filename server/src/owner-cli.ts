import { loadConfig } from './config.js';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { OwnerAccess } from './lib/owner-access.js';
import { Accounts } from './standalone/accounts.js';

const usage = `Usage: node server/dist/owner-cli.js <command>
  code | establish
  list
  invite <username> | recover <username>
  grant-admin <username> | revoke-admin <username> | disable <username>`;

function run(command: string, args: string[]) {
  const { dbPath } = loadConfig();
  if (command === 'code' || command === 'establish') {
    const ownerAccess = new OwnerAccess(dbPath);
    try {
      console.log(command === 'code' ? ownerAccess.issueCode() : ownerAccess.establish());
    } finally {
      ownerAccess.close();
    }
    return;
  }
  const byName = ['invite', 'recover', 'grant-admin', 'revoke-admin', 'disable'];
  const valid = (command === 'list' && !args.length) || (byName.includes(command) && args.length === 1);
  if (!valid) throw new Error(usage);
  if (!existsSync(dbPath)) throw new Error('Start AudioStream before managing listeners.');
  const db = new DatabaseSync(dbPath);
  try {
    const mode = db.prepare('SELECT mode FROM installation_mode WHERE id = 1').get()?.mode;
    if (mode !== 'standalone' && command !== 'list') {
      throw new Error('During migration use migrate-cli prepare to reserve existing accounts.');
    }
    const accounts = new Accounts(db);
    const [name] = args;
    switch (command) {
      case 'list': console.log(JSON.stringify(accounts.list(), null, 2)); break;
      case 'invite': console.log(accounts.invite(name)); break;
      case 'recover': console.log(accounts.recover(accounts.idFor(name), true)); break;
      case 'disable': accounts.disable(name); break;
      case 'grant-admin': accounts.setAdmin(name, true); break;
      case 'revoke-admin': accounts.setAdmin(name, false); break;
    }
  } finally {
    db.close();
  }
}

try {
  run(process.argv[2], process.argv.slice(3));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Unable to update access.');
  process.exitCode = 1;
}
