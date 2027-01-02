import { timingSafeEqual } from 'node:crypto';
import { type Request, type RequestHandler, type Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { type Handoff, HandoffRejected } from '../apollo.js';
import { assertAllowed, assertSameOrigin, type Identity, isAdmin, type SignedIn, type TokenVerifier } from '../auth.js';
import type { Config } from '../config.js';
import { open, randomToken, seal, sha256 } from '../crypto.js';
import { type Db, ENVIRONMENTS } from '../db.js';
import { describeError, HttpError } from '../errors.js';
import { recordEvent } from '../events.js';
import { GrantRejected, type Keycloak, type Tokens } from '../keycloak.js';
import { MFA_MAX_AGE, mfaState } from '../mfa.js';
import { readCookie, type Sessions } from '../sessions.js';

const login = z.object({ username: z.string().trim().min(1).max(254), password: z.string().min(1).max(1024) });
const PROVIDERS = ['google', 'apple', 'microsoft'];
const FLOW_COOKIE = 'budjit_flow';
const HANDOFF_COOKIE = 'budjit_handoff';
const FLOW_PATH = '/api/v1/auth';
// Apollo remembers a social sign-in's return target for 15 minutes; so do we.
const HANDOFF_TTL = 15 * 60_000;

/** A page of this site to return to after sign-in: a plain path, never another origin. */
export function safeNext(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512) return '/';
  // "//host" and "/\host" are other origins to a browser; control characters can hide that.
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return '/';
  if (value.startsWith('/api/') || value === '/login' || value.startsWith('/login?')) return '/';
  return value;
}

const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

export interface AuthRouteDeps {
  config: Config;
  db: Db;
  keycloak: Keycloak;
  sessions: Sessions;
  verify: TokenVerifier;
  /** requireAuth that lets a missing second factor through: only for /me and signing out. */
  signedIn: RequestHandler;
  /** requireAuth in full. */
  authed: RequestHandler;
  handoff?: Handoff;
}

