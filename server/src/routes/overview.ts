import { Router } from 'express';
import type pg from 'pg';
import { withUser, type Db } from '../db.js';
import { addDays } from '../money/dates.js';
import { buildUpcoming, WINDOW_DAYS } from '../money/upcoming.js';
import { REFRESHING } from '../plaid/manual.js';
import { today } from '../validation.js';

const CATEGORIES = [
  ['checking', 'Checking'],
  ['savings', 'Savings'],
  ['brokerage', 'Brokerage'],
  ['installment', 'Installment loans'],
  ['credit', 'Credit cards'],
  ['other', 'Other'],
] as const;
export const OWED = new Set(['installment', 'credit']);

export const ACCOUNT_COLUMNS = `
  a.id, a.connection_id, a.name, a.official_name, a.mask, a.type, a.subtype, a.category, a.current_cents,
  a.available_cents, a.limit_cents, a.currency, a.refreshed_at, c.institution_name AS institution,
  c.status AS connection_status`;

export function overviewRoutes(db: Db): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const day = today(req);
    const data = await withUser(db, req.userId, async (c) => {
      const accounts = (await c.query(
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts a JOIN connections c ON c.id = a.connection_id
          WHERE NOT a.closed ORDER BY c.institution_name, a.name`,
      )).rows;
      return { accounts, upcoming: await upcoming(c, day, accounts), connections: (await c.query(
        `SELECT c.id, c.institution_name, c.status, c.refreshed_at, ${REFRESHING} AS refreshing
           FROM connections c ORDER BY c.institution_name`)).rows };
    });

    const { accounts, connections } = data;
    // Balances in another currency are listed but can't be added to dollars.
    const total = (key: string) => accounts
      .filter((a) => a.category === key && a.currency === 'USD')
      .reduce((sum, a) => sum + (a.current_cents ?? 0), 0);
    const categories = CATEGORIES
      .map(([key, label]) => ({
        key, label, owed: OWED.has(key), total_cents: total(key),
        accounts: accounts.filter((a) => a.category === key),
      }))
      .filter((cat) => cat.key !== 'other' || cat.accounts.length > 0);
    const assets = categories.filter((cat) => !cat.owed).reduce((sum, cat) => sum + cat.total_cents, 0);
    const debts = categories.filter((cat) => cat.owed).reduce((sum, cat) => sum + cat.total_cents, 0);

    res.json({
      net_worth_cents: assets - debts,
      assets_cents: assets,
      debts_cents: debts,
      categories,
      upcoming: { from: day, to: addDays(day, WINDOW_DAYS), items: data.upcoming },
      connections,
    });
  });

  return router;
}

export async function upcoming(c: pg.PoolClient, day: string, accounts: any[]) {
  const liabilities = (await c.query('SELECT * FROM liabilities')).rows;
  const streams = (await c.query('SELECT * FROM recurring_streams')).rows;
  const payments = (await c.query(
    `SELECT t.plaid_transaction_id, t.account_id, t.amount_cents, t.date, t.category
       FROM transactions t JOIN accounts a ON a.id = t.account_id
      WHERE a.category IN ('checking', 'savings') AND t.amount_cents > 0 AND t.date > $1::date - 75`,
    [day],
  )).rows;
  return buildUpcoming({ today: day, accounts, liabilities, streams, payments });
}
