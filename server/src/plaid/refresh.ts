import type pg from 'pg';
import type { RemovedTransaction, Transaction } from 'plaid/legacy';
import type { Config } from '../config.js';
import { open } from '../crypto.js';
import { withUser, type Db } from '../db.js';
import { describePlaidError, plaidErrorCode, type Plaid } from './client.js';
import { mapAccount, mapHoldings, mapLiabilities, mapStream, toCents } from './map.js';

export interface RefreshDeps {
  config: Config;
  db: Db;
  plaid: Plaid;
}

/** The bank needs the user to sign in again before anything can be fetched. */
export class ReconnectNeeded extends Error {}

export const tokenContext = (connectionId: string) => `connection:${connectionId}`;

const RECONNECT = new Set(['ITEM_LOGIN_REQUIRED', 'ITEM_LOCKED', 'USER_SETUP_REQUIRED', 'ACCESS_NOT_GRANTED', 'ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN']);

/**
 * Fetches a connection's data and stores it. The caller must hold the lease.
 * With `onlyAccount` (a manual refresh), balances, loan details and holdings are
 * limited to that account; transactions share one cursor per connection.
 */
export async function refreshConnection(
  deps: RefreshDeps,
  userId: string,
  connectionId: string,
  onlyAccount?: { id: string; plaidId: string },
): Promise<void> {
  const { config, db } = deps;
  const connection = await withUser(db, userId, async (c) => {
    const { rows } = await c.query(
      `SELECT access_token_enc, sync_cursor, created_at > now() - interval '1 day' AS is_new
         FROM connections WHERE id = $1`,
      [connectionId],
    );
    return rows[0];
  });
  if (!connection) return; // removed while queued

  try {
    const accessToken = open(config.tokenKey, connection.access_token_enc, tokenContext(connectionId));
    const data = await fetchAll(deps, accessToken, connection.sync_cursor, onlyAccount?.plaidId);
    await withUser(db, userId, (c) => store(c, userId, connectionId, data, connection.is_new, onlyAccount !== undefined));
  } catch (err) {
    const code = plaidErrorCode(err);
    const reconnect = code !== undefined && RECONNECT.has(code);
    console.error(`refresh of connection ${connectionId} failed: ${describePlaidError(err)}`);
    await withUser(db, userId, (c) =>
      c.query(
        `UPDATE connections SET status = $2, error_code = $3, lease_until = NULL,
                next_refresh_at = GREATEST(next_refresh_at, now() + interval '1 hour')
          WHERE id = $1`,
        [connectionId, reconnect ? 'login_required' : 'error', code ?? 'UNAVAILABLE'],
      ),
    );
    throw reconnect ? new ReconnectNeeded() : err;
  }
}

type Fetched = Awaited<ReturnType<typeof fetchAll>>;

async function fetchAll(deps: RefreshDeps, access_token: string, cursor: string | null, onlyPlaidId?: string) {
  const { plaid, config } = deps;
  const notices: string[] = [];
  const options = onlyPlaidId ? { account_ids: [onlyPlaidId] } : undefined;

  /** Optional data: a bank or plan without it leaves a notice instead of failing. */
  async function optional<T>(label: string, call: () => Promise<{ data: T }>): Promise<T | null> {
    try {
      return (await call()).data;
    } catch (err) {
      const code = plaidErrorCode(err);
      if (!code || RECONNECT.has(code)) throw err;
      console.warn(`${label} unavailable: ${describePlaidError(err)}`);
      notices.push(label);
      return null;
    }
  }

  const { data: base } = await plaid.accountsGet({ access_token });
  let accounts = base.accounts;
  if (onlyPlaidId && config.plaid?.liveRefresh) {
    const live = await optional('live balance', () => plaid.accountsBalanceGet({ access_token, options }));
    accounts = live?.accounts ?? accounts;
  }
  if (onlyPlaidId) accounts = accounts.filter((a) => a.account_id === onlyPlaidId);

  // Calling an endpoint can add (and bill) its product, so only use linked ones.
  const products = new Set<string>([...(base.item.products ?? []), ...base.item.billed_products]);
  const has = (types: string[]) => accounts.some((a) => types.includes(a.type));

  const liabilities = products.has('liabilities') && has(['credit', 'loan'])
    ? await optional('loan and card details', () => plaid.liabilitiesGet({ access_token, options })) : null;
  const investments = products.has('investments') && has(['investment', 'brokerage'])
    ? await optional('holdings', () => plaid.investmentsHoldingsGet({ access_token, options })) : null;

  let transactions: Awaited<ReturnType<typeof syncTransactions>> | null = null;
  let streams: ReturnType<typeof mapStream>[] | null = null;
  if (products.has('transactions')) {
    if (onlyPlaidId && config.plaid?.liveRefresh) {
      // Asks the bank for new transactions; they arrive by webhook moments later.
      await optional('live transactions', () => plaid.transactionsRefresh({ access_token }));
    }
    transactions = await syncTransactions(plaid, access_token, cursor);
    // Recurring streams need the initial history to be in place.
    if (transactions.ready) {
      const recurring = await optional('bill and income predictions', () => plaid.transactionsRecurringGet({ access_token }));
      if (recurring) {
        streams = [
          ...recurring.inflow_streams.filter((s) => s.is_active).map((s) => mapStream(s, 'in')),
          ...recurring.outflow_streams.filter((s) => s.is_active).map((s) => mapStream(s, 'out')),
        ];
      }
    }
  }

  return {
    products: [...products],
    allPlaidIds: base.accounts.map((a) => a.account_id),
    accounts: accounts.map(mapAccount),
    liabilities: liabilities && mapLiabilities(liabilities.liabilities),
    holdings: investments && mapHoldings(investments.holdings, investments.securities),
    transactions,
    streams,
    notices,
  };
}

