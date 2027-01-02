import { createRemoteJWKSet } from 'jose';
import { createHandoff } from './apollo.js';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { assertRlsEnforced, createPool, ENVIRONMENTS } from './db.js';
import { createDirectory, createKeycloak, jwksUrl } from './keycloak.js';
import { Maintenance } from './maintenance.js';
import { createPlaids } from './plaid/client.js';
import { type Banks, Worker } from './plaid/worker.js';

const config = loadConfig();
const db = createPool(config.databaseUrl);
await assertRlsEnforced(db);

const plaids = createPlaids(config);
const banks: Banks = {};
for (const environment of ENVIRONMENTS) {
  const plaid = plaids[environment];
  if (!plaid) continue;
  const deps = { config, db, plaid, environment };
  const worker = new Worker(deps);
  banks[environment] = { ...deps, worker };
  worker.start();
}
if (!config.plaid) {
  console.warn('PLAID_CLIENT_ID / PLAID_SECRET are not set: bank linking is disabled');
}

const maintenance = new Maintenance(
  { db, tokenKeys: config.tokenKeys, plaids },
  config.accountDeletionCheck ? createDirectory(config) : undefined,
);
maintenance.start();

const app = createApp({
  config, db, banks,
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
    void Promise.all([...Object.values(banks).map((b) => b.worker.stop()), maintenance.stop()]).then(() => db.end()).then(() => process.exit(0));
  });
}
