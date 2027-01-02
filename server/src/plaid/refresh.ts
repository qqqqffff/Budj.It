import type pg from 'pg';
import type { Transaction } from 'plaid/legacy';
import type { Config } from '../config.js';
import { open } from '../crypto.js';
import { type Environment, withUser, type Db } from '../db.js';
import { recordEvent } from '../events.js';
import { addDays, isoDay } from '../money/dates.js';
import { accessWithdrawn, describePlaidError, HISTORY_DAYS, plaidErrorCode, type Plaid } from './client.js';
import { mapAccount, mapHoldings, mapLiabilities, mapStream, toCents } from './map.js';

export interface RefreshDeps {
  config: Config;
  db: Db;
  plaid: Plaid;
  /** Where `plaid` connects to. Only connections of this environment are found. */
  environment: Environment;
}

/** The bank needs the user to sign in again before anything can be fetched. */
export class ReconnectNeeded extends Error {}
/** Plaid is still collecting an account's past transactions. */
export class NotReady extends Error {}

export const tokenContext = (connectionId: string) => `connection:${connectionId}`;

const RECONNECT = new Set(['ITEM_LOGIN_REQUIRED', 'ITEM_LOCKED', 'USER_SETUP_REQUIRED', 'ACCESS_NOT_GRANTED', 'INVALID_ACCESS_TOKEN']);
const reconnectNeeded = (code: string | undefined) => accessWithdrawn(code) || (code !== undefined && RECONNECT.has(code));

/** Days fetched the first time an account is seen, and per "load older". */
const LOAD_DAYS = 90;
/** Days fetched after that; more after an absence (see windowStart). */
const RECENT_DAYS = 14;
/**
 * How far a longer fetch reaches back before the last one. Transactions change
 * for about a week while they post; ones still pending are followed further.
 */
const OVERLAP_DAYS = 7;
/** While Plaid is still collecting, it returns the last 30 days only. Anything older proves it has finished. */
const PARTIAL_DAYS = 35;
/** Looks for the history of a new link or account this many times when no webhook says it is ready. */
export const HISTORY_CHECKS = 5;
/** Minutes until the next look, by how many are left: 1, 2, 5, 15 and 60. */
const HISTORY_WAITS = [60, 15, 5, 2, 1];

/** Plaid has transactions for these types only; investments have their own endpoint. */
export const TRANSACTION_TYPES = ['depository', 'credit', 'loan'];

export const utcToday = () => isoDay(new Date());
export const oldestAllowed = (today: string) => addDays(today, -HISTORY_DAYS);
const earliest = (...days: string[]) => days.reduce((a, b) => (a < b ? a : b));
const latest = (a: string, b: string) => (a > b ? a : b);

/** How much to fetch. */
export interface What {
  /** Someone pressed refresh: ask the bank for live data, not Plaid's last copy. */
  manual?: boolean;
  /** Limit balances, transactions, loan details and holdings to this account. */
  onlyPlaidId?: string;
}

/** Fetches a connection's data and stores it. The caller must hold the lease. */
export async function refreshConnection(deps: RefreshDeps, userId: string, connectionId: string, what: What = {}): Promise<void> {
  const { config, db, environment } = deps;
  const scope = { userId, environment };
  const known = await withUser(db, scope, async (c) => {
    const { rows } = await c.query(
      'SELECT access_token_enc, history_checks_left, revoked_account_ids FROM connections WHERE id = $1', [connectionId]);
    const accounts = await c.query(
      `SELECT plaid_account_id, transactions_through,
              (SELECT min(date) FROM transactions t WHERE t.account_id = a.id AND t.pending) AS pending_since
         FROM accounts a WHERE connection_id = $1`,
      [connectionId],
    );
    return rows[0] && {
      ...rows[0] as { access_token_enc: Buffer; history_checks_left: number; revoked_account_ids: string[] },
      accounts: new Map<string, KnownAccount>(accounts.rows.map((a) => [a.plaid_account_id, a])),
    };
  });
  if (!known) return; // removed while queued

  try {
    const accessToken = open(config.tokenKeys, 'bank-token', known.access_token_enc, tokenContext(connectionId));
    const data = await fetchAll(deps, accessToken, known, what);
    await withUser(db, scope, (c) => store(c, userId, connectionId, data, what.onlyPlaidId === undefined));
  } catch (err) {
    return failed(deps, userId, connectionId, err, what.onlyPlaidId ? 'account' : 'all');
  }
}

/**
 * Fetches the 90 days before what is stored, for one account. The caller must
 * hold the lease, so this cannot race a refresh for the same days.
 */
