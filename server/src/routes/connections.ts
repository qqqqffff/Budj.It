import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Products } from 'plaid/legacy';
import { z } from 'zod';
import { open, seal } from '../crypto.js';
import { withUser, type Db } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { COUNTRIES, describePlaidError, HISTORY_DAYS, LINK_KINDS, type LinkKind, plaidErrorCode, type Plaid } from '../plaid/client.js';
import { tokenContext, type RefreshDeps } from '../plaid/refresh.js';
import type { Worker } from '../plaid/worker.js';
import { id } from '../validation.js';

const linkRequest = z.union([
  z.strictObject({ kind: z.enum(Object.keys(LINK_KINDS) as [LinkKind, ...LinkKind[]]) }),
  // Update mode: sign in again, or change which accounts are shared.
  z.strictObject({ connection_id: id, choose_accounts: z.boolean().default(false) }),
]);

export function connectionRoutes(db: Db, deps: (RefreshDeps & { worker: Worker }) | undefined): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const { rows } = await withUser(db, req.userId, (c) =>
      c.query(
        `SELECT c.id, c.institution_name, c.status, c.notices, c.refreshed_at, c.next_refresh_at, c.created_at,
                COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'mask', a.mask, 'category', a.category)
                         ORDER BY a.name) FILTER (WHERE a.id IS NOT NULL AND NOT a.closed), '[]') AS accounts
           FROM connections c LEFT JOIN accounts a ON a.connection_id = c.id
          GROUP BY c.id ORDER BY c.institution_name`,
      ),
    );
    res.json({ connections: rows });
  });

  if (!deps) {
    router.use(() => {
      throw new HttpError(503, 'bank linking is not configured');
    });
    return router;
  }
  const { plaid, config, worker } = deps;

  async function tokenOf(userId: string, connectionId: string): Promise<string> {
    const { rows } = await withUser(db, userId, (c) =>
      c.query('SELECT access_token_enc FROM connections WHERE id = $1', [connectionId]));
    if (!rows[0]) throw notFound();
    return open(config.tokenKey, rows[0].access_token_enc, tokenContext(connectionId));
  }

  // Linked institutions are billed, so a runaway client must not mint tokens freely.
  const linkLimit = rateLimit({
    windowMs: 3_600_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
    keyGenerator: (req) => req.userId,
  });

  router.post('/link-token', linkLimit, async (req, res) => {
    const body = linkRequest.parse(req.body);
    const common = {
      client_name: 'Budj.It',
      language: 'en',
      country_codes: COUNTRIES,
      user: { client_user_id: req.userId },
      webhook: config.plaid?.webhookUrl,
      redirect_uri: config.plaid?.redirectUri,
    };
    const request = 'kind' in body
      ? { ...common, ...LINK_KINDS[body.kind], transactions: body.kind === 'loan' ? undefined : { days_requested: HISTORY_DAYS } }
      : {
          ...common,
          access_token: await tokenOf(req.userId, body.connection_id),
          update: body.choose_accounts ? { account_selection_enabled: true } : undefined,
        };
    const { data } = await plaidCall(() => plaid.linkTokenCreate(request));
    res.json({ link_token: data.link_token });
  });

  router.post('/', linkLimit, async (req, res) => {
    const body = z.strictObject({ public_token: z.string().min(1).max(300) }).parse(req.body);
    const { data: exchanged } = await plaidCall(() => plaid.itemPublicTokenExchange({ public_token: body.public_token }));
    const connectionId = randomUUID();
    try {
      const { data } = await plaidCall(() => plaid.accountsGet({ access_token: exchanged.access_token }));
      const name = data.item.institution_name || 'Linked institution';
      await withUser(db, req.userId, async (c) => {
        // Linking the same accounts twice would double every balance and bill.
        const { rows } = await c.query(
          `SELECT 1 FROM accounts a JOIN connections c ON c.id = a.connection_id
             JOIN jsonb_to_recordset($2::jsonb) AS n(name text, mask text, subtype text)
               ON n.name = a.name AND n.mask IS NOT DISTINCT FROM a.mask AND n.subtype IS NOT DISTINCT FROM a.subtype
            WHERE c.institution_id = $1 AND NOT a.closed LIMIT 1`,
          [data.item.institution_id ?? null, JSON.stringify(data.accounts.map((a) => ({ name: a.name, mask: a.mask, subtype: a.subtype })))],
        );
        if (rows[0]) throw new HttpError(409, `${name} is already linked. Use “Choose accounts” on it to add more.`);
        await c.query(
          `INSERT INTO connections (id, user_id, plaid_item_id, institution_id, institution_name, access_token_enc, accept_updates_until)
           VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 day')`,
          [connectionId, req.userId, exchanged.item_id, data.item.institution_id ?? null, name,
           seal(config.tokenKey, exchanged.access_token, tokenContext(connectionId))],
        );
      });
    } catch (err) {
      // Not stored, so nobody could ever remove it: release it at Plaid now.
      await plaid.itemRemove({ access_token: exchanged.access_token })
        .catch((e) => console.error(`could not release an unsaved Plaid item: ${describePlaidError(e)}`));
      throw err;
    }
    worker.kick();
    res.status(201).json({ id: connectionId });
  });

  /** Called after Link's update mode succeeds. */
  router.post('/:id/reconnected', async (req, res) => {
    const connectionId = id.parse(req.params.id);
    // Only the browser knows Link succeeded, so this can't be trusted to mean a
    // refresh is needed: a healthy connection still waits out the cooldown.
    const { rowCount } = await withUser(db, req.userId, (c) =>
      c.query(
        `UPDATE connections SET status = 'ok', error_code = NULL, accept_updates_until = now() + interval '1 day',
                next_refresh_at = CASE WHEN status = 'ok' AND refreshed_at IS NOT NULL
                                       THEN GREATEST(now(), refreshed_at + interval '5 minutes') ELSE now() END
          WHERE id = $1`,
        [connectionId],
      ),
    );
    if (!rowCount) throw notFound();
    worker.kick();
    res.status(204).end();
  });

  router.delete('/:id', async (req, res) => {
    const connectionId = id.parse(req.params.id);
    await removeConnection({ db, plaid, tokenOf }, req.userId, connectionId);
    res.status(204).end();
  });

  /** Which data Plaid can fetch from a bank or servicer, before trying to link it. */
  router.get('/institutions', async (req, res) => {
    const { q } = z.object({ q: z.string().trim().min(2).max(80) }).parse(req.query);
    const { data } = await plaidCall(() => plaid.institutionsSearch({ query: q, country_codes: COUNTRIES, products: null }));
    res.json({
      institutions: data.institutions.slice(0, 8).map((i) => {
        const has = (p: string) => i.products.includes(p as Products);
        return { id: i.institution_id, name: i.name, transactions: has('transactions'), liabilities: has('liabilities'), investments: has('investments') };
      }),
    });
  });

  return router;
}

/** Ends access at Plaid first; if that fails the row stays, so it can be retried. */
export async function removeConnection(
  deps: { db: Db; plaid: Plaid; tokenOf: (userId: string, connectionId: string) => Promise<string> },
  userId: string, connectionId: string,
): Promise<void> {
  const access_token = await deps.tokenOf(userId, connectionId);
  try {
    await deps.plaid.itemRemove({ access_token });
  } catch (err) {
    const gone = ['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN'].includes(plaidErrorCode(err) ?? '');
    if (!gone) {
      console.error(`removing a Plaid item failed: ${describePlaidError(err)}`);
      throw new HttpError(502, 'the connection could not be removed at Plaid; please try again');
    }
  }
  await withUser(deps.db, userId, (c) => c.query('DELETE FROM connections WHERE id = $1', [connectionId]));
}

async function plaidCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    console.error(`Plaid request failed: ${describePlaidError(err)}`);
    throw new HttpError(502, 'Plaid could not complete the request; please try again');
  }
}
