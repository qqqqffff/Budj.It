export interface PlaidConfig {
  clientId: string;
  secret: string;
  env: 'sandbox' | 'production';
  webhookUrl?: string;
  redirectUri?: string;
  /** Manual refreshes ask the bank for live data (billed per call by Plaid). */
  liveRefresh: boolean;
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
  /** AES-256 key sealing Plaid access tokens and session refresh tokens. */
  tokenKey: Buffer;
  /** Undefined disables bank linking; everything else keeps working. */
  plaid?: PlaidConfig;
  /** Directory of the built web app; undefined in development (Vite serves it). */
  webDir?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`missing required environment variable ${name}`);
    return value;
  };
  const url = (name: string) => required(name).replace(/\/+$/, '');

  const tokenKey = Buffer.from(required('TOKEN_ENCRYPTION_KEY'), 'base64');
  if (tokenKey.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be base64 of 32 bytes');

  const publicUrl = url('PUBLIC_URL');
  const clientId = env.KEYCLOAK_CLIENT_ID || 'budjit';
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
    tokenKey,
    plaid: loadPlaid(env, publicUrl),
    webDir: env.WEB_DIR || undefined,
  };
}

function loadPlaid(env: NodeJS.ProcessEnv, publicUrl: string): PlaidConfig | undefined {
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) return undefined;
  const plaidEnv = env.PLAID_ENV || 'sandbox';
  if (plaidEnv !== 'sandbox' && plaidEnv !== 'production') {
    throw new Error('PLAID_ENV must be sandbox or production');
  }
  // Plaid can only reach, and only redirects to, a public HTTPS origin.
  const https = publicUrl.startsWith('https://');
  return {
    clientId: env.PLAID_CLIENT_ID,
    secret: env.PLAID_SECRET,
    env: plaidEnv,
    webhookUrl: https ? `${publicUrl}/api/v1/webhooks/plaid` : undefined,
    redirectUri: https ? `${publicUrl}/plaid-oauth` : undefined,
    liveRefresh: env.PLAID_LIVE_REFRESH !== 'false',
  };
}
