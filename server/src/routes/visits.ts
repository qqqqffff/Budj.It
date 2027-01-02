import { Router } from 'express';
import { withUser, type Db } from '../db.js';
import { REFRESHING } from '../plaid/manual.js';
import type { Banks } from '../plaid/worker.js';

/**
 * Clients report each time the app is opened. That is what lets Budj.It fetch
 * from the user's banks, at most once a day, and what keeps their data from
 * being erased as abandoned.
 */
export function visitRoutes(db: Db, banks: Banks): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const worker = banks[req.scope.environment]?.worker;
    const refreshing = await withUser(db, req.scope, async (c) => {
      await c.query(
        `INSERT INTO visits (user_id, last_visit_at) VALUES ($1, now())
         ON CONFLICT (user_id) DO UPDATE SET last_visit_at = now(), missing_since = NULL`,
        [req.userId],
      );
      if (!worker) return 0;
      // The hour since the last attempt keeps a failing bank from being tried on every page load.
      await c.query(
        `UPDATE connections SET fetch_at = now()
          WHERE status NOT IN ('login_required', 'revoked')
            AND (refreshed_at IS NULL OR refreshed_at <= now() - interval '24 hours')
            AND (last_attempt_at IS NULL OR last_attempt_at <= now() - interval '1 hour')
            AND (lease_until IS NULL OR lease_until < now())`,
      );
      return (await c.query(`SELECT count(*) AS n FROM connections c WHERE ${REFRESHING}`)).rows[0].n as number;
    });
    worker?.kick();
    res.json({ refreshing });
  });

  return router;
}
