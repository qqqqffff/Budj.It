import type { RequestHandler } from 'express';
import { errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Config } from './config.js';
import type { Db, Environment } from './db.js';
import { HttpError } from './errors.js';
import { recordEvent } from './events.js';
import { type MfaReport, type MfaState, mfaState } from './mfa.js';
import type { Sessions } from './sessions.js';

export interface Identity {
  /** Keycloak `sub` UUID, the key for every row. */
  userId: string;
  username: string;
  roles: string[];
}

/** Someone's identity with what Apollo reported about their second factor, if anything. */
export interface SignedIn extends Identity {
  mfa?: MfaReport;
  /** Apollo lets this account in without premium (see `mayTest`). */
  testing?: TestingAccess;
  /** What this session was switched to, if anything. */
  environment?: Environment;
}

/**
 * An account that was opened, or given access, while Budj.It was being tested,
 * with a payment that was not real. Apollo decides who has this and for how long.
 */
export interface TestingAccess {
  /** The end of the grace period. Null until the test is over. */
  until: Date | null;
}

declare global {
  namespace Express {
    interface Request {
      userId: string;
      identity: SignedIn;
      /** Whose account data, and from which environment. */
      scope: { userId: string; environment: Environment };
      mfaState: MfaState;
    }
  }
}

export type TokenVerifier = (token: string, audiences: string[]) => Promise<Identity>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Verifies a Keycloak access token's signature, issuer, audience, expiry and type. */
export function createVerifier({ publicUrl, realm }: Config['keycloak'], keys: JWTVerifyGetKey): TokenVerifier {
  // Keycloak names itself by its public address (its KC_HOSTNAME), even though
  // Budj.It asks for tokens and signing keys at the internal one.
  const issuer = `${publicUrl}/realms/${realm}`;
  return async (token, audiences) => {
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(token, keys, {
        algorithms: ['RS256'],
        issuer,
        audience: audiences,
        requiredClaims: ['exp', 'sub'],
      }));
    } catch (err) {
      // Failing to fetch Keycloak's keys is our problem, not a bad token.
      if (!(err instanceof errors.JOSEError) || err instanceof errors.JWKSTimeout) {
        console.error('could not load Keycloak signing keys:', (err as Error).message);
        throw new HttpError(503, 'sign-in is temporarily unavailable');
      }
      // Our own realm signed it, so this is more likely a setting than an attack.
      if (err instanceof errors.JWTClaimValidationFailed && err.claim === 'iss') {
        console.error(`refused a token whose issuer is not ${issuer}: check KEYCLOAK_PUBLIC_URL`);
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

export const isAdmin = (who: Identity) => who.roles.includes('admin');

/**
 * Who gets in without premium: everyone while there are only test banks, and
 * afterwards testing accounts for their grace period. The app asks people to
 * subscribe meanwhile, but lets them go on without.
 */
export function mayTest(config: Config, { testing }: SignedIn): boolean {
  if (config.plaid?.env === 'sandbox') return true;
  return testing?.until ? testing.until.getTime() > Date.now() : false;
}

export function assertAllowed(config: Config, who: SignedIn): void {
  const role = config.requiredRole;
  if (!role || who.roles.includes(role) || isAdmin(who)) return;
  if (role === 'premium' && mayTest(config, who)) return;
  throw role === 'premium'
    ? new HttpError(402, 'Budj.It needs an Apollo SFS premium subscription')
    : new HttpError(403, 'your account does not have access to Budj.It yet');
}

const MFA_REFUSALS = {
  setup_required: () => new HttpError(403, 'set up multi-factor sign-in to use Budj.It', 'mfa_setup_required'),
  sign_in_required: () => new HttpError(403, 'sign in again with your second factor', 'mfa_sign_in_required'),
};

/**
 * Records refused access at most once an hour per user: a page that is refused
 * asks again and again, and that must not bury the rest of the record. Kept in
 * memory, so a restart can add one more.
 */
export function createRefusalRecorder(db: Db) {
  const recorded = new Map<string, number>();
  return async (userId: string, ip: string | undefined): Promise<void> => {
    const now = Date.now();
    for (const [id, at] of recorded) if (now - at >= 3_600_000) recorded.delete(id);
    if (recorded.has(userId)) return;
    recorded.set(userId, now);
    await recordEvent(db, { event: 'access_refused', userId, ip });
  };
}

export interface AuthDeps {
  config: Config;
  verify: TokenVerifier;
  sessions: Sessions;
  recordRefusal: ReturnType<typeof createRefusalRecorder>;
}

/**
 * Accepts the web session cookie, or `Authorization: Bearer` from native apps,
 * and refuses anyone without the role or, when required, a second factor.
 * `mfa: 'reported'` lets the request through and leaves the outcome in
 * req.mfaState; it is only for GET /auth/me and signing out. A Bearer token says
 * nothing about a second factor, so it never satisfies the requirement.
 */
export function requireAuth({ config, verify, sessions, recordRefusal }: AuthDeps, mfa: 'enforced' | 'reported' = 'enforced'): RequestHandler {
  return async (req, _res, next) => {
    const bearer = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
    const who: SignedIn | null = bearer ? await verify(bearer, config.audiences) : await sessions.resolve(req);
    if (!who) throw new HttpError(401, 'unauthorized');
    const state = mfaState(config.mfaRequired, who.mfa);
    try {
      if (!bearer) assertSameOrigin(config, req.method, req.get('origin'));
      assertAllowed(config, who);
      if (mfa === 'enforced' && (state === 'setup_required' || state === 'sign_in_required')) throw MFA_REFUSALS[state]();
    } catch (err) {
      await recordRefusal(who.userId, req.ip);
      throw err;
    }
    req.identity = who;
    req.userId = who.userId;
    // Checked on every request: someone who is no longer an admin is back where everyone is.
    const switched = isAdmin(who) && who.environment === config.otherPlaid?.env ? who.environment : undefined;
    req.scope = { userId: who.userId, environment: switched ?? config.environment };
    req.mfaState = state;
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
