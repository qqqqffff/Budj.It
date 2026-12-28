// node dist/revoke-sessions.js <keycloak-sub>: signs a user out of Budj.It everywhere.
// For someone banned in Apollo SFS, or whose sign-in may be in the wrong hands.
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createKeycloak } from './keycloak.js';
import { revokeSessions } from './sessions.js';
import { id } from './validation.js';

const userId = id.safeParse(process.argv[2]);
if (!userId.success) {
  console.error('usage: revoke-sessions <keycloak user id>');
  process.exit(2);
}
const config = loadConfig();
const db = createPool(config.databaseUrl);
const ended = await revokeSessions(config, db, createKeycloak(config), userId.data);
await db.end();
console.log(`done: ${ended} session(s) ended`);
