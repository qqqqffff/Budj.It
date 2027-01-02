import { timingSafeEqual } from 'node:crypto';
import { type RequestHandler } from 'express';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import type pg from 'pg';
import { sha256 } from '../crypto.js';
import { type Environment, withUser, type Db } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { accessWithdrawn, type Plaid } from './client.js';
import { markRevoked } from './refresh.js';
import type { Banks } from './worker.js';

const KEY_CACHE_MS = 24 * 3_600_000;

/** Proves a webhook came from Plaid: ES256 JWT, at most 5 minutes old, bound to the body. */
export function createWebhookVerifier(plaid: Plaid, now: () => number = Date.now) {
  // Plaid retires keys, so one is only trusted for a day before asking again.
  const keys = new Map<string, { jwk: JWK; expiredAt: number | null; fetchedAt: number }>();
  return async (jwt: string | undefined, body: Buffer): Promise<void> => {
    try {
      const { alg, kid } = decodeProtectedHeader(jwt ?? '');
      if (alg !== 'ES256' || !kid) throw new Error('unexpected header');
      let key = keys.get(kid);
      if (!key || now() - key.fetchedAt > KEY_CACHE_MS) {
        const { data } = await plaid.webhookVerificationKeyGet({ key_id: kid });
        key = { jwk: data.key as unknown as JWK, expiredAt: data.key.expired_at, fetchedAt: now() };
        if (keys.size >= 20) keys.clear();
        keys.set(kid, key);
      }
      if (key.expiredAt && key.expiredAt * 1000 <= now()) throw new Error('retired key');
      const { payload } = await jwtVerify(jwt!, await importJWK(key.jwk, 'ES256'), {
        algorithms: ['ES256'], maxTokenAge: '5 min',
      });
      const claimed = Buffer.from(String(payload.request_body_sha256), 'hex');
      const actual = sha256(body);
      if (claimed.length !== actual.length || !timingSafeEqual(claimed, actual)) throw new Error('body mismatch');
    } catch {
      throw new HttpError(401, 'invalid webhook signature');
    }
  };
}

interface Payload {
  webhook_type?: string;
  webhook_code?: string;
  item_id?: string;
  account_id?: string;
  error?: { error_code?: string } | null;
}

/** Webhooks only flag a connection; the worker does the fetching, so replays are harmless. */
export function webhookHandler(db: Db, banks: Banks): RequestHandler {
  const verifiers = new Map(Object.entries(banks).map(([environment, { plaid }]) => [environment, createWebhookVerifier(plaid)]));
  return async (req, res) => {
    // Banks linked before the address named an environment were all sandbox ones
    // (009_environments.sql). Each environment signs for itself, so a wrong name gets nowhere.
    const environment = (req.query.environment ?? 'sandbox') as Environment;
    const verify = verifiers.get(environment);
    if (!verify) throw notFound();
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    await verify(req.get('plaid-verification'), body);
    const event = JSON.parse(body.toString('utf8')) as Payload;
    const { rows } = await db.query('SELECT connection_owner($1) AS user_id', [event.item_id ?? '']);
    const userId = rows[0]?.user_id as string | null;
    if (userId) {
      await withUser(db, { userId, environment }, async (c) => {
        const { rows: [connection] } = await c.query('SELECT id FROM connections WHERE plaid_item_id = $1 FOR UPDATE', [event.item_id]);
        if (connection) await apply(c, event, userId, connection.id);
      });
      banks[environment]!.worker.kick();
    }
    res.status(200).end();
  };
}

async function apply(c: pg.PoolClient, event: Payload, userId: string, connectionId: string): Promise<void> {
  // Once permission is withdrawn, only the user can bring a connection back.
  const update = (change: string) =>
    c.query(`UPDATE connections SET ${change} WHERE id = $1 AND status <> 'revoked'`, [connectionId]);

  if (event.webhook_type === 'TRANSACTIONS') {
    // Data may only be fetched for someone who is around: just after linking,
    // reconnecting or a refresh they asked for. The next visit gets the rest.
    const queue = (also = '') => c.query(
      `UPDATE connections SET fetch_at = now() ${also}
        WHERE id = $1 AND accept_updates_until > now() AND status NOT IN ('login_required', 'revoked')`,
      [connectionId],
    );
    switch (event.webhook_code) {
      case 'HISTORICAL_UPDATE': // everything Plaid will ever have for this link is ready
        await queue(', history_checks_left = 0');
        return;
      case 'INITIAL_UPDATE':
      case 'DEFAULT_UPDATE':
      case 'TRANSACTIONS_REMOVED':
        await queue();
        return;
      // SYNC_UPDATES_AVAILABLE still comes for banks linked when /transactions/sync
      // was in use, but only repeats the ones above.
      default:
        return;
    }
  }
  if (event.webhook_type !== 'ITEM') return;
  switch (event.webhook_code) {
    case 'ERROR':
      if (accessWithdrawn(event.error?.error_code)) await markRevoked(c, userId, connectionId);
      else if (event.error?.error_code === 'ITEM_LOGIN_REQUIRED') {
        await update("status = 'login_required', error_code = 'ITEM_LOGIN_REQUIRED', fetch_at = NULL");
      }
      return;
    case 'USER_PERMISSION_REVOKED':
      await markRevoked(c, userId, connectionId);
      return;
    case 'USER_ACCOUNT_REVOKED':
      if (typeof event.account_id !== 'string') return;
      // Remembered, because a fetch may be running and Plaid may still list the account.
      await c.query(
        `UPDATE connections SET revoked_account_ids = array_append(revoked_account_ids, $2)
          WHERE id = $1 AND $2 <> ALL (revoked_account_ids)`,
        [connectionId, event.account_id],
      );
      await c.query('DELETE FROM accounts WHERE connection_id = $1 AND plaid_account_id = $2', [connectionId, event.account_id]);
      return;
    case 'PENDING_DISCONNECT':
    case 'PENDING_EXPIRATION':
      await update("status = 'pending_disconnect'");
      return;
    case 'LOGIN_REPAIRED': // fetched at the next visit
      await update("status = 'ok', error_code = NULL");
      return;
  }
}
