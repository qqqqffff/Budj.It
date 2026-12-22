import { timingSafeEqual } from 'node:crypto';
import { type RequestHandler, type Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { type Handoff, HandoffRejected } from '../apollo.js';
import { assertAllowed, assertSameOrigin, type TokenVerifier } from '../auth.js';
import type { Config } from '../config.js';
import { open, randomToken, seal, sha256 } from '../crypto.js';
import { HttpError } from '../errors.js';
import { GrantRejected, type Keycloak, type Tokens } from '../keycloak.js';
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

export function authRoutes(
  config: Config,
  keycloak: Keycloak,
  sessions: Sessions,
  verify: TokenVerifier,
  authed: RequestHandler,
  handoff?: Handoff,
): Router {
  const router = Router();
  const attempts = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });
  const handoffs = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });
  const secure = config.publicUrl.startsWith('https://');

  /** What the sign-in page offers: Apollo's login page, or (in development) its own form. */
  router.get('/options', (_req, res) => {
    res.json({ apollo: handoff !== undefined });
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
    const flow = seal(config.tokenKey, JSON.stringify({ state, next }), 'handoff-flow').toString('base64url');
    // Lax: the browser arrives back from apollo-sfs.com by a top-level navigation.
    res.cookie(HANDOFF_COOKIE, flow, { httpOnly: true, secure, sameSite: 'lax', path: FLOW_PATH, maxAge: HANDOFF_TTL });
    const back = new URL('/api/v1/auth/handoff', config.publicUrl);
    back.searchParams.set('state', state);
    const to = new URL(config.handoff.loginUrl);
    to.searchParams.set('return', back.toString());
    res.redirect(to.toString());
  });

  if (config.handoff && handoff) {
    const seconds = config.handoff.sessionSeconds;
    router.get('/handoff', handoffs, async (req, res) => {
      const sealed = readCookie(req, HANDOFF_COOKIE);
      res.clearCookie(HANDOFF_COOKIE, { path: FLOW_PATH });
      try {
        const { code, state } = req.query;
        if (!sealed || typeof code !== 'string' || typeof state !== 'string') throw new HandoffRejected('incomplete sign-in');
        const flow = JSON.parse(open(config.tokenKey, Buffer.from(sealed, 'base64url'), 'handoff-flow'));
        // Without this, someone could send a victim their own code (login CSRF).
        if (typeof flow.state !== 'string' || !same(state, flow.state)) throw new HandoffRejected('state mismatch');
        const who = await handoff.redeem(code);
        assertAllowed(config, who);
        await sessions.createFromIdentity(res, who, seconds);
        res.redirect(safeNext(flow.next));
      } catch (err) {
        fail(res, err, 'handoff');
      }
    });
  } else {
    // Budj.It's own sign-in, for development without Apollo. In production the
    // website signs in only through Apollo's login page.
    /** Checks access before creating a session, so a refused user never holds one. */
    const admit = async (tokens: Tokens) => {
      const who = await verify(tokens.access_token, [config.keycloak.clientId]);
      try {
        assertAllowed(config, who);
      } catch (err) {
        await keycloak.logout(tokens.refresh_token).catch(() => {});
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
        if (err instanceof GrantRejected) throw new HttpError(401, 'wrong username or password');
        throw err;
      }
      await admit(tokens);
      const who = await sessions.create(res, tokens);
      res.json({ username: who.username });
    });

    // Social sign-in: authorization code + PKCE, with the state and verifier in a
    // sealed short-lived cookie. Lax, because the provider redirects back to us.
    router.get('/social/:provider', attempts, (req, res) => {
      const provider = String(req.params.provider);
      if (!PROVIDERS.includes(provider)) throw new HttpError(404, 'not found');
      const state = randomToken();
      const verifier = randomToken();
      const flow = seal(config.tokenKey, JSON.stringify({ state, verifier }), 'oidc-flow').toString('base64url');
      res.cookie(FLOW_COOKIE, flow, { httpOnly: true, secure, sameSite: 'lax', path: FLOW_PATH, maxAge: 600_000 });
      res.redirect(keycloak.authorizeUrl(provider, state, sha256(verifier).toString('base64url')));
    });

    router.get('/callback', attempts, async (req, res) => {
      const sealed = readCookie(req, FLOW_COOKIE);
      res.clearCookie(FLOW_COOKIE, { path: FLOW_PATH });
      try {
        if (!sealed || typeof req.query.code !== 'string') throw new Error('incomplete sign-in');
        const flow = JSON.parse(open(config.tokenKey, Buffer.from(sealed, 'base64url'), 'oidc-flow'));
        if (req.query.state !== flow.state) throw new Error('state mismatch');
        const tokens = await keycloak.code(req.query.code, flow.verifier);
        await admit(tokens);
        await sessions.create(res, tokens);
        res.redirect('/');
      } catch (err) {
        fail(res, err, 'social');
      }
    });
  }

  router.post('/logout', async (req, res) => {
    assertSameOrigin(config, req.method, req.get('origin'));
    await sessions.destroy(req, res);
    res.status(204).end();
  });

  router.get('/me', authed, (req, res) => {
    const roles = req.identity.roles;
    res.json({
      username: req.identity.username,
      is_admin: roles.includes('admin'),
      is_premium: roles.includes('premium') || roles.includes('admin'),
      bank_linking: config.plaid !== undefined,
    });
  });

  return router;
}

/** Back to the sign-in page with a reason it can explain. */
function fail(res: Response, err: unknown, kind: 'handoff' | 'social') {
  const denied = err instanceof HttpError && (err.status === 402 || err.status === 403);
  const unavailable = err instanceof HttpError && err.status === 503;
  // Messages here never include the code, state or tokens.
  if (!denied) console.error(`${kind} sign-in failed:`, (err as Error).message);
  const reason = denied ? (err.status === 402 ? 'premium' : 'access') : unavailable ? 'unavailable' : kind;
  res.redirect(`/login?error=${reason}`);
}
