import { randomUUID } from 'node:crypto';
import { type Request, type RequestHandler, Router } from 'express';
import type { Products } from 'plaid/legacy';
import { z } from 'zod';
import type { Config } from '../config.js';
import { type Keyring, open, seal } from '../crypto.js';
import { type Environment, type Scope, withUser, type Db } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { recordEvent } from '../events.js';
import { perUser } from '../limits.js';
import { accessWithdrawn, COUNTRIES, describePlaidError, HISTORY_DAYS, LINK_KINDS, type LinkKind, plaidErrorCode, type Plaid } from '../plaid/client.js';
import { answered, CONNECTION_COOLDOWN, REFRESHING, reserveRefresh } from '../plaid/manual.js';
import { HISTORY_CHECKS, markRevoked, refreshConnection, tokenContext } from '../plaid/refresh.js';
import type { Bank, Banks } from '../plaid/worker.js';
import { termsAcceptedAt, termsRequired } from '../terms.js';
import { id } from '../validation.js';

const linkRequest = z.union([
  z.strictObject({ kind: z.enum(Object.keys(LINK_KINDS) as [LinkKind, ...LinkKind[]]) }),
  // Update mode: sign in again, or change which accounts are shared.
  z.strictObject({ connection_id: id, choose_accounts: z.boolean().default(false) }),
]);

