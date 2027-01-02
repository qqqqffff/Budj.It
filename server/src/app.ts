import path from 'node:path';
import express, { type Express, Router } from 'express';
import type { Handoff } from './apollo.js';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { JWTVerifyGetKey } from 'jose';
import { createRefusalRecorder, createVerifier, requireAuth } from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { errorHandler, notFound } from './errors.js';
import type { Keycloak } from './keycloak.js';
import { webhookHandler } from './plaid/webhook.js';
import type { Banks } from './plaid/worker.js';
import { accountRoutes } from './routes/accounts.js';
import { authRoutes } from './routes/auth.js';
import { budgetRoutes } from './routes/budgets.js';
import { connectionRoutes } from './routes/connections.js';
import { goalRoutes } from './routes/goals.js';
import { meRoutes } from './routes/me.js';
import { overviewRoutes } from './routes/overview.js';
import { termsRoutes } from './routes/terms.js';
import { visitRoutes } from './routes/visits.js';
import { Sessions } from './sessions.js';

export interface AppDeps {
  config: Config;
  db: Db;
  keys: JWTVerifyGetKey;
  keycloak: Keycloak;
  /** Sign-in through Apollo's login page; undefined when config.handoff is. */
  handoff?: Handoff;
  /** Bank linking, for each environment that Plaid is configured for. */
  banks: Banks;
}

export function createApp({ config, db, keys, keycloak, handoff, banks }: AppDeps): Express {
  const app = express();
  app.set('trust proxy', 1); // one hop: host nginx
  // Plaid Link would use the camera only for identity checks, which Budj.It does not have.
  app.use((_req, res, next) => {
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
  });
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        // Plaid Link must load from Plaid's CDN and injects its own styles.
        scriptSrc: ["'self'", 'https://cdn.plaid.com'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        frameSrc: ['https://cdn.plaid.com'],
        connectSrc: ["'self'", ...[config.plaid, config.otherPlaid].flatMap((p) => (p ? [`https://${p.env}.plaid.com`] : []))],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    // Link opens some banks in a popup and needs to hear back from it.
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    strictTransportSecurity: false, // set by nginx, like the rest of apollo-sfs.com
  }));

  const verify = createVerifier(config.keycloak, keys);
  const sessions = new Sessions(config, db, keycloak, verify);
  const auth = { config, verify, sessions, recordRefusal: createRefusalRecorder(db) };
  const authed = requireAuth(auth);
  const api = Router();

  api.get('/health', async (_req, res) => {
    try {
      await db.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'database unavailable' });
    }
  });

  // Plaid has no session, and the signature covers the raw body.
  if (Object.keys(banks).length) {
    const limit = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: false, legacyHeaders: false });
    api.post('/webhooks/plaid', limit, express.raw({ type: () => true, limit: '64kb' }), webhookHandler(db, banks));
  }

  api.use(rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false }));
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(express.json({ limit: '32kb' }));
  api.use('/auth', authRoutes({ config, db, keycloak, sessions, verify, handoff, authed, signedIn: requireAuth(auth, 'reported') }));
  api.use('/terms', termsRoutes(db, authed));

  const plaids = Object.fromEntries(Object.values(banks).map((b) => [b.environment, b.plaid]));
  api.use(authed);
  api.use('/visits', visitRoutes(db, banks));
  api.use('/overview', overviewRoutes(db));
  api.use('/accounts', accountRoutes(db, banks));
  api.use('/connections', connectionRoutes(config, db, banks));
  api.use('/budgets', budgetRoutes(db));
  api.use('/goals', goalRoutes(db));
  api.use('/me', meRoutes(db, config.tokenKeys, plaids, sessions));
  api.use(() => {
    throw notFound();
  });
  app.use('/api/v1', api);
  app.use('/api', () => {
    throw notFound();
  });

  if (config.webDir) {
    const root = path.resolve(config.webDir);
    // Vite puts a content hash in every asset name; index.html must stay fresh.
    app.use('/assets', express.static(path.join(root, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
    app.use(express.static(root, { index: false }));
    app.get('/{*path}', (_req, res) => {
      res.set('Cache-Control', 'no-cache').sendFile(path.join(root, 'index.html'));
    });
  }
  app.use(() => {
    throw notFound();
  });
  app.use(errorHandler);
  return app;
}
