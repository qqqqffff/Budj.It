import { decodeJwt } from 'jose';
import type { Config } from './config.js';
import { HttpError } from './errors.js';

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  refresh_expires_in: number;
}

/** Keycloak refused the credentials, code or refresh token. */
export class GrantRejected extends Error {}

export interface Keycloak {
  password(username: string, password: string): Promise<Tokens>;
  refresh(refreshToken: string): Promise<Tokens>;
  code(code: string, codeVerifier: string): Promise<Tokens>;
  logout(refreshToken: string): Promise<void>;
  authorizeUrl(provider: string, state: string, codeChallenge: string): string;
}

export const jwksUrl = (kc: Config['keycloak']): string =>
  `${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/certs`;

export function createKeycloak(config: Config): Keycloak {
  const kc = config.keycloak;
  const oidc = (base: string) => `${base}/realms/${kc.realm}/protocol/openid-connect`;
  const callback = `${config.publicUrl}/api/v1/auth/callback`;

  async function post(path: string, params: Record<string, string>): Promise<Response> {
    try {
      return await fetch(`${oidc(kc.internalUrl)}/${path}`, {
        method: 'POST',
        body: new URLSearchParams({ client_id: kc.clientId, client_secret: kc.clientSecret, ...params }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      console.error('keycloak unreachable:', (err as Error).message);
      throw new HttpError(503, 'sign-in is temporarily unavailable');
    }
  }

  async function grant(params: Record<string, string>): Promise<Tokens> {
    const res = await post('token', { scope: 'openid', ...params });
    if (res.ok) return (await res.json()) as Tokens;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    // invalid_grant is the user's problem; anything else (e.g. a wrong client
    // secret) is a deployment problem and must not look like a bad password.
    if (body.error === 'invalid_grant') throw new GrantRejected(body.error);
    console.error(`keycloak ${params.grant_type} grant failed: ${res.status} ${body.error ?? ''}`);
    throw new HttpError(503, 'sign-in is temporarily unavailable');
  }

  return {
    password: (username, password) => grant({ grant_type: 'password', username, password }),
    refresh: (refresh_token) => grant({ grant_type: 'refresh_token', refresh_token }),
    code: (code, code_verifier) =>
      grant({ grant_type: 'authorization_code', code, code_verifier, redirect_uri: callback }),
    logout: async (refresh_token) => {
      await post('logout', { refresh_token });
    },
    // kc_idp_hint goes straight to the provider: users never see a Keycloak page.
    authorizeUrl: (provider, state, code_challenge) =>
      `${oidc(kc.publicUrl)}/auth?${new URLSearchParams({
        client_id: kc.clientId,
        redirect_uri: callback,
        response_type: 'code',
        scope: 'openid',
        kc_idp_hint: provider,
        state,
        code_challenge,
        code_challenge_method: 'S256',
      })}`,
  };
}

/** Asks Keycloak which accounts are gone. */
export interface Directory {
  /**
   * The IDs Keycloak does not have, and `askedAs`, the ID of our own service
   * account there. Throws unless Keycloak gave a clear answer for every one.
   */
  missing(userIds: string[]): Promise<{ gone: string[]; askedAs: string }>;
}

/**
 * Data is erased on these answers, so anything but a clear one stops the whole
 * question: an error, a timeout, a redirect, an unexpected body. Budj.It's own
 * service account must be found before and after, which rules out a wrong realm,
 * a lost permission (403) and an empty or half-restored Keycloak.
 */
export function createDirectory(config: Config): Directory {
  const kc = config.keycloak;
  const ask = (url: string, init: RequestInit) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });

  return {
    async missing(userIds) {
      const res = await ask(`${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/token`, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: kc.clientId, client_secret: kc.clientSecret }),
      });
      if (!res.ok) throw new Error(`Keycloak refused the service account: ${res.status}`);
      const { access_token } = (await res.json()) as { access_token: string };
      const self = decodeJwt(access_token).sub;
      if (!self) throw new Error('the service account token names no user');

      const exists = async (id: string): Promise<boolean> => {
        const answer = await ask(`${kc.internalUrl}/admin/realms/${kc.realm}/users/${id}`, {
          headers: { authorization: `Bearer ${access_token}`, accept: 'application/json' },
        });
        const body = (await answer.json()) as { id?: string; error?: string };
        if (answer.status === 200 && body.id === id) return true;
        // A wrong path or realm is a 404 too, with other words.
        if (answer.status === 404 && body.error === 'User not found') return false;
        throw new Error(`Keycloak gave no clear answer about a user: ${answer.status}`);
      };
      const assertWorking = async () => {
        if (!(await exists(self))) throw new Error('Keycloak does not find our own service account');
      };

      await assertWorking();
      const gone: string[] = [];
      for (let i = 0; i < userIds.length; i += 10) {
        const batch = userIds.slice(i, i + 10);
        const found = await Promise.all(batch.map(exists));
        gone.push(...batch.filter((_, n) => !found[n]));
      }
      if (gone.length) await assertWorking();
      return { gone, askedAs: self };
    },
  };
}
