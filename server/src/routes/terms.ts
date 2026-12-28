import { type RequestHandler, Router } from 'express';
import { z } from 'zod';
import { withUser, type Db } from '../db.js';
import { HttpError } from '../errors.js';
import { recordEvent } from '../events.js';
import { TERMS, TERMS_SHA256, termsAcceptedAt } from '../terms.js';

export function termsRoutes(db: Db, authed: RequestHandler): Router {
  const router = Router();

  // Public: people can read the terms before they have an account.
  router.get('/', (_req, res) => {
    res.json(TERMS);
  });

  router.get('/acceptance', authed, async (req, res) => {
    const accepted_at = await withUser(db, req.userId, termsAcceptedAt);
    res.json({ version: TERMS.version, accepted_at });
  });

  /** The client names the version it showed, so nobody accepts text they haven't seen. */
  router.post('/acceptance', authed, async (req, res) => {
    const { version } = z.strictObject({ version: z.string().max(40) }).parse(req.body);
    if (version !== TERMS.version) {
      throw new HttpError(409, 'the terms have changed; please read the new version', 'terms_changed');
    }
    const accepted_at = await withUser(db, req.userId, async (c) => {
      // Accepting twice keeps the first date.
      const added = await c.query(
        `INSERT INTO terms_acceptances (user_id, version, content_sha256) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, version) DO NOTHING`,
        [req.userId, TERMS.version, TERMS_SHA256],
      );
      if (added.rowCount) await recordEvent(c, { event: 'terms_accepted', userId: req.userId, ip: req.ip });
      return termsAcceptedAt(c);
    });
    // Same version, different text: someone edited the terms without a new version.
    if (!accepted_at) throw new Error(`terms ${TERMS.version} were changed without a new version`);
    res.json({ version: TERMS.version, accepted_at });
  });

  return router;
}
