import { Router } from 'express';
import { open } from '../crypto.js';
import { withUser, type Db } from '../db.js';
import { HttpError } from '../errors.js';
import type { Plaid } from '../plaid/client.js';
import { tokenContext } from '../plaid/refresh.js';
import { removeConnection } from './connections.js';

const EXPORTED: Record<string, string> = {
  connections: 'SELECT id, institution_name, status, created_at FROM connections',
  accounts: 'SELECT * FROM accounts',
  balance_snapshots: 'SELECT * FROM balance_snapshots ORDER BY day',
  transactions: 'SELECT * FROM transactions ORDER BY date',
  liabilities: 'SELECT * FROM liabilities',
  holdings: 'SELECT * FROM holdings',
  recurring_streams: 'SELECT * FROM recurring_streams',
  budgets: 'SELECT * FROM budgets ORDER BY year, month, category',
  goals: 'SELECT * FROM goals ORDER BY created_at',
  contributions: 'SELECT * FROM goal_contributions ORDER BY occurred_on',
};

/** Unlinks every bank at Plaid, then deletes everything stored for the user. */
export async function purgeUser(db: Db, tokenKey: Buffer, plaid: Plaid | undefined, userId: string): Promise<void> {
  const { rows } = await withUser(db, userId, (c) => c.query('SELECT id, access_token_enc FROM connections'));
  if (rows.length && !plaid) throw new HttpError(503, 'linked banks cannot be removed: Plaid is not configured');
  const tokens = new Map(rows.map((r) => [r.id, r.access_token_enc]));
  for (const { id } of rows) {
    await removeConnection({ db, plaid: plaid!, tokenOf: async (_u, c) => open(tokenKey, tokens.get(c)!, tokenContext(c)) }, userId, id);
  }
  await withUser(db, userId, async (c) => {
    await c.query('DELETE FROM budgets');
    await c.query('DELETE FROM goals'); // contributions cascade
    await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  });
}

/** User-facing export and deletion of all Budj.It data. */
export function meRoutes(db: Db, tokenKey: Buffer, plaid: Plaid | undefined): Router {
  const router = Router();

  router.get('/export', async (req, res) => {
    const data = await withUser(db, req.userId, async (c) => {
      const out: Record<string, unknown[]> = {};
      for (const [name, sql] of Object.entries(EXPORTED)) out[name] = (await c.query(sql)).rows;
      return out;
    });
    res.attachment('budjit-export.json').json(data);
  });

  router.delete('/', async (req, res) => {
    await purgeUser(db, tokenKey, plaid, req.userId);
    res.status(204).end();
  });

  return router;
}