export async function loadOlder(
  deps: RefreshDeps, userId: string,
  account: { connection_id: string; plaid_account_id: string; transactions_from: string },
): Promise<void> {
  const { config, db, plaid, environment } = deps;
  const scope = { userId, environment };
  const { connection_id, plaid_account_id } = account;
  const end = addDays(account.transactions_from, -1);
  const start = latest(addDays(account.transactions_from, -LOAD_DAYS), oldestAllowed(utcToday()));
  try {
    const { rows } = await withUser(db, scope, (c) =>
      c.query('SELECT access_token_enc FROM connections WHERE id = $1', [connection_id]));
    if (!rows[0]) return; // removed meanwhile
    const accessToken = open(config.tokenKeys, 'bank-token', rows[0].access_token_enc, tokenContext(connection_id));
    const transactions = await fetchTransactions(plaid, accessToken, [plaid_account_id], start, end);
    await withUser(db, scope, async (c) => {
      const connection = await release(c, connection_id);
      if (!connection || connection.status === 'revoked' || !transactions) return;
      await storeWindow(c, userId, { start, end, ids: [plaid_account_id], transactions, complete: true });
    });
    if (!transactions) throw new NotReady();
  } catch (err) {
    if (err instanceof NotReady) throw err;
    return failed(deps, userId, connection_id, err, 'history');
  }
}

/** Ends the lease and holds the row, so what follows cannot interleave with a removal or a webhook. */
async function release(c: pg.PoolClient, connectionId: string) {
  const { rows } = await c.query(
    'UPDATE connections SET lease_until = NULL WHERE id = $1 RETURNING status, revoked_account_ids', [connectionId]);
  return rows[0] as { status: string; revoked_account_ids: string[] } | undefined;
}

/** Records a failed fetch and rethrows. Nothing is retried until someone visits or asks again. */
async function failed(
  deps: RefreshDeps, userId: string, connectionId: string, err: unknown, what: 'all' | 'account' | 'history',
): Promise<never> {
  const code = plaidErrorCode(err);
  const reconnect = reconnectNeeded(code);
  console.error(`refresh of connection ${connectionId} failed: ${describePlaidError(err)}`);
  await withUser(deps.db, { userId, environment: deps.environment }, async (c) => {
    await release(c, connectionId);
    if (accessWithdrawn(code)) {
      await markRevoked(c, userId, connectionId);
    } else if (reconnect || what !== 'history') { // older transactions say nothing about the current data
      await c.query(
        `UPDATE connections SET status = $2, error_code = $3, fetch_at = CASE WHEN $4 THEN NULL ELSE fetch_at END
          WHERE id = $1 AND status <> 'revoked'`,
        [connectionId, reconnect ? 'login_required' : 'error', code ?? 'UNAVAILABLE', reconnect || what === 'all'],
      );
    }
  });
  throw reconnect ? new ReconnectNeeded() : err;
}

/** Stops fetching at once; the data is erased after 30 days unless the user reconnects. */
export async function markRevoked(c: pg.PoolClient, userId: string, connectionId: string): Promise<void> {
  const { rowCount } = await c.query(
    `UPDATE connections SET status = 'revoked', error_code = 'USER_PERMISSION_REVOKED', revoked_at = now(), fetch_at = NULL
      WHERE id = $1 AND status <> 'revoked'`,
    [connectionId],
  );
  if (rowCount) await recordEvent(c, { event: 'bank_permission_revoked', userId, connectionId });
}

interface KnownAccount {
  /** How far Plaid's data reached at the last fetch; null until the first load is complete. */
  transactions_through: string | null;
  pending_since: string | null;
}

/**
 * The first day to ask for. Plaid's data for the last fetch ended at
 * `transactions_through`, so an absence, or a bank that could not be reached for
 * a while, leaves no hole. A pending transaction posts under a new ID, so its
 * day is asked for again however old it is; otherwise it would stay as a duplicate.
 */
export function windowStart(today: string, account: KnownAccount | undefined): string {
  if (!account?.transactions_through) return addDays(today, -LOAD_DAYS);
  return latest(oldestAllowed(today), earliest(
    addDays(today, -RECENT_DAYS), addDays(account.transactions_through, -OVERLAP_DAYS), account.pending_since ?? today));
}

/** One range of days for the accounts in `ids`, replacing what is stored for exactly those. */
interface Window {
  start: string;
  end: string;
  ids: string[];
  transactions: Transaction[];
  /** False while Plaid may still add to these days. */
  complete: boolean;
}

type Fetched = Awaited<ReturnType<typeof fetchAll>>;

