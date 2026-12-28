import type { Response } from 'express';
import type pg from 'pg';
import { HttpError, notFound } from '../errors.js';
import { NotReady, ReconnectNeeded } from './refresh.js';

/** After a refresh someone asked for, the same accounts wait this long for the next. */
export const COOLDOWN_SECONDS = 5 * 60;

/** SQL over `connections c`: a fetch is running, or starts within minutes. */
export const REFRESHING =
  "(COALESCE(c.lease_until > now(), false) OR COALESCE(c.fetch_at <= now() + interval '5 minutes', false))";

// One rule for both kinds of refresh, so neither gets around the other: an
// account waits for its bank's last refresh too, and a bank for any of its accounts'.
const secondsLeft = (last: string) =>
  `COALESCE(GREATEST(CEIL(EXTRACT(EPOCH FROM ${last} - now()) + ${COOLDOWN_SECONDS}), 0), 0)::int`;
/** SQL over `accounts a` and `connections c`. */
export const ACCOUNT_COOLDOWN = secondsLeft('GREATEST(a.manual_refreshed_at, c.manual_refreshed_at)');
/** SQL over `connections c`. */
export const CONNECTION_COOLDOWN = secondsLeft(`GREATEST(c.manual_refreshed_at,
  (SELECT max(m.manual_refreshed_at) FROM accounts m WHERE m.connection_id = c.id AND NOT m.closed))`);

/**
 * Locks a connection until the transaction ends. What the caller reads next is
 * then current, and nothing else can start a fetch in between.
 */
export async function lockConnection(c: pg.PoolClient, connectionId: string): Promise<void> {
  const { rowCount } = await c.query('SELECT 1 FROM connections WHERE id = $1 FOR UPDATE', [connectionId]);
  if (!rowCount) throw notFound();
}

/** Takes the lease the worker uses too. The connection must be locked. */
export async function takeLease(c: pg.PoolClient, connectionId: string): Promise<void> {
  const { rows: [row] } = await c.query('SELECT status, lease_until > now() AS busy FROM connections WHERE id = $1', [connectionId]);
  if (row.status === 'login_required' || row.status === 'revoked') throw signInAgain();
  if (row.busy) throw new HttpError(409, 'a refresh is already running');
  await c.query("UPDATE connections SET lease_until = now() + interval '10 minutes' WHERE id = $1", [connectionId]);
}

/** Checks the cooldown and starts it in one locked step, so parallel clicks can't both pass. */
export async function reserveRefresh(c: pg.PoolClient, res: Response, connectionId: string, accountId?: string): Promise<void> {
  await lockConnection(c, connectionId);
  const { rows: [row] } = accountId
    ? await c.query(`SELECT ${ACCOUNT_COOLDOWN} AS wait FROM accounts a JOIN connections c ON c.id = a.connection_id WHERE a.id = $1`, [accountId])
    : await c.query(`SELECT ${CONNECTION_COOLDOWN} AS wait FROM connections c WHERE c.id = $1`, [connectionId]);
  if (!row) throw notFound(); // removed while waiting for the lock
  if (row.wait > 0) {
    res.set('Retry-After', String(row.wait));
    throw new HttpError(429, 'this was refreshed less than 5 minutes ago');
  }
  await takeLease(c, connectionId);
  if (accountId) await c.query('UPDATE accounts SET manual_refreshed_at = now() WHERE id = $1', [accountId]);
  // What the bank finds on request arrives by webhook moments later.
  await c.query(
    `UPDATE connections SET accept_updates_until = GREATEST(accept_updates_until, now() + interval '15 minutes')
            ${accountId ? '' : ', manual_refreshed_at = now(), last_attempt_at = now(), fetch_at = NULL'}
      WHERE id = $1`,
    [connectionId],
  );
}

const signInAgain = () => new HttpError(409, 'your bank needs you to sign in again');

/** Runs a fetch while someone waits for it, turning failures into answers. */
export async function answered(fetching: Promise<void>): Promise<void> {
  try {
    await fetching;
  } catch (err) {
    if (err instanceof ReconnectNeeded) throw signInAgain();
    if (err instanceof NotReady) throw new HttpError(409, 'your bank is still preparing these transactions; please try again later');
    throw new HttpError(424, 'your bank could not be reached; the last saved data is unchanged');
  }
}
