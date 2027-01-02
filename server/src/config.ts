import { readFileSync } from 'node:fs';
import { Keyring } from './crypto.js';
import type { Environment } from './db.js';

export interface PlaidConfig {
  clientId: string;
  secret: string;
  env: Environment;
  webhookUrl?: string;
  redirectUri?: string;
  /** Manual refreshes ask the bank for live data (billed per call by Plaid). */
  liveRefresh: boolean;
}

/** Sign-in through Apollo SFS's login page (see auth_handoff.md). */
export interface HandoffConfig {
  /** Apollo's login page, e.g. https://apollo-sfs.com/login */
  loginUrl: string;
  /** Apollo's server-to-server redeem endpoint on the Swarm network. */
  redeemUrl: string;
  /** HANDOFF_BUDJIT_SECRET from Apollo's .env. */
  secret: string;
  /** How long a session made from a handoff lasts; roles are re-read at the next handoff. */
  sessionSeconds: number;
  /** Where people set up multi-factor sign-in, on Apollo's site. */
  mfaSetupUrl?: string;
}

export interface Config {
  host: string;
  port: number;
  databaseUrl: string;
  /** Browser-facing origin, e.g. https://budjit.apollo-sfs.com */
  publicUrl: string;
  keycloak: {
    internalUrl: string;
    publicUrl: string;
    realm: string;
    clientId: string;
    clientSecret: string;
  };
  /** Accepted `aud` values for Bearer tokens (native apps). */
  audiences: string[];
  /** Realm role needed to use the app. Empty string allows any signed-in user. */
  requiredRole: string;
  /** Seals Plaid access tokens, session refresh tokens and sign-in cookies. */
  tokenKeys: Keyring;
  /** Undefined disables bank linking; everything else keeps working. */
  plaid?: PlaidConfig;
  /** The environment admins can switch their own session to. Undefined turns that off. */
  otherPlaid?: PlaidConfig;
  /** Plaid's environment for everyone who has not switched. Also set without Plaid, as budgets belong to one too. */
  environment: Environment;
  /**
   * Undefined in development: Budj.It then shows its own sign-in form. When set,
   * Apollo's login page is the only way in for the website.
   */
  handoff?: HandoffConfig;
  /** Refuse everyone whose sign-in had no second factor (budjit_mfa_requirement.md). */
  mfaRequired: boolean;
  /**
   * Erase the data of people whose Apollo SFS account no longer exists. Needs
   * Budj.It's Keycloak service account to hold realm-management's view-users.
   */
  accountDeletionCheck: boolean;
  /** Directory of the built web app; undefined in development (Vite serves it). */
  webDir?: string;
}

/** Each of these can also be given as NAME_FILE, the path of a file holding the value. */
const SECRETS = ['DATABASE_URL', 'KEYCLOAK_CLIENT_SECRET', 'TOKEN_ENCRYPTION_KEY', 'TOKEN_ENCRYPTION_OLD_KEYS', 'PLAID_SECRET', 'PLAID_OTHER_SECRET', 'HANDOFF_SECRET'];
/** Empty is a normal state for these, so the deploy can always mount their file. */
const MAY_BE_EMPTY = ['TOKEN_ENCRYPTION_OLD_KEYS', 'PLAID_OTHER_SECRET'];

export function loadConfig(processEnv: NodeJS.ProcessEnv = process.env): Config {
  const env = withSecretFiles(processEnv);
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`missing required environment variable ${name}`);
    return value;
  };
  const url = (name: string) => required(name).replace(/\/+$/, '');

  const publicUrl = url('PUBLIC_URL');
  const clientId = env.KEYCLOAK_CLIENT_ID || 'budjit';
  const handoff = loadHandoff(env);
  // Without this, losing the settings would quietly bring back the development sign-in form.
  if (env.NODE_ENV === 'production' && !handoff) {
    throw new Error('production needs APOLLO_LOGIN_URL, APOLLO_HANDOFF_URL and HANDOFF_SECRET');
  }
  const mfaRequired = flag(env, 'MFA_REQUIRED', false);
  // Only Apollo can report a second factor, and people need a way to set one up.
  if (mfaRequired && !handoff?.mfaSetupUrl) {
    throw new Error('MFA_REQUIRED needs the Apollo sign-in settings and APOLLO_MFA_SETUP_URL');
  }
  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8090),
    databaseUrl: required('DATABASE_URL'),
    publicUrl,
    keycloak: {
      internalUrl: url('KEYCLOAK_INTERNAL_URL'),
      publicUrl: url('KEYCLOAK_PUBLIC_URL'),
      realm: required('KEYCLOAK_REALM'),
      clientId,
      clientSecret: required('KEYCLOAK_CLIENT_SECRET'),
    },
    audiences: (env.BEARER_AUDIENCES || clientId).split(',').map((s) => s.trim()).filter(Boolean),
    requiredRole: env.REQUIRED_ROLE ?? 'admin',
    tokenKeys: loadKeys(required('TOKEN_ENCRYPTION_KEY'), env.TOKEN_ENCRYPTION_OLD_KEYS),
    ...loadPlaid(env, publicUrl),
    handoff,
    mfaRequired,
    accountDeletionCheck: flag(env, 'ACCOUNT_DELETION_CHECK', false),
    webDir: env.WEB_DIR || undefined,
  };
}

