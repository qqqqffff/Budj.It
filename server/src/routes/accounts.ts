import { type Response, Router } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { withUser, type Db } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { monthlyInterest, payoff } from '../money/payoff.js';
import { ReconnectNeeded, refreshConnection, type RefreshDeps } from '../plaid/refresh.js';
import { cents, id, today } from '../validation.js';
import { ACCOUNT_COLUMNS, OWED, upcoming } from './overview.js';

export const COOLDOWN_SECONDS = 5 * 60;

export function accountRoutes(db: Db, refresh: RefreshDeps | undefined): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const { rows } = await withUser(db, req.userId, (c) =>
      c.query(
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts a JOIN connections c ON c.id = a.connection_id
          WHERE NOT a.closed ORDER BY c.institution_name, c.id, a.name`,
      ),
    );
    res.json({ accounts: rows });
  });

  router.get('/:id', async (req, res) => {
    const accountId = id.parse(req.params.id);
    const day = today(req);
    res.json(await withUser(db, req.userId, (c) => detail(c, accountId, day)));
  });

  /** What a different monthly payment does to a loan or card. */
  router.get('/:id/payoff', async (req, res) => {
    const accountId = id.parse(req.params.id);
    const asked = z.object({ payment_cents: z.coerce.number().pipe(cents.min(1)) }).parse(req.query);
    const row = await withUser(db, req.userId, async (c) => (await c.query(
      `SELECT a.current_cents, l.interest_rate::float8 AS rate, l.next_payment_cents
         FROM accounts a JOIN liabilities l ON l.account_id = a.id WHERE a.id = $1`,
      [accountId],
    )).rows[0]);
    if (!row) throw notFound();
    if (row.rate === null || row.current_cents === null) {
      throw new HttpError(422, 'the lender does not report a balance and interest rate for this account');
    }
    res.json({
      balance_cents: row.current_cents,
      interest_rate: row.rate,
      current: row.next_payment_cents ? payoff(row.current_cents, row.rate, row.next_payment_cents) : null,
      proposed: payoff(row.current_cents, row.rate, asked.payment_cents),
    });
  });

  router.post('/:id/refresh', async (req, res) => {
    if (!refresh) throw new HttpError(503, 'bank linking is not configured');
    const accountId = id.parse(req.params.id);
    const account = await withUser(db, req.userId, (c) => reserveRefresh(c, accountId, res));
    try {
      await refreshConnection(refresh, req.userId, account.connection_id, { id: accountId, plaidId: account.plaid_account_id });
    } catch (err) {
      if (err instanceof ReconnectNeeded) throw new HttpError(409, 'your bank needs you to sign in again');
      throw new HttpError(502, 'your bank could not be reached; the last saved data is unchanged');
    }
    res.json(await withUser(db, req.userId, (c) => detail(c, accountId, today(req))));
  });

  return router;
}

/** Checks the cooldown and starts it in one locked step, so parallel clicks can't both pass. */
async function reserveRefresh(c: pg.PoolClient, accountId: string, res: Response) {
  const { rows } = await c.query(
    `SELECT a.connection_id, a.plaid_account_id, c.status, c.lease_until > now() AS busy,
            CEIL(EXTRACT(EPOCH FROM a.manual_refreshed_at + make_interval(secs => $2) - now()))::int AS wait
       FROM accounts a JOIN connections c ON c.id = a.connection_id
      WHERE a.id = $1 AND NOT a.closed FOR UPDATE OF a, c`,
    [accountId, COOLDOWN_SECONDS],
  );
  const row = rows[0];
  if (!row) throw notFound();
  if (row.wait > 0) {
    res.set('Retry-After', String(row.wait));
    throw new HttpError(429, 'this account was refreshed less than 5 minutes ago');
  }
  if (row.status === 'login_required') throw new HttpError(409, 'your bank needs you to sign in again');
  if (row.busy) throw new HttpError(409, 'a refresh is already running');
  await c.query('UPDATE accounts SET manual_refreshed_at = now() WHERE id = $1', [accountId]);
  await c.query(
    `UPDATE connections SET lease_until = now() + interval '5 minutes', accept_updates_until = now() + interval '15 minutes'
      WHERE id = $1`,
    [row.connection_id],
  );
  return row as { connection_id: string; plaid_account_id: string };
}

async function detail(c: pg.PoolClient, accountId: string, day: string) {
  const account = (await c.query(
    `SELECT ${ACCOUNT_COLUMNS}, c.notices,
            GREATEST(CEIL(EXTRACT(EPOCH FROM a.manual_refreshed_at + make_interval(secs => $2) - now())), 0)::int AS cooldown_seconds,
            c.next_refresh_at
       FROM accounts a JOIN connections c ON c.id = a.connection_id WHERE a.id = $1`,
    [accountId, COOLDOWN_SECONDS],
  )).rows[0];
  if (!account) throw notFound();

  const transactions = (await c.query(
    `SELECT id, date, name, merchant_name, amount_cents, category, pending, currency FROM transactions
      WHERE account_id = $1 AND date >= date_trunc('month', $2::date) ORDER BY date DESC, pending DESC, name`,
    [accountId, day],
  )).rows;
  const history = (await c.query(
    'SELECT day, current_cents FROM balance_snapshots WHERE account_id = $1 AND day > $2::date - 90 ORDER BY day',
    [accountId, day],
  )).rows;
  const liability = (await c.query(
    'SELECT *, interest_rate::float8 AS interest_rate FROM liabilities WHERE account_id = $1', [accountId])).rows[0] ?? null;
  const holdings = (await c.query(
    `SELECT security_id, name, ticker, type, quantity, price, value_cents, cost_basis_cents
       FROM holdings WHERE account_id = $1 ORDER BY value_cents DESC`, [accountId])).rows;
  const accounts = (await c.query(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts a JOIN connections c ON c.id = a.connection_id WHERE NOT a.closed`)).rows;
  const items = (await upcoming(c, day, accounts))
    .filter((i) => i.account_id === accountId || i.owed_account_id === accountId);

  const sum = (test: (n: number) => boolean) =>
    transactions.filter((t) => test(t.amount_cents)).reduce((total, t) => total + Math.abs(t.amount_cents), 0);
  const { cooldown_seconds, next_refresh_at, notices, ...rest } = account;
  return {
    account: rest,
    refresh: { cooldown_seconds, next_scheduled_at: next_refresh_at, notices },
    deltas: await deltas(c, account, day),
    month: { money_out_cents: sum((n) => n > 0), money_in_cents: sum((n) => n < 0), transactions },
    history,
    liability: liability && describeLiability(liability, account),
    holdings,
    upcoming: items,
  };
}