export function authRoutes({ config, db, keycloak, sessions, verify, signedIn, authed, handoff }: AuthRouteDeps): Router {
  const router = Router();
  const attempts = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });
  const handoffs = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });
  const secure = config.publicUrl.startsWith('https://');

  /** Records a refused sign-in; the limits above bound how many one address can cause. */
  const refused = async (req: Request, who?: Identity) => {
    await recordEvent(db, { event: 'sign_in_refused', userId: who?.userId, ip: req.ip })
      .catch((err) => console.error('could not record a refused sign-in:', describeError(err)));
  };

  /**
   * What the sign-in page offers: Apollo's login page, or (in development) its own form.
   * It also says whether banks are Plaid's test ones, which the CSP header already tells anyone.
   */
  router.get('/options', (_req, res) => {
    res.json({ apollo: handoff !== undefined, plaid_env: config.plaid?.env ?? null });
  });

  // Where the website sends anyone without a session. With the handoff on, the
  // visitor signs in on Apollo's login page, which comes back to /handoff with
  // a one-time code; `state` in a sealed cookie ties that return to this browser.
  router.get('/start', handoffs, (req, res) => {
    const next = safeNext(req.query.next);
    if (!config.handoff || !handoff) {
      res.redirect(next === '/' ? '/login' : `/login?${new URLSearchParams({ next })}`);
      return;
    }
    const state = randomToken();
    const flow = seal(config.tokenKeys, 'cookie', JSON.stringify({ state, next }), 'handoff-flow').toString('base64url');
    // Lax: the browser arrives back from apollo-sfs.com by a top-level navigation.
    res.cookie(HANDOFF_COOKIE, flow, { httpOnly: true, secure, sameSite: 'lax', path: FLOW_PATH, maxAge: HANDOFF_TTL });
    const back = new URL('/api/v1/auth/handoff', config.publicUrl);
    back.searchParams.set('state', state);
    const to = new URL(config.handoff.loginUrl);
    to.searchParams.set('return', back.toString());
    if (config.mfaRequired) {
      to.searchParams.set('mfa', 'required');
      to.searchParams.set('mfa_max_age', String(MFA_MAX_AGE));
    }
    res.redirect(to.toString());
  });

  if (config.handoff && handoff) {
    const seconds = config.handoff.sessionSeconds;
    router.get('/handoff', handoffs, async (req, res) => {
      const sealed = readCookie(req, HANDOFF_COOKIE);
      res.clearCookie(HANDOFF_COOKIE, { path: FLOW_PATH });
      let who: SignedIn | undefined;
      try {
        const { code, state } = req.query;
        if (!sealed || typeof code !== 'string' || typeof state !== 'string') throw new HandoffRejected('incomplete sign-in');
        const flow = JSON.parse(open(config.tokenKeys, 'cookie', Buffer.from(sealed, 'base64url'), 'handoff-flow'));
        // Without this, someone could send a victim their own code (login CSRF).
        if (typeof flow.state !== 'string' || !same(state, flow.state)) throw new HandoffRejected('state mismatch');
        who = await handoff.redeem(code);
        // While the check is off, what Apollo says about it is not kept either.
        if (!config.mfaRequired) who.mfa = undefined;
        assertAllowed(config, who);
        const mfa = mfaState(config.mfaRequired, who.mfa);
        // Apollo was just asked for the second factor. Asking again by itself could
        // send the browser round in circles, so stop where the user can see why.
        if (mfa === 'sign_in_required') throw new HttpError(403, 'no recent second factor', 'mfa_sign_in_required');
        await sessions.createFromIdentity(req, res, who, seconds);
        res.redirect(mfa === 'setup_required' ? '/profile#mfa' : safeNext(flow.next));
      } catch (err) {
        if (!unavailable(err)) await refused(req, who);
        fail(res, err, 'handoff');
      }
    });
  } else {
    // Budj.It's own sign-in, for development without Apollo. In production the
    // website signs in only through Apollo's login page.
    /** Checks access before creating a session, so a refused user never holds one. */
    const admit = async (req: Request, tokens: Tokens) => {
      const who = await verify(tokens.access_token, [config.keycloak.clientId]);
      try {
        assertAllowed(config, who);
      } catch (err) {
        await keycloak.logout(tokens.refresh_token).catch(() => {});
        await refused(req, who);
        throw err;
      }
    };

    router.post('/login', attempts, async (req, res) => {
      assertSameOrigin(config, req.method, req.get('origin'));
      const body = login.parse(req.body);
      let tokens: Tokens;
      try {
        tokens = await keycloak.password(body.username, body.password);
      } catch (err) {
        if (!(err instanceof GrantRejected)) throw err;
        await refused(req);
        throw new HttpError(401, 'wrong username or password');
      }
      await admit(req, tokens);
      const who = await sessions.create(req, res, tokens);
      res.json({ username: who.username });
    });

    // Social sign-in: authorization code + PKCE, with the state and verifier in a
    // sealed short-lived cookie. Lax, because the provider redirects back to us.
    router.get('/social/:provider', attempts, (req, res) => {
      const provider = String(req.params.provider);
      if (!PROVIDERS.includes(provider)) throw new HttpError(404, 'not found');
      const state = randomToken();
      const verifier = randomToken();
      const flow = seal(config.tokenKeys, 'cookie', JSON.stringify({ state, verifier }), 'oidc-flow').toString('base64url');
      res.cookie(FLOW_COOKIE, flow, { httpOnly: true, secure, sameSite: 'lax', path: FLOW_PATH, maxAge: 600_000 });
      res.redirect(keycloak.authorizeUrl(provider, state, sha256(verifier).toString('base64url')));
    });

    router.get('/callback', attempts, async (req, res) => {
      const sealed = readCookie(req, FLOW_COOKIE);
      res.clearCookie(FLOW_COOKIE, { path: FLOW_PATH });
      try {
        if (!sealed || typeof req.query.code !== 'string') throw new Error('incomplete sign-in');
        const flow = JSON.parse(open(config.tokenKeys, 'cookie', Buffer.from(sealed, 'base64url'), 'oidc-flow'));
        if (req.query.state !== flow.state) throw new Error('state mismatch');
        const tokens = await keycloak.code(req.query.code, flow.verifier);
        await admit(req, tokens);
        await sessions.create(req, res, tokens);
        res.redirect('/');
      } catch (err) {
        // admit() has already recorded the ones it denied.
        if (!denied(err) && !unavailable(err)) await refused(req);
        fail(res, err, 'social');
      }
    });
  }

  router.post('/logout', async (req, res) => {
    assertSameOrigin(config, req.method, req.get('origin'));
    await sessions.destroy(req, res);
    res.status(204).end();
  });

  router.post('/logout-everywhere', signedIn, async (req, res) => {
    await sessions.destroyAll(req, res);
    res.status(204).end();
  });

  /**
   * Lets an admin look at the other environment, in this session only. Nothing is
   * moved or copied: each environment has its own banks, budgets and goals.
   */
  router.put('/environment', authed, async (req, res) => {
    const { environment } = z.strictObject({ environment: z.enum(ENVIRONMENTS) }).parse(req.body);
    if (!isAdmin(req.identity)) throw new HttpError(403, 'only administrators can switch environments');
    if (environment !== config.environment && environment !== config.otherPlaid?.env) {
      throw new HttpError(409, `Plaid’s ${environment} environment is not configured`);
    }
    if (!(await sessions.switchTo(req, environment))) throw new HttpError(400, 'there is no session to switch');
    await recordEvent(db, { event: 'environment_switched', userId: req.userId, ip: req.ip });
    res.json({ plaid_env: environment });
  });

  // Where Apollo's setup page comes back to: a new sign-in, which reports the new factor.
  const setup = config.handoff?.mfaSetupUrl ? new URL(config.handoff.mfaSetupUrl) : null;
  setup?.searchParams.set('return', `${config.publicUrl}/api/v1/auth/start?next=/`);

  router.get('/me', signedIn, (req, res) => {
    const roles = req.identity.roles;
    const { testing } = req.identity;
    res.json({
      username: req.identity.username,
      is_admin: roles.includes('admin'),
      is_premium: roles.includes('premium') || roles.includes('admin'),
      bank_linking: config.plaid !== undefined,
      plaid_env: config.plaid ? req.scope.environment : null,
      // Only when there is a choice: admins, with both of Plaid's environments set up.
      environments: isAdmin(req.identity) && config.otherPlaid ? ENVIRONMENTS : [],
      // Opened while Budj.It was being tested, and not subscribed since.
      testing: testing && !roles.includes('premium') && !isAdmin(req.identity) ? { until: testing.until } : null,
      mfa: { state: req.mfaState, setup_url: setup?.toString() ?? null },
    });
  });

  return router;
}

const denied = (err: unknown) => err instanceof HttpError && (err.status === 402 || err.status === 403);
const unavailable = (err: unknown) => err instanceof HttpError && err.status === 503;

/** Back to the sign-in page with a reason it can explain. */
function fail(res: Response, err: unknown, kind: 'handoff' | 'social') {
  // Messages here never include the code, state or tokens.
  if (!denied(err)) console.error(`${kind} sign-in failed:`, describeError(err));
  let reason: string = kind;
  if (unavailable(err)) reason = 'unavailable';
  if (denied(err)) {
    const { status, code } = err as HttpError;
    reason = code === 'mfa_sign_in_required' ? 'mfa' : status === 402 ? 'premium' : 'access';
  }
  res.redirect(`/login?error=${reason}`);
}
