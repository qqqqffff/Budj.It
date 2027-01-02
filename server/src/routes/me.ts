import { Router } from 'express';
import type { Keyring } from '../crypto.js';
import { type Environment, everywhere, withUser, type Db } from '../db.js';
import { HttpError } from '../errors.js';
import { recordEvent } from '../events.js';
import { perUser } from '../limits.js';
import type { Plaids } from '../plaid/client.js';
import type { Sessions } from '../sessions.js';
import { removeConnection } from './connections.js';

const EXPORTED: Record<string, string> = {
  connections: 'SELECT id, environment, institution_name, status, created_at FROM connections',
  accounts: 'SELECT * FROM accounts',
  balance_snapshots: 'SELECT * FROM balance_snapshots ORDER BY day',
  transactions: 'SELECT * FROM transactions ORDER BY date',
  liabilities: 'SELECT * FROM liabilities',
  holdings: 'SELECT * FROM holdings',
  recurring_streams: 'SELECT * FROM recurring_streams',
  budgets: 'SELECT * FROM budgets ORDER BY year, month, category',
  goals: 'SELECT * FROM goals ORDER BY created_at',
  contributions: 'SELECT * FROM goal_contributions ORDER BY occurred_on',
  terms_acceptances: 'SELECT version, content_sha256, accepted_at FROM terms_acceptances ORDER BY accepted_at',
};

/**
 * Unlinks every bank at Plaid, then deletes everything stored for the user. If
 * Plaid cannot be reached for one bank the rest are still unlinked, and what is
 * left stays, so that it can be tried again.
 *
 * Returns whether access at Plaid has ended. Only the user may choose to erase
 * without that (Plaid switched off): the tokens are then gone, and nobody but
 * them can end it, in the Plaid Portal.
 */
export async function purgeUser(
  db: Db, tokenKeys: Keyring, plaids: Plaids, userId: string,
  reason: { event: 'data_erased' | 'account_deleted' | 'inactive_erased'; ip?: string },
): Promise<boolean> {
  const { rows } = await withUser(db, everywhere(userId), (c) =>
    c.query<{ id: string; environment: Environment }>('SELECT id, environment FROM connections'));
  const unreachable = rows.filter((r) => !plaids[r.environment]);
  let failure: unknown;
  for (const { id, environment } of rows) {
    const plaid = plaids[environment];
    if (plaid) await removeConnection({ db, plaid, tokenKeys, environment }, userId, id, reason.ip).catch((err) => { failure ??= err; });
  }
  if (failure) throw failure;
  // Test banks give access to nothing, so they never stand in the way.
  const stillOpen = unreachable.some((r) => r.environment !== 'sandbox');
  if (stillOpen && reason.event !== 'data_erased') {
    throw new HttpError(503, 'linked banks cannot be removed: Plaid is not configured');
  }
  await withUser(db, everywhere(userId), async (c) => {
    if (unreachable.length) await c.query('DELETE FROM connections WHERE id = ANY ($1)', [unreachable.map((r) => r.id)]);
    await c.query('DELETE FROM budgets');
    await c.query('DELETE FROM goals'); // contributions cascade
    await c.query('DELETE FROM terms_acceptances'); // coming back means agreeing again
    await c.query('DELETE FROM visits');
    await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    await recordEvent(c, { ...reason, userId });
  });
  return unreachable.length === 0;
}

/** User-facing export and deletion of all Budj.It data, from both environments. */
export function meRoutes(db: Db, tokenKeys: Keyring, plaids: Plaids, sessions: Sessions): Router {
  const router = Router();

  router.get('/export', perUser(5, 3_600_000), async (req, res) => {
    const data = await withUser(db, everywhere(req.userId), async (c) => {
      const out: Record<string, unknown[]> = {};
      for (const [name, sql] of Object.entries(EXPORTED)) out[name] = (await c.query(sql)).rows;
      await recordEvent(c, { event: 'data_exported', userId: req.userId, ip: req.ip });
      return out;
    });
    res.attachment('budjit-export.json').json(data);
  });

  router.delete('/', perUser(5, 3_600_000), async (req, res) => {
    const plaid_access_ended = await purgeUser(db, tokenKeys, plaids, req.userId, { event: 'data_erased', ip: req.ip });
    sessions.forget(res);
    res.json({ plaid_access_ended });
  });

  return router;
}
