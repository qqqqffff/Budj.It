import { type RequestHandler, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { assertAllowed, assertSameOrigin, type TokenVerifier } from '../auth.js';
import type { Config } from '../config.js';
import { open, randomToken, seal, sha256 } from '../crypto.js';
import { HttpError } from '../errors.js';
import { GrantRejected, type Keycloak, type Tokens } from '../keycloak.js';
import { readCookie, type Sessions } from '../sessions.js';

const login = z.object({ username: z.string().trim().min(1).max(254), password: z.string().min(1).max(1024) });
const PROVIDERS = ['google', 'apple', 'microsoft'];
const FLOW_COOKIE = 'budjit_flow';
const FLOW_PATH = '/api/v1/auth';

export function authRoutes(
  config: Config,
  keycloak: Keycloak,
  sessions: Sessions,
  verify: TokenVerifier,
  authed: RequestHandler,
): Router {
  const router = Router();
  const attempts = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });

  /** Checks access before creating a session, so a refused user never holds one. */
  async function admit(tokens: Tokens) {
    const who = await verify(tokens.access_token, [config.keycloak.clientId]);
    try {
      assertAllowed(config, who);
    } catch (err) {
      await keycloak.logout(tokens.refresh_token).catch(() => {});
      throw err;
    }
  }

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
    res.cookie(FLOW_COOKIE, flow, {
      httpOnly: true, secure: config.publicUrl.startsWith('https://'), sameSite: 'lax',
      path: FLOW_PATH, maxAge: 600_000,
    });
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
      const denied = err instanceof HttpError && (err.status === 402 || err.status === 403);
      if (!denied) console.error('social sign-in failed:', (err as Error).message);
      res.redirect(`/login?error=${denied ? 'access' : 'social'}`);
    }
  });

  router.post('/logout', async (req, res) => {
    assertSameOrigin(config, req.method, req.get('origin'));
    await sessions.destroy(req, res);
    res.status(204).end();
  });

  router.get('/me', authed, (req, res) => {
    res.json({ username: req.identity.username, bank_linking: config.plaid !== undefined });
  });

  return router;
}
