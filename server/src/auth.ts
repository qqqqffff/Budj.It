import type { RequestHandler } from 'express';
import { errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Config } from './config.js';
import { HttpError } from './errors.js';
import type { Sessions } from './sessions.js';

export interface Identity {
  /** Keycloak `sub` UUID, the key for every row. */
  userId: string;
  username: string;
  roles: string[];
}

declare global {
  namespace Express {
    interface Request {
      userId: string;
      identity: Identity;
    }
  }
}

export type TokenVerifier = (token: string, audiences: string[]) => Promise<Identity>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Verifies a Keycloak access token's signature, audience, expiry and type. */
export function createVerifier(keys: JWTVerifyGetKey): TokenVerifier {
  return async (token, audiences) => {
    let claims;
    try {
      // `iss` is not checked, matching the platform: it is Keycloak's public
      // hostname, while the signing keys come from the realm's internal URL.
      ({ payload: claims } = await jwtVerify(token, keys, {
        algorithms: ['RS256'],
        audience: audiences,
        requiredClaims: ['exp', 'sub'],
      }));
    } catch (err) {
      // Failing to fetch Keycloak's keys is our problem, not a bad token.
      if (!(err instanceof errors.JOSEError) || err instanceof errors.JWKSTimeout) {
        console.error('could not load Keycloak signing keys:', (err as Error).message);
        throw new HttpError(503, 'sign-in is temporarily unavailable');
      }
      throw new HttpError(401, 'invalid or expired token');
    }
    // ID and refresh tokens are signed by the same realm but are not API credentials.
    if (claims.typ !== 'Bearer' || !UUID.test(claims.sub!)) {
      throw new HttpError(401, 'invalid or expired token');
    }
    return {
      userId: claims.sub!,
      username: String(claims.preferred_username ?? ''),
      roles: (claims.realm_access as { roles?: string[] } | undefined)?.roles ?? [],
    };
  };
}

export function assertAllowed(config: Config, who: Identity): void {
  const role = config.requiredRole;
  if (!role || who.roles.includes(role) || who.roles.includes('admin')) return;
  throw role === 'premium'
    ? new HttpError(402, 'Budj.It needs an Apollo SFS premium subscription')
    : new HttpError(403, 'your account does not have access to Budj.It yet');
}

/** Accepts the web session cookie, or `Authorization: Bearer` from native apps. */
export function requireAuth(config: Config, verify: TokenVerifier, sessions: Sessions): RequestHandler {
  return async (req, _res, next) => {
    const bearer = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
    const who = bearer ? await verify(bearer, config.audiences) : await sessions.resolve(req);
    if (!who) throw new HttpError(401, 'unauthorized');
    if (!bearer) assertSameOrigin(config, req.method, req.get('origin'));
    assertAllowed(config, who);
    req.identity = who;
    req.userId = who.userId;
    next();
  };
}

/**
 * CSRF guard. SameSite=Strict still allows requests from other apollo-sfs.com
 * hosts (same site, different origin), so state changes must match our origin.
 */
export function assertSameOrigin(config: Config, method: string, origin: string | undefined): void {
  if (method === 'GET' || method === 'HEAD') return;
  if (origin !== new URL(config.publicUrl).origin) throw new HttpError(403, 'cross-origin request refused');
}