async function fetchAll(
  deps: RefreshDeps, access_token: string,
  known: { history_checks_left: number; revoked_account_ids: string[]; accounts: Map<string, KnownAccount> },
  { manual, onlyPlaidId }: What,
) {
  const { plaid, config } = deps;
  const live = manual && config.plaid?.liveRefresh;
  const notices: string[] = [];
  const options = onlyPlaidId ? { account_ids: [onlyPlaidId] } : undefined;

  /** Optional data: a bank or plan without it leaves a notice instead of failing. */
  async function optional<T>(label: string, call: () => Promise<{ data: T }>): Promise<T | null> {
    try {
      return (await call()).data;
    } catch (err) {
      const code = plaidErrorCode(err);
      if (!code || reconnectNeeded(code)) throw err;
      if (code === 'PRODUCT_NOT_READY') return null; // on its way, not missing
      console.warn(`${label} unavailable: ${describePlaidError(err)}`);
      notices.push(label);
      return null;
    }
  }

  const { data: base } = await plaid.accountsGet({ access_token });
  let accounts = base.accounts;
  if (live) {
    const current = await optional('live balance', () => plaid.accountsBalanceGet({ access_token, options }));
    accounts = current?.accounts ?? accounts;
  }
  accounts = accounts.filter((a) => (!onlyPlaidId || a.account_id === onlyPlaidId) && !known.revoked_account_ids.includes(a.account_id));

  // Calling an endpoint can add (and bill) its product, so only use linked ones.
  const products = new Set<string>([...(base.item.products ?? []), ...base.item.billed_products]);
  const has = (types: string[]) => accounts.some((a) => types.includes(a.type));

  const liabilities = products.has('liabilities') && has(['credit', 'loan'])
    ? await optional('loan and card details', () => plaid.liabilitiesGet({ access_token, options })) : null;
  const investments = products.has('investments') && has(['investment', 'brokerage'])
    ? await optional('holdings', () => plaid.investmentsHoldingsGet({ access_token, options })) : null;

  const windows: Window[] = [];
  /** Plaid's data reached this day before anything below was read. */
  let through: string | null = null;
  let loading = false;
  let streams: ReturnType<typeof mapStream>[] | null = null;
  if (products.has('transactions') && has(TRANSACTION_TYPES)) {
    if (live) {
      // Asks the bank for new transactions; they arrive by webhook moments later.
      await optional('live transactions', () => plaid.transactionsRefresh({ access_token }));
    }
    const updated = (await plaid.itemGet({ access_token })).data.status?.transactions?.last_successful_update;
    through = updated ? isoDay(new Date(updated)) : null;

    // Accounts usually share one range; a newly added one needs a longer one.
    const today = utcToday();
    const byStart = new Map<string, string[]>();
    for (const a of accounts.filter((a) => TRANSACTION_TYPES.includes(a.type))) {
      const account = known.accounts.get(a.account_id);
      const key = `${windowStart(today, account)}|${account?.transactions_through ? 'again' : 'first'}`;
      byStart.set(key, [...(byStart.get(key) ?? []), a.account_id]);
    }
    for (const [key, ids] of byStart) {
      const [start, kind] = key.split('|') as [string, string];
      const transactions = await fetchTransactions(plaid, access_token, ids, start, today);
      const complete = transactions !== null && (kind === 'again' || known.history_checks_left === 0
        || transactions.some((t) => t.date < addDays(today, -PARTIAL_DAYS)));
      if (!complete) loading = true;
      if (transactions) windows.push({ start, end: today, ids, transactions, complete });
    }
    // Recurring streams need the initial history to be in place.
    if (windows.length) {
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
    windows,
    through,
    loading,
    streams,
    notices,
  };
}

/** Every transaction in the range, or null while Plaid has none ready. */
async function fetchTransactions(
  plaid: Plaid, access_token: string, account_ids: string[], start_date: string, end_date: string,
): Promise<Transaction[] | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const found = new Map<string, Transaction>();
    let total: number | undefined;
    for (let offset = 0; ;) {
      let page;
      try {
        page = (await plaid.transactionsGet({ access_token, start_date, end_date, options: { account_ids, count: 500, offset } })).data;
      } catch (err) {
        if (plaidErrorCode(err) === 'PRODUCT_NOT_READY') return null;
        throw err;
      }
      // Pages are cut from a live list, so one arriving or leaving shifts the rest:
      // some would be missed, and storing the range would then delete them.
      if (total !== undefined && page.total_transactions !== total) break;
      total = page.total_transactions;
      offset += page.transactions.length;
      for (const t of page.transactions) found.set(t.transaction_id, t);
      if (found.size !== offset) break;
      if (offset >= total) return [...found.values()];
      if (page.transactions.length === 0) break;
    }
  }
  throw new Error('transactions kept changing while they were read');
}

const json = JSON.stringify;