function loadKeys(current: string, old = ''): Keyring {
  const key = (name: string, text: string) => {
    // Buffer.from skips what is not base64, which would hide a wrong separator or a damaged key.
    if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) throw new Error(`${name} must be base64 of 32 bytes`);
    return Buffer.from(text, 'base64');
  };
  return new Keyring(
    key('TOKEN_ENCRYPTION_KEY', current.trim()),
    old.split(',').map((s) => s.trim()).filter(Boolean).map((s) => key('each of TOKEN_ENCRYPTION_OLD_KEYS', s)),
  );
}

function withSecretFiles(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of SECRETS) {
    const file = env[`${name}_FILE`];
    if (!file) continue;
    if (env[name]) throw new Error(`set ${name} or ${name}_FILE, not both`);
    let value: string;
    try {
      value = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    } catch (err) {
      throw new Error(`cannot read ${name}_FILE: ${(err as NodeJS.ErrnoException).code}`);
    }
    if (!value && !MAY_BE_EMPTY.includes(name)) throw new Error(`${name}_FILE is empty`);
    out[name] = value;
  }
  return out;
}

/** A switch that must not be misread: a typo stops the server. */
function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name] || String(fallback);
  if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false`);
  return value === 'true';
}

function loadHandoff(env: NodeJS.ProcessEnv): HandoffConfig | undefined {
  const names = ['APOLLO_LOGIN_URL', 'APOLLO_HANDOFF_URL', 'HANDOFF_SECRET'] as const;
  const set = names.filter((name) => env[name]);
  if (set.length === 0) return undefined;
  if (set.length !== names.length) throw new Error(`set all of ${names.join(', ')} or none of them`);
  const url = (name: string) => {
    const value = new URL(env[name]!);
    if (value.protocol !== 'https:' && value.protocol !== 'http:') throw new Error(`${name} must be an http(s) URL`);
    return value.toString();
  };
  return {
    loginUrl: url('APOLLO_LOGIN_URL'),
    redeemUrl: url('APOLLO_HANDOFF_URL'),
    secret: env.HANDOFF_SECRET!,
    // Apollo repeats the handoff without a prompt while its own session lives, and
    // refuses banned users, so this is also how long a ban or lost role can go unnoticed.
    sessionSeconds: 3600,
    mfaSetupUrl: env.APOLLO_MFA_SETUP_URL ? url('APOLLO_MFA_SETUP_URL') : undefined,
  };
}

function loadPlaid(env: NodeJS.ProcessEnv, publicUrl: string): Pick<Config, 'plaid' | 'otherPlaid' | 'environment'> {
  const plaidEnv = env.PLAID_ENV || 'sandbox';
  if (plaidEnv !== 'sandbox' && plaidEnv !== 'production') {
    throw new Error('PLAID_ENV must be sandbox or production');
  }
  // Plaid can only reach, and only redirects to, a public HTTPS origin.
  const https = publicUrl.startsWith('https://');
  const plaid = (secret: string | undefined, of: Environment): PlaidConfig | undefined => (env.PLAID_CLIENT_ID && secret ? {
    clientId: env.PLAID_CLIENT_ID,
    secret,
    env: of,
    // A query, as nginx opens exactly this path to Plaid.
    webhookUrl: https ? `${publicUrl}/api/v1/webhooks/plaid?environment=${of}` : undefined,
    redirectUri: https ? `${publicUrl}/plaid-oauth` : undefined,
    liveRefresh: env.PLAID_LIVE_REFRESH !== 'false',
  } : undefined);
  const main = plaid(env.PLAID_SECRET, plaidEnv);
  return {
    environment: plaidEnv,
    plaid: main,
    otherPlaid: main && plaid(env.PLAID_OTHER_SECRET, plaidEnv === 'sandbox' ? 'production' : 'sandbox'),
  };
}