async function syncTransactions(plaid: Plaid, access_token: string, start: string | null) {
  for (let attempt = 1; ; attempt++) {
    const changed: Transaction[] = [];
    const removed: RemovedTransaction[] = [];
    let cursor = start ?? undefined;
    try {
      for (;;) {
        const { data } = await plaid.transactionsSync({ access_token, cursor, count: 500 });
        changed.push(...data.added, ...data.modified);
        removed.push(...data.removed);
        cursor = data.next_cursor;
        if (!data.has_more) {
          const status: string = data.transactions_update_status;
          return {
            changed, removed, cursor: cursor || null,
            ready: status !== 'NOT_READY',
            complete: status !== 'NOT_READY' && status !== 'INITIAL_UPDATE_COMPLETE',
          };
        }
      }
    } catch (err) {
      // Data shifted mid-read: every page must be re-read from the start cursor.
      if (plaidErrorCode(err) !== 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' || attempt === 3) throw err;
    }
  }
}

/** One transaction, cursor included, so a crash replays instead of losing changes. */
async function store(
  c: pg.PoolClient, userId: string, connectionId: string, data: Fetched, isNew: boolean, manual: boolean,
): Promise<void> {
  const json = JSON.stringify;

  await c.query(
    `INSERT INTO accounts (user_id, connection_id, plaid_account_id, name, official_name, mask, type, subtype,
                           category, current_cents, available_cents, limit_cents, currency, refreshed_at)
     SELECT $1, $2, r.plaid_account_id, r.name, r.official_name, r.mask, r.type, r.subtype,
            r.category, r.current_cents, r.available_cents, r.limit_cents, r.currency, now()
       FROM jsonb_to_recordset($3::jsonb) AS r(plaid_account_id text, name text, official_name text, mask text,
            type text, subtype text, category text, current_cents bigint, available_cents bigint,
            limit_cents bigint, currency text)
     ON CONFLICT (plaid_account_id) DO UPDATE SET
            name = EXCLUDED.name, official_name = EXCLUDED.official_name, mask = EXCLUDED.mask,
            type = EXCLUDED.type, subtype = EXCLUDED.subtype, category = EXCLUDED.category,
            current_cents = EXCLUDED.current_cents, available_cents = EXCLUDED.available_cents,
            limit_cents = EXCLUDED.limit_cents, currency = EXCLUDED.currency, refreshed_at = now()`,
    [userId, connectionId, json(data.accounts)],
  );
  // Accounts the user stopped sharing, or that were closed, leave the overview.
  await c.query(
    'UPDATE accounts SET closed = (plaid_account_id <> ALL ($2)) WHERE connection_id = $1',
    [connectionId, data.allPlaidIds],
  );
  const touched = data.accounts.map((a) => a.plaid_account_id);
  await c.query(
    `INSERT INTO balance_snapshots (account_id, user_id, day, current_cents)
     SELECT id, user_id, (now() AT TIME ZONE 'UTC')::date, current_cents
       FROM accounts WHERE plaid_account_id = ANY ($1) AND current_cents IS NOT NULL
     ON CONFLICT (account_id, day) DO UPDATE SET current_cents = EXCLUDED.current_cents`,
    [touched],
  );

  if (data.transactions) {
    const { changed, removed } = data.transactions;
    await c.query('DELETE FROM transactions WHERE plaid_transaction_id = ANY ($1)', [
      removed.map((t) => t.transaction_id),
    ]);
    // A transaction added and later modified within one sync appears twice.
    const latest = new Map(changed.map((t) => [t.transaction_id, t]));
    await c.query(
      `INSERT INTO transactions (user_id, account_id, plaid_transaction_id, amount_cents, currency, date, name,
                                 merchant_name, category, category_detail, pending)
       SELECT $1, a.id, r.id, r.amount_cents, r.currency, r.date, r.name, r.merchant_name, r.category,
              r.category_detail, r.pending
         FROM jsonb_to_recordset($2::jsonb) AS r(id text, account text, amount_cents bigint, currency text,
              date date, name text, merchant_name text, category text, category_detail text, pending boolean)
         JOIN accounts a ON a.plaid_account_id = r.account
       ON CONFLICT (plaid_transaction_id) DO UPDATE SET
              account_id = EXCLUDED.account_id, amount_cents = EXCLUDED.amount_cents, date = EXCLUDED.date,
              name = EXCLUDED.name, merchant_name = EXCLUDED.merchant_name, category = EXCLUDED.category,
              category_detail = EXCLUDED.category_detail, pending = EXCLUDED.pending`,
      [userId, json([...latest.values()].map((t) => ({
        id: t.transaction_id, account: t.account_id, amount_cents: toCents(t.amount),
        currency: t.iso_currency_code ?? 'USD', date: t.date, name: t.name, merchant_name: t.merchant_name ?? null,
        category: t.personal_finance_category?.primary ?? null,
        category_detail: t.personal_finance_category?.detailed ?? null, pending: t.pending,
      })))],
    );
    await c.query('UPDATE connections SET sync_cursor = $2 WHERE id = $1', [connectionId, data.transactions.cursor]);
  }

  if (data.liabilities) {
    await c.query('DELETE FROM liabilities l USING accounts a WHERE a.id = l.account_id AND a.plaid_account_id = ANY ($1)', [touched]);
    await c.query(
      `INSERT INTO liabilities
       SELECT a.id, $1, r.kind, r.interest_rate, r.interest_rate_type, r.next_payment_due_date, r.next_payment_cents,
              r.last_payment_cents, r.last_payment_date, r.last_statement_cents, r.last_statement_date,
              r.outstanding_interest_cents, r.ytd_interest_cents, r.ytd_principal_cents, r.origination_cents,
              r.origination_date, r.payoff_date, r.past_due_cents, r.is_overdue, r.status_text, r.plan_text, r.aprs, now()
         FROM jsonb_to_recordset($2::jsonb) AS r(plaid_account_id text, kind text, interest_rate numeric,
              interest_rate_type text, next_payment_due_date date, next_payment_cents bigint, last_payment_cents bigint,
              last_payment_date date, last_statement_cents bigint, last_statement_date date,
              outstanding_interest_cents bigint, ytd_interest_cents bigint, ytd_principal_cents bigint,
              origination_cents bigint, origination_date date, payoff_date date, past_due_cents bigint,
              is_overdue boolean, status_text text, plan_text text, aprs jsonb)
         JOIN accounts a ON a.plaid_account_id = r.plaid_account_id`,
      [userId, json(data.liabilities)],
    );
  }

  if (data.holdings) {
    await c.query('DELETE FROM holdings h USING accounts a WHERE a.id = h.account_id AND a.plaid_account_id = ANY ($1)', [touched]);
    await c.query(
      `INSERT INTO holdings (account_id, user_id, security_id, name, ticker, type, quantity, price, value_cents, cost_basis_cents)
       SELECT a.id, $1, r.security_id, r.name, r.ticker, r.type, r.quantity, r.price, r.value_cents, r.cost_basis_cents
         FROM jsonb_to_recordset($2::jsonb) AS r(plaid_account_id text, security_id text, name text, ticker text,
              type text, quantity float8, price float8, value_cents bigint, cost_basis_cents bigint)
         JOIN accounts a ON a.plaid_account_id = r.plaid_account_id`,
      [userId, json(data.holdings)],
    );
  }

  if (data.streams) {
    await c.query(
      'DELETE FROM recurring_streams s USING accounts a WHERE a.id = s.account_id AND a.connection_id = $1',
      [connectionId],
    );
    await c.query(
      `INSERT INTO recurring_streams (stream_id, account_id, user_id, direction, name, category, category_detail,
                                      frequency, last_cents, average_cents, last_date, predicted_next_date, transaction_ids)
       SELECT r.stream_id, a.id, $1, r.direction, r.name, r.category, r.category_detail, r.frequency, r.last_cents,
              r.average_cents, r.last_date, r.predicted_next_date, ARRAY(SELECT jsonb_array_elements_text(r.transaction_ids))
         FROM jsonb_to_recordset($2::jsonb) AS r(plaid_account_id text, stream_id text, direction text, name text,
              category text, category_detail text, frequency text, last_cents bigint, average_cents bigint,
              last_date date, predicted_next_date date, transaction_ids jsonb)
         JOIN accounts a ON a.plaid_account_id = r.plaid_account_id`,
      [userId, json(data.streams)],
    );
  }

  // A manual refresh covers one account, so it never postpones the daily one.
  // A new connection is polled until Plaid has loaded its history.
  const loading = isNew && data.transactions !== null && !data.transactions.complete;
  await c.query(
    `UPDATE connections SET status = CASE WHEN status = 'pending_disconnect' THEN status ELSE 'ok' END,
            error_code = NULL, lease_until = NULL, products = $2, notices = $3,
            refreshed_at = CASE WHEN $4 THEN refreshed_at ELSE now() END,
            next_refresh_at = CASE WHEN $4 THEN next_refresh_at
                                   WHEN $5 THEN now() + interval '5 minutes'
                                   ELSE now() + interval '1 day' END
      WHERE id = $1`,
    [connectionId, data.products, data.notices, manual, loading],
  );
}
