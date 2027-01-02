// Needs a disposable Postgres: TEST_DATABASE_URL must be a superuser URL, used to
// apply the migrations. Integration suites are skipped when it is unset.
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { type Handoff, HandoffRejected } from '../src/apollo.js';
import { createApp } from '../src/app.js';
import type { SignedIn } from '../src/auth.js';
import type { Config } from '../src/config.js';
import { Keyring } from '../src/crypto.js';
import { assertRlsEnforced, createPool } from '../src/db.js';
import { GrantRejected, type Keycloak, type Tokens } from '../src/keycloak.js';
import type { Plaid } from '../src/plaid/client.js';
import { type Banks, Worker } from '../src/plaid/worker.js';

export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const skip = !ADMIN_URL && 'TEST_DATABASE_URL not set';
export const ALICE = '11111111-1111-4111-8111-111111111111';
export const BOB = '22222222-2222-4222-8222-222222222222';
export const ORIGIN = 'https://budjit.test';
export const ISSUER = 'https://auth.test/realms/test';

export const APOLLO_LOGIN = 'https://apollo.test/login';
export const MIGRATIONS = new URL('../db/migrations/', import.meta.url);

/**
 * `apollo`: sign in through a fake Apollo SFS handoff instead of Budj.It's own form.
 * `mfa`: and refuse sign-ins without a second factor.
 * `bank: false`: run the app as if Plaid were not configured.
 * `production`: Plaid's production environment, which admins can then switch to.
 */
export async function startHarness(plaid: Plaid = {} as Plaid, options: { apollo?: boolean; mfa?: boolean; bank?: false; production?: Plaid } = {}) {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  const files = readdirSync(MIGRATIONS).sort();
  // Twice, because every deploy re-applies every file.
  for (const file of [...files, ...files]) await admin.query(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
  await admin.query("ALTER ROLE budjit_api PASSWORD 'test'");
  // What a test inserts by hand belongs to the sandbox, like what the app stores.
  await admin.query("SET app.environment = 'sandbox'");
  await admin.query('TRUNCATE budgets, goals, connections, sessions, terms_acceptances, visits, security_events CASCADE');

  const appUrl = new URL(ADMIN_URL!);
  appUrl.username = 'budjit_api';
  appUrl.password = 'test';
  const db = createPool(appUrl.toString());
  await assertRlsEnforced(db);

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: 'RS256' }] });
  const sign = (sub: string, claims = {}, aud = 'budjit') =>
    new SignJWT({ iss: ISSUER, typ: 'Bearer', preferred_username: 'alice', realm_access: { roles: ['admin'] }, ...claims })
      .setProtectedHeader({ alg: 'RS256' }).setSubject(sub).setAudience(aud).setExpirationTime('5m').sign(privateKey);

  // Like the real realm, each refresh token works exactly once.
  const live = new Set<string>();
  const issued = {
    count: 0, roles: ['admin'],
    /** Runs while a renewal is waiting for Keycloak. */
    duringRefresh: async () => {},
  };
  const issue = async (): Promise<Tokens> => {
    const refresh_token = randomUUID();
    live.add(refresh_token);
    return { access_token: await sign(ALICE, { realm_access: { roles: issued.roles } }), refresh_token, expires_in: 300, refresh_expires_in: 86400 };
  };
  const keycloak: Keycloak = {
    password: async (_user, password) => {
      if (password !== 'right') throw new GrantRejected();
      return issue();
    },
    refresh: async (token) => {
      issued.count++;
      if (!live.delete(token)) throw new GrantRejected();
      await issued.duringRefresh();
      return issue();
    },
    code: async () => issue(),
    logout: async (token) => void live.delete(token),
    authorizeUrl: (provider, state) => `https://auth.test/${provider}?state=${state}`,
  };

  const tokenKey = randomBytes(32);
  const config: Config = {
    host: '127.0.0.1', port: 0, databaseUrl: '', publicUrl: ORIGIN,
    keycloak: { internalUrl: '', publicUrl: 'https://auth.test', realm: 'test', clientId: 'budjit', clientSecret: '' },
    audiences: ['budjit'], requiredRole: 'admin', mfaRequired: options.mfa ?? false, tokenKeys: new Keyring(tokenKey),
    plaid: { clientId: '', secret: '', env: 'sandbox', webhookUrl: `${ORIGIN}/hook`, liveRefresh: true },
    environment: 'sandbox',
    accountDeletionCheck: false,
  };
  // Like Apollo: each code is redeemable once.
  const codes = new Map<string, SignedIn>();
  let handoff: Handoff | undefined;
  if (options.apollo || options.mfa) {
    config.handoff = {
      loginUrl: APOLLO_LOGIN, redeemUrl: 'http://apollo.test/redeem', secret: 'x', sessionSeconds: 3600,
      mfaSetupUrl: 'https://apollo.test/client/profile?section=mfa',
    };
    handoff = {
      redeem: async (code) => {
        const who = codes.get(code);
        if (!who) throw new HandoffRejected('unknown code');
        codes.delete(code);
        return who;
      },
    };
  }
  if (options.production) config.otherPlaid = { ...config.plaid!, env: 'production', webhookUrl: `${ORIGIN}/production-hook` };
  const sandbox = { config, db, plaid, environment: 'sandbox' as const };
  const worker = new Worker(sandbox);
  const banks: Banks = options.bank === false ? {} : { sandbox: { ...sandbox, worker } };
  if (options.production) {
    const deps = { config, db, plaid: options.production, environment: 'production' as const };
    banks.production = { ...deps, worker: new Worker(deps) };
  }
  const server = createApp({ config, db, keys, keycloak, handoff, banks }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

  async function call(user: string, method: string, path: string, body?: unknown, token?: string) {
    const res = await fetch(url + path, {
      method,
      headers: { authorization: `Bearer ${token ?? (await sign(user))}`, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  }

  /** Accepts the current terms, as the website does before linking a bank. */
  const acceptTerms = async (user: string) =>
    call(user, 'POST', '/terms/acceptance', { version: (await call(user, 'GET', '/terms')).body.version });

  /** What was recorded so far, oldest first. */
  const events = async () =>
    (await admin.query('SELECT event, user_id, connection_id, host(ip) AS ip FROM security_events ORDER BY id')).rows;

  return {
    acceptTerms, events, live, admin, db, config, tokenKey, worker, banks, url, sign, call, issued, codes,
    stop: async () => {
      server.close();
      await worker.stop();
      await banks.production?.worker.stop();
      await db.end();
      await admin.end();
    },
  };
}
export type Harness = Awaited<ReturnType<typeof startHarness>>;