export function connectionRoutes(config: Config, db: Db, banks: Banks): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const { rows } = await withUser(db, req.scope, (c) =>
      c.query(
        `SELECT c.id, c.institution_name, c.status, c.notices, c.refreshed_at, c.created_at,
                ${REFRESHING} AS refreshing, ${CONNECTION_COOLDOWN} AS cooldown_seconds,
                CASE WHEN c.status = 'revoked' THEN c.revoked_at + interval '30 days' END AS erase_after,
                COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'mask', a.mask, 'category', a.category)
                         ORDER BY a.name) FILTER (WHERE a.id IS NOT NULL AND NOT a.closed), '[]') AS accounts
           FROM connections c LEFT JOIN accounts a ON a.connection_id = c.id
          GROUP BY c.id ORDER BY c.institution_name`,
      ),
    );
    res.json({ connections: rows });
  });

  /** Everything below needs Plaid, in the environment of the request. */
  router.use((req, _res, next) => {
    if (!banks[req.scope.environment]) throw new HttpError(503, 'bank linking is not configured');
    next();
  });
  const bankOf = (req: Request): Bank => banks[req.scope.environment]!;

  async function tokenOf(scope: Scope, connectionId: string): Promise<string> {
    const { rows } = await withUser(db, scope, (c) =>
      c.query('SELECT access_token_enc FROM connections WHERE id = $1', [connectionId]));
    if (!rows[0]) throw notFound();
    return open(config.tokenKeys, 'bank-token', rows[0].access_token_enc, tokenContext(connectionId));
  }

  // Linked institutions are billed, so a runaway client must not mint tokens freely.
  const linkLimit = perUser(30, 3_600_000);

  /**
   * Nothing is linked, repaired or widened without the current terms. Checked on
   * both steps, so holding a token from elsewhere does not get around it.
   */
  const accepted: RequestHandler = async (req, _res, next) => {
    if (!(await withUser(db, req.scope, termsAcceptedAt))) throw termsRequired();
    next();
  };

  router.post('/link-token', accepted, linkLimit, async (req, res) => {
    const body = linkRequest.parse(req.body);
    const { plaid } = bankOf(req);
    const settings = [config.plaid, config.otherPlaid].find((p) => p?.env === req.scope.environment);
    const common = {
      client_name: 'Budj.It',
      language: 'en',
      country_codes: COUNTRIES,
      user: { client_user_id: req.userId },
      webhook: settings?.webhookUrl,
      redirect_uri: settings?.redirectUri,
    };
    const request = 'kind' in body
      ? { ...common, ...LINK_KINDS[body.kind], transactions: body.kind === 'loan' ? undefined : { days_requested: HISTORY_DAYS } }
      : {
          ...common,
          access_token: await tokenOf(req.scope, body.connection_id),
          update: body.choose_accounts ? { account_selection_enabled: true } : undefined,
        };
    const { data } = await plaidCall(() => plaid.linkTokenCreate(request), async (code) => {
      // After permission was withdrawn Plaid may refuse to repair a connection; the client
      // then offers to link the bank anew. That replaces only a revoked connection, and
      // this answer can be the first sign that it is one.
      if ('connection_id' in body && accessWithdrawn(code)) {
        await withUser(db, req.scope, (c) => markRevoked(c, req.userId, body.connection_id));
        throw new HttpError(424, 'this connection can’t be repaired; please link the bank again', 'relink_required');
      }
    });
    res.json({ link_token: data.link_token });
  });

  router.post('/', accepted, linkLimit, async (req, res) => {
    const body = z.strictObject({ public_token: z.string().min(1).max(300) }).parse(req.body);
    const { plaid, worker } = bankOf(req);
    const { data: exchanged } = await plaidCall(() => plaid.itemPublicTokenExchange({ public_token: body.public_token }));
    const connectionId = randomUUID();
    try {
      const { data } = await plaidCall(() => plaid.accountsGet({ access_token: exchanged.access_token }));
      const name = data.item.institution_name || 'Linked institution';
      // Linking the same accounts twice would double every balance and bill.
      const { rows: twins } = await withUser(db, req.scope, (c) => c.query(
        `SELECT DISTINCT c.id, c.status FROM accounts a JOIN connections c ON c.id = a.connection_id
           JOIN jsonb_to_recordset($2::jsonb) AS n(name text, mask text, subtype text)
             ON n.name = a.name AND n.mask IS NOT DISTINCT FROM a.mask AND n.subtype IS NOT DISTINCT FROM a.subtype
          WHERE c.institution_id = $1 AND NOT a.closed`,
        [data.item.institution_id ?? null, JSON.stringify(data.accounts.map((a) => ({ name: a.name, mask: a.mask, subtype: a.subtype })))],
      ));
      if (twins.some((t) => t.status !== 'revoked')) {
        throw new HttpError(409, `${name} is already linked. Use “Choose accounts” on it to add more.`);
      }
      // One whose permission was withdrawn is replaced: linking anew may be the only way back.
      for (const t of twins) await removeConnection({ db, plaid, tokenKeys: config.tokenKeys, environment: req.scope.environment }, req.userId, t.id, req.ip);
      await withUser(db, req.scope, async (c) => {
        await c.query(
          `INSERT INTO connections (id, user_id, plaid_item_id, institution_id, institution_name, access_token_enc,
                                    accept_updates_until, fetch_at, history_checks_left)
           VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 day', now(), $7)`,
          [connectionId, req.userId, exchanged.item_id, data.item.institution_id ?? null, name,
           seal(config.tokenKeys, 'bank-token', exchanged.access_token, tokenContext(connectionId)), HISTORY_CHECKS],
        );
        await recordEvent(c, { event: 'bank_linked', userId: req.userId, connectionId, ip: req.ip });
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
    await withUser(db, req.scope, async (c) => {
      const { rowCount } = await c.query(
        `UPDATE connections SET status = 'ok', error_code = NULL, revoked_at = NULL, revoked_account_ids = '{}',
                accept_updates_until = now() + interval '1 day', history_checks_left = $2,
                fetch_at = CASE WHEN status = 'ok' AND refreshed_at IS NOT NULL
                                THEN GREATEST(now(), refreshed_at + interval '5 minutes') ELSE now() END
          WHERE id = $1`,
        [connectionId, HISTORY_CHECKS],
      );
      if (!rowCount) throw notFound();
      await recordEvent(c, { event: 'bank_reconnected', userId: req.userId, connectionId, ip: req.ip });
    });
    bankOf(req).worker.kick();
    res.status(204).end();
  });

  /** Fetches the whole institution now, live where the bank allows it. */
  router.post('/:id/refresh', async (req, res) => {
    const connectionId = id.parse(req.params.id);
    await withUser(db, req.scope, (c) => reserveRefresh(c, res, connectionId));
    await answered(refreshConnection(bankOf(req), req.userId, connectionId, { manual: true }));
    res.status(204).end();
  });

  router.delete('/:id', async (req, res) => {
    const connectionId = id.parse(req.params.id);
    const from = { db, plaid: bankOf(req).plaid, tokenKeys: config.tokenKeys, environment: req.scope.environment };
    if (!(await removeConnection(from, req.userId, connectionId, req.ip))) throw notFound();
    res.status(204).end();
  });

  /** Which data Plaid can fetch from a bank or servicer, before trying to link it. */
  router.get('/institutions', perUser(30, 60_000), async (req, res) => {
    const { q } = z.object({ q: z.string().trim().min(2).max(80) }).parse(req.query);
    const { data } = await plaidCall(() => bankOf(req).plaid.institutionsSearch({ query: q, country_codes: COUNTRIES, products: null }));
    res.json({
      institutions: data.institutions.slice(0, 8).map((i) => {
        const has = (p: string) => i.products.includes(p as Products);
        return { id: i.institution_id, name: i.name, transactions: has('transactions'), liabilities: has('liabilities'), investments: has('investments') };
      }),
    });
  });

  return router;
}

/**
 * Ends access at Plaid first; if that fails the row stays, so it can be retried.
 * Returns false when there is no such connection.
 */
export async function removeConnection(
  { db, plaid, tokenKeys, environment }: { db: Db; plaid: Plaid; tokenKeys: Keyring; environment: Environment },
  userId: string, connectionId: string, ip?: string,
): Promise<boolean> {
  const scope = { userId, environment };
  for (;;) {
    const { rows: [row] } = await withUser(db, scope, (c) =>
      c.query('SELECT access_token_enc FROM connections WHERE id = $1', [connectionId]));
    if (!row) return false;
    try {
      await plaid.itemRemove({ access_token: open(tokenKeys, 'bank-token', row.access_token_enc, tokenContext(connectionId)) });
    } catch (err) {
      const code = plaidErrorCode(err);
      if (!accessWithdrawn(code) && code !== 'INVALID_ACCESS_TOKEN') { // otherwise access has already ended
        console.error(`removing a Plaid item failed: ${describePlaidError(err)}`);
        throw new HttpError(424, 'the connection could not be removed at Plaid; please try again');
      }
    }
    const done = await withUser(db, scope, async (c) => {
      const { rowCount } = await c.query(
        'DELETE FROM connections WHERE id = $1 AND access_token_enc = $2', [connectionId, row.access_token_enc]);
      if (rowCount) await recordEvent(c, { event: 'bank_removed', userId, connectionId, ip });
      return rowCount || !(await c.query('SELECT 1 FROM connections WHERE id = $1', [connectionId])).rowCount;
    });
    // Otherwise rotate-key stored another token meanwhile, and that one may still have access.
    if (done) return true;
  }
}

async function plaidCall<T>(call: () => Promise<T>, refused?: (code: string | undefined) => Promise<void>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    await refused?.(plaidErrorCode(err));
    console.error(`Plaid request failed: ${describePlaidError(err)}`);
    throw new HttpError(424, 'Plaid could not complete the request; please try again');
  }
}
