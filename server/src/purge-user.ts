// node dist/purge-user.js <keycloak-sub>: unlinks a user's banks and deletes their data.
// For accounts deleted in Apollo SFS when ACCOUNT_DELETION_CHECK is off or has stopped itself.
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createPlaid } from './plaid/client.js';
import { purgeUser } from './routes/me.js';
import { id } from './validation.js';

const userId = id.safeParse(process.argv[2]);
if (!userId.success) {
  console.error('usage: purge-user <keycloak user id>');
  process.exit(2);
}
const config = loadConfig();
const db = createPool(config.databaseUrl);
await purgeUser(db, config.tokenKeys, config.plaid && createPlaid(config.plaid), userId.data, { event: 'account_deleted' });
await db.end();
console.log('done');