/**
 * Balance change over 1 day, 7 days and the month so far. Uses the saved daily
 * balances; before those reach back far enough, bank and card accounts are
 * worked backwards from posted transactions and marked as estimated.
 */
async function deltas(c: pg.PoolClient, account: any, day: string) {
  const { rows } = await c.query(
    `SELECT p.period, s.current_cents AS snapshot, COALESCE((
              SELECT SUM(amount_cents) FROM transactions t
               WHERE t.account_id = $1 AND NOT t.pending AND t.date > p.since), 0)::bigint AS moved,
            EXISTS (SELECT 1 FROM transactions t WHERE t.account_id = $1 AND t.date <= p.since) AS known
       FROM (VALUES ('day', $2::date - 1), ('week', $2::date - 7),
                    ('month', date_trunc('month', $2::date)::date - 1)) AS p(period, since)
       LEFT JOIN LATERAL (SELECT current_cents FROM balance_snapshots
                           WHERE account_id = $1 AND day <= p.since AND day > p.since - 4
                           ORDER BY day DESC LIMIT 1) s ON true`,
    [account.id, day],
  );
  const owed = OWED.has(account.category);
  const canEstimate = account.type === 'depository' || account.type === 'credit';
  const result: Record<string, { change_cents: number; estimated: boolean } | null> = {};
  for (const r of rows) {
    if (account.current_cents === null) result[r.period] = null;
    else if (r.snapshot !== null) result[r.period] = { change_cents: account.current_cents - r.snapshot, estimated: false };
    // Money out raises what is owed on a card and lowers a bank balance.
    else if (canEstimate && r.known) result[r.period] = { change_cents: owed ? r.moved : 0 - r.moved, estimated: true };
    else result[r.period] = null;
  }
  return result;
}

function describeLiability(l: any, account: any) {
  const { account_id: _a, user_id: _u, updated_at: _t, ...fields } = l;
  const balance = account.current_cents as number | null;
  let split = null;
  if (l.interest_rate !== null && balance !== null && l.next_payment_cents) {
    // Student loans report the interest already accrued; otherwise one month's worth.
    const accrued = l.outstanding_interest_cents ?? monthlyInterest(balance, l.interest_rate);
    const interest = Math.min(accrued, l.next_payment_cents);
    split = { payment_cents: l.next_payment_cents, interest_cents: interest, principal_cents: l.next_payment_cents - interest };
  }
  return {
    ...fields,
    next_payment_split: split,
    monthly_interest_cents: l.interest_rate !== null && balance !== null ? monthlyInterest(balance, l.interest_rate) : null,
  };
}
