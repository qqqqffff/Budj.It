import { Router } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { withUser, type Db } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { monthlyInterest, payoff } from '../money/payoff.js';
import { perUser } from '../limits.js';
import { ACCOUNT_COOLDOWN, answered, lockConnection, REFRESHING, reserveRefresh, takeLease } from '../plaid/manual.js';
import { loadOlder, oldestAllowed, refreshConnection, TRANSACTION_TYPES, utcToday } from '../plaid/refresh.js';
import type { Banks } from '../plaid/worker.js';
import { cents, date, id, today } from '../validation.js';
import { ACCOUNT_COLUMNS, OWED, upcoming } from './overview.js';

export function accountRoutes(db: Db, banks: Banks): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const { rows } = await withUser(db, req.scope, (c) =>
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
    res.json(await withUser(db, req.scope, (c) => detail(c, accountId, day)));
  });

  /** What a different monthly payment does to a loan or card. */
  router.get('/:id/payoff', async (req, res) => {
    const accountId = id.parse(req.params.id);
    const asked = z.object({ payment_cents: z.coerce.number().pipe(cents.min(1)) }).parse(req.query);
    const row = await withUser(db, req.scope, async (c) => (await c.query(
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
    const refresh = banks[req.scope.environment];
    if (!refresh) throw new HttpError(503, 'bank linking is not configured');
    const accountId = id.parse(req.params.id);
    const account = await withUser(db, req.scope, async (c) => {
      const found = await findOpen(c, accountId);
      await reserveRefresh(c, res, found.connection_id, accountId);
      return found;
    });
    await answered(refreshConnection(refresh, req.userId, account.connection_id, { manual: true, onlyPlaidId: account.plaid_account_id }));
    res.json(await withUser(db, req.scope, (c) => detail(c, accountId, today(req))));
  });

  /** Everything stored from `from` on, or all of it. */
  router.get('/:id/transactions', async (req, res) => {
    const accountId = id.parse(req.params.id);
    const { from } = z.object({ from: date.optional() }).parse(req.query);
    res.json(await withUser(db, req.scope, (c) => stored(c, accountId, banks[req.scope.environment] !== undefined, from)));
  });

  /** "Load older": 90 more days for this account, then everything stored. */
  router.post('/:id/history', perUser(40, 3_600_000), async (req, res) => {
    const refresh = banks[req.scope.environment];
    if (!refresh) throw new HttpError(503, 'bank linking is not configured');
    const accountId = id.parse(req.params.id);
    const account = await withUser(db, req.scope, async (c) => {
      const { connection_id } = await findOpen(c, accountId);
      await lockConnection(c, connection_id);
      const found = await findOpen(c, accountId); // again, now that nothing can change it
      if (!found.transactions_from || !TRANSACTION_TYPES.includes(found.type)) {
        throw new HttpError(409, 'older transactions are not available for this account yet');
      }
      if (found.transactions_from <= oldestAllowed(utcToday())) return null; // nothing older is kept
      await takeLease(c, connection_id);
      return { ...found, transactions_from: found.transactions_from };
    });
    if (account) await answered(loadOlder(refresh, req.userId, account));
    res.json(await withUser(db, req.scope, (c) => stored(c, accountId, true)));
  });

  return router;
}

async function findOpen(c: pg.PoolClient, accountId: string) {
  const { rows } = await c.query(
    'SELECT connection_id, plaid_account_id, type, transactions_from FROM accounts WHERE id = $1 AND NOT closed', [accountId]);
  if (!rows[0]) throw notFound();
  return rows[0] as { connection_id: string; plaid_account_id: string; type: string; transactions_from: string | null };
}

const TRANSACTION_COLUMNS = 'id, date, name, merchant_name, amount_cents, category, pending, currency';
const NEWEST_FIRST = 'ORDER BY date DESC, pending DESC, name';

async function stored(c: pg.PoolClient, accountId: string, canFetch: boolean, from?: string) {
  const { rows: [account] } = await c.query(
    `SELECT a.type, a.closed, a.transactions_from, c.status FROM accounts a JOIN connections c ON c.id = a.connection_id WHERE a.id = $1`,
    [accountId],
  );
  if (!account) throw notFound();
  const { rows: transactions } = await c.query(
    `SELECT ${TRANSACTION_COLUMNS} FROM transactions WHERE account_id = $1 AND ($2::date IS NULL OR date >= $2) ${NEWEST_FIRST}`,
    [accountId, from ?? null],
  );
  return {
    transactions,
    stored_from: account.transactions_from as string | null,
    older_available: canFetch && !account.closed && TRANSACTION_TYPES.includes(account.type)
      && !['login_required', 'revoked'].includes(account.status)
      && account.transactions_from !== null && account.transactions_from > oldestAllowed(utcToday()),
  };
}

async function detail(c: pg.PoolClient, accountId: string, day: string) {
  const account = (await c.query(
    `SELECT ${ACCOUNT_COLUMNS}, c.notices, ${ACCOUNT_COOLDOWN} AS cooldown_seconds, ${REFRESHING} AS refreshing
       FROM accounts a JOIN connections c ON c.id = a.connection_id WHERE a.id = $1`,
    [accountId],
  )).rows[0];
  if (!account) throw notFound();

  const transactions = (await c.query(
    `SELECT ${TRANSACTION_COLUMNS} FROM transactions
      WHERE account_id = $1 AND date >= date_trunc('month', $2::date) ${NEWEST_FIRST}`,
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
  const { cooldown_seconds, refreshing, notices, ...rest } = account;
  return {
    account: rest,
    refresh: { cooldown_seconds, refreshing, notices },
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
