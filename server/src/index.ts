import { createRemoteJWKSet } from 'jose';
import { createHandoff } from './apollo.js';
import { type AppDeps, createApp } from './app.js';
import { loadConfig } from './config.js';
import { assertRlsEnforced, createPool } from './db.js';
import { createKeycloak, jwksUrl } from './keycloak.js';
import { createPlaid } from './plaid/client.js';
import { Worker } from './plaid/worker.js';

const config = loadConfig();
const db = createPool(config.databaseUrl);
await assertRlsEnforced(db);

let bank: AppDeps['bank'];
if (config.plaid) {
  const plaid = createPlaid(config.plaid);
  bank = { plaid, worker: new Worker({ config, db, plaid }) };
  bank.worker.start();
} else {
  console.warn('PLAID_CLIENT_ID / PLAID_SECRET are not set: bank linking is disabled');
}

const app = createApp({
  config, db, bank,
  keys: createRemoteJWKSet(new URL(jwksUrl(config.keycloak))),
  keycloak: createKeycloak(config),
  handoff: config.handoff && createHandoff(config.handoff),
});
const server = app.listen(config.port, config.host, () => {
  console.log(`budjit listening on ${config.host}:${config.port} (Plaid: ${config.plaid?.env ?? 'off'}, sign-in: ${config.handoff ? 'Apollo SFS' : 'local'})`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    void (bank?.worker.stop() ?? Promise.resolve()).then(() => db.end()).then(() => process.exit(0));
  });
}
