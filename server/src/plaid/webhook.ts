import { timingSafeEqual } from 'node:crypto';
import { type RequestHandler } from 'express';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import { sha256 } from '../crypto.js';
import { withUser, type Db } from '../db.js';
import { HttpError } from '../errors.js';
import type { Plaid } from './client.js';
import type { Worker } from './worker.js';

/** Proves a webhook came from Plaid: ES256 JWT, at most 5 minutes old, bound to the body. */
export function createWebhookVerifier(plaid: Plaid) {
  const keys = new Map<string, JWK>();
  return async (jwt: string | undefined, body: Buffer): Promise<void> => {
    try {
      const { alg, kid } = decodeProtectedHeader(jwt ?? '');
      if (alg !== 'ES256' || !kid) throw new Error('unexpected header');
      let jwk = keys.get(kid);
      if (!jwk) {
        const { data } = await plaid.webhookVerificationKeyGet({ key_id: kid });
        jwk = data.key as unknown as JWK;
        if (keys.size >= 20) keys.clear();
        keys.set(kid, jwk);
      }
      const { payload } = await jwtVerify(jwt!, await importJWK(jwk, 'ES256'), {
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
  error?: { error_code?: string } | null;
}

/** Webhooks only flag a connection; the worker does the fetching, so replays are harmless. */
export function webhookHandler(db: Db, plaid: Plaid, worker: Worker): RequestHandler {
  const verify = createWebhookVerifier(plaid);
  return async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    await verify(req.get('plaid-verification'), body);
    const event = JSON.parse(body.toString('utf8')) as Payload;
    const { rows } = await db.query('SELECT connection_owner($1) AS user_id', [event.item_id ?? '']);
    if (rows[0]?.user_id) {
      const change = effect(event);
      if (change) {
        await withUser(db, rows[0].user_id, (c) => c.query(`UPDATE connections SET ${change} WHERE plaid_item_id = $1`, [event.item_id]));
        worker.kick();
      }
    }
    res.status(200).end();
  };
}

function effect(event: Payload): string | null {
  if (event.webhook_type === 'TRANSACTIONS' && event.webhook_code === 'SYNC_UPDATES_AVAILABLE') {
    // Outside the first load and manual refreshes, data changes once a day.
    return 'next_refresh_at = CASE WHEN accept_updates_until > now() THEN now() ELSE next_refresh_at END';
  }
  if (event.webhook_type !== 'ITEM') return null;
  switch (event.webhook_code) {
    case 'ERROR':
      return event.error?.error_code === 'ITEM_LOGIN_REQUIRED'
        ? "status = 'login_required', error_code = 'ITEM_LOGIN_REQUIRED'" : null;
    case 'USER_PERMISSION_REVOKED':
      return "status = 'login_required', error_code = 'USER_PERMISSION_REVOKED'";
    case 'PENDING_DISCONNECT':
    case 'PENDING_EXPIRATION':
      return "status = 'pending_disconnect'";
    case 'LOGIN_REPAIRED':
      return "status = 'ok', error_code = NULL, next_refresh_at = now()";
    default:
      return null;
  }
}