/** `whole`: the fetch covered every account of the connection. */
async function store(c: pg.PoolClient, userId: string, connectionId: string, data: Fetched, whole: boolean): Promise<void> {
  const connection = await release(c, connectionId);
  // Removed, or permission withdrawn, while the bank was answering: keep nothing.
  if (!connection || connection.status === 'revoked') return;
  const accounts = data.accounts.filter((a) => !connection.revoked_account_ids.includes(a.plaid_account_id));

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
    [userId, connectionId, json(accounts)],
  );
  // Accounts the user stopped sharing, or that were closed, leave the overview.
  // Should one come back, its transactions start over: days were missed.
  await c.query(
    `UPDATE accounts SET closed = (plaid_account_id <> ALL ($2)),
            transactions_from = CASE WHEN plaid_account_id = ANY ($2) THEN transactions_from END,
            transactions_through = CASE WHEN plaid_account_id = ANY ($2) THEN transactions_through END
      WHERE connection_id = $1`,
    [connectionId, data.allPlaidIds],
  );
  const touched = accounts.map((a) => a.plaid_account_id);
  await c.query(
    `INSERT INTO balance_snapshots (account_id, user_id, day, current_cents)
     SELECT id, user_id, (now() AT TIME ZONE 'UTC')::date, current_cents
       FROM accounts WHERE plaid_account_id = ANY ($1) AND current_cents IS NOT NULL
     ON CONFLICT (account_id, day) DO UPDATE SET current_cents = EXCLUDED.current_cents`,
    [touched],
  );

  for (const window of data.windows) {
    await storeWindow(c, userId, window);
    if (window.complete) {
      await c.query(
        'UPDATE accounts SET transactions_through = GREATEST(transactions_through, $2::date) WHERE plaid_account_id = ANY ($1)',
        [window.ids, data.through],
      );
    }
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

  // While Plaid is still collecting the history of a new link or account, look
  // again a few times; its webhook usually gets there first and ends the wait.
  await c.query(
    `UPDATE connections SET status = CASE WHEN status = 'pending_disconnect' THEN status ELSE 'ok' END,
            error_code = NULL, products = $2, notices = $3,
            refreshed_at = CASE WHEN $4 THEN now() ELSE refreshed_at END,
            fetch_at = CASE WHEN $4 AND $5 AND history_checks_left > 0
                            THEN LEAST(fetch_at, now() + make_interval(mins => ($6::int[])[history_checks_left])) ELSE fetch_at END,
            history_checks_left = CASE WHEN NOT $4 THEN history_checks_left
                                       WHEN $5 THEN GREATEST(history_checks_left - 1, 0) ELSE 0 END
      WHERE id = $1`,
    [connectionId, data.products, data.notices, whole, data.loading, HISTORY_WAITS],
  );
}

/**
 * Makes the stored days of these accounts equal to what was fetched. Days outside
 * the range and other accounts are left alone.
 */
async function storeWindow(c: pg.PoolClient, userId: string, w: Window): Promise<void> {
  await c.query(
    `DELETE FROM transactions t USING accounts a
      WHERE a.id = t.account_id AND a.plaid_account_id = ANY ($1) AND t.date BETWEEN $2 AND $3
        AND t.plaid_transaction_id <> ALL ($4)`,
    [w.ids, w.start, w.end, w.transactions.map((t) => t.transaction_id)],
  );
  // A conflict is a transaction whose date moved into the range, or one that stayed.
  await c.query(
    `INSERT INTO transactions (user_id, account_id, plaid_transaction_id, amount_cents, currency, date, name,
                               merchant_name, category, category_detail, pending)
     SELECT $1, a.id, r.id, r.amount_cents, r.currency, r.date, r.name, r.merchant_name, r.category,
            r.category_detail, r.pending
       FROM jsonb_to_recordset($2::jsonb) AS r(id text, account text, amount_cents bigint, currency text,
            date date, name text, merchant_name text, category text, category_detail text, pending boolean)
       JOIN accounts a ON a.plaid_account_id = r.account
     ON CONFLICT (plaid_transaction_id) DO UPDATE SET
            account_id = EXCLUDED.account_id, amount_cents = EXCLUDED.amount_cents, currency = EXCLUDED.currency,
            date = EXCLUDED.date, name = EXCLUDED.name, merchant_name = EXCLUDED.merchant_name,
            category = EXCLUDED.category, category_detail = EXCLUDED.category_detail, pending = EXCLUDED.pending`,
    [userId, json(w.transactions.map((t) => ({
      id: t.transaction_id, account: t.account_id, amount_cents: toCents(t.amount),
      currency: t.iso_currency_code ?? 'USD', date: t.date, name: t.name, merchant_name: t.merchant_name ?? null,
      category: t.personal_finance_category?.primary ?? null,
      category_detail: t.personal_finance_category?.detailed ?? null, pending: t.pending,
    })))],
  );
  if (w.complete) {
    await c.query(
      'UPDATE accounts SET transactions_from = LEAST(transactions_from, $2::date) WHERE plaid_account_id = ANY ($1)',
      [w.ids, w.start],
    );
  }
}
