import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sha256 } from '../src/crypto.js';
import type { Plaid } from '../src/plaid/client.js';
import type { Harness } from './harness.js';

export const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
export const plaidError = (error_code: string) => Object.assign(new Error('Request failed'), { response: { data: { error_code } } });

export interface FakeTransaction {
  transaction_id: string; account_id: string; amount: number; date: string; name: string; merchant_name: string | null;
  pending: boolean; iso_currency_code: string; personal_finance_category: { primary: string; detailed: string };
}
export const txn = (transaction_id: string, amount: number, date: string, over: Partial<FakeTransaction> = {}): FakeTransaction => ({
  transaction_id, account_id: 'chk-1111', amount, date, name: transaction_id, merchant_name: null, pending: false,
  iso_currency_code: 'USD', personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK' }, ...over,
});

const acct = (account_id: string, type: string, subtype: string, current: number, over = {}) => ({
  account_id, name: `${subtype} acct`, official_name: null, mask: account_id.slice(-4), type, subtype,
  balances: { current, available: null, limit: null, iso_currency_code: 'USD', ...over },
});

/** Shared by every fake, because the server remembers the key. */
const signing = await generateKeyPair('ES256');

/**
 * One bank with checking, savings, a card and a student loan, answering as
 * Plaid's documentation describes: /transactions/get filters by date and account,
 * newest first and in pages, and returns 30 days at most until history is ready.
 */
export function fakePlaid() {
  const calls: Record<string, any[]> = {};
  const state = {
    checking: 1000,
    /** Every call but itemRemove fails with this code. */
    fail: undefined as string | undefined,
    /** Calls that fail, by name. */
    failing: {} as Record<string, string | undefined>,
    /** Runs before a call is answered. */
    before: undefined as ((name: string, request: any) => unknown) | undefined,
    item: 0,
    /** Access tokens that Plaid no longer accepts. */
    dead: new Set<string>(),
    issued: 0,
    webhookKey: undefined as any,
    history: 'complete' as 'none' | 'initial' | 'complete',
    /** When Plaid last heard from the bank. */
    updated: new Date().toISOString() as string | null,
    accounts: [
      acct('chk-1111', 'depository', 'checking', 0),
      acct('sav-2222', 'depository', 'savings', 5000),
      acct('crd-3333', 'credit', 'credit card', 400, { limit: 2000 }),
      acct('stu-4444', 'loan', 'student', 12_000),
    ],
    transactions: [
      txn('coffee', 4.5, day(0)),
      txn('loanpay', 150, day(-20), { personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS' } }),
      txn('old', 20, day(-60)),
    ],
  };
  const accounts = () => state.accounts.map((a) =>
    (a.account_id === 'chk-1111' ? { ...a, balances: { ...a.balances, current: state.checking } } : a));
  const owned = (ids: string[]) => {
    if (ids.some((id) => !state.accounts.some((a) => a.account_id === id))) throw plaidError('INVALID_ACCOUNT_ID');
  };
  const on = (name: string, fn: (req: any) => any) => async (req: any) => {
    (calls[name] ??= []).push(req);
    await state.before?.(name, req);
    if (state.dead.has(req.access_token)) throw plaidError('INVALID_ACCESS_TOKEN');
    if (state.failing[name]) throw plaidError(state.failing[name]!);
    if (state.fail && name !== 'itemRemove') throw plaidError(state.fail);
    return { data: await fn(req) };
  };
  const plaid = {
    linkTokenCreate: on('linkTokenCreate', () => ({ link_token: 'link-1' })),
    itemPublicTokenExchange: on('exchange', () => ({ access_token: 'access-secret', item_id: `item-${++state.item}` })),
    itemRemove: on('itemRemove', () => ({})),
    itemAccessTokenInvalidate: on('invalidate', (r) => {
      state.dead.add(r.access_token);
      return { new_access_token: `access-new-${++state.issued}` };
    }),
    itemGet: on('itemGet', () => ({ item: {}, status: { transactions: { last_successful_update: state.updated } } })),
    accountsGet: on('accountsGet', () => ({
      accounts: accounts(),
      item: { institution_id: 'ins_1', institution_name: 'First Bank', products: ['transactions', 'liabilities'], billed_products: [] },
    })),
    accountsBalanceGet: on('balance', (r) => ({ accounts: accounts().filter((a) => !r.options || r.options.account_ids.includes(a.account_id)) })),
    liabilitiesGet: on('liabilities', (r) => {
      const only = (id: string) => !r.options || r.options.account_ids.includes(id);
      return { liabilities: {
        credit: only('crd-3333') ? [{
          account_id: 'crd-3333', is_overdue: false, next_payment_due_date: day(5), minimum_payment_amount: 35,
          last_payment_amount: null, last_payment_date: null, last_statement_balance: 380, last_statement_issue_date: day(-10),
          aprs: [{ apr_type: 'purchase_apr', apr_percentage: 24, balance_subject_to_apr: 380, interest_charge_amount: 7.6 }],
        }] : null,
        student: only('stu-4444') ? [{
          account_id: 'stu-4444', interest_rate_percentage: 6, next_payment_due_date: day(10), minimum_payment_amount: 150,
          last_payment_amount: 150, last_payment_date: day(-21), outstanding_interest_amount: 42.5,
          ytd_interest_paid: 600, ytd_principal_paid: 900, origination_principal_amount: 15_000,
          loan_status: { type: 'repayment' }, repayment_plan: { type: 'standard', description: null },
        }] : null,
        mortgage: null,
      } };
    }),
    transactionsGet: on('transactions', ({ start_date, end_date, options }) => {
      owned(options.account_ids);
      if (options.count > 500) throw plaidError('INVALID_FIELD');
      if (state.history === 'none') throw plaidError('PRODUCT_NOT_READY');
      const from = state.history === 'initial' && start_date < day(-30) ? day(-30) : start_date;
      const all = state.transactions
        .filter((t) => options.account_ids.includes(t.account_id) && t.date >= from && t.date <= end_date)
        .sort((a, b) => b.date.localeCompare(a.date));
      const offset = options.offset ?? 0;
      return { transactions: all.slice(offset, offset + (options.count ?? 100)), total_transactions: all.length };
    }),
    transactionsRefresh: on('txnRefresh', () => ({})),
    transactionsRecurringGet: on('recurring', () => {
      if (state.history !== 'complete') throw plaidError('PRODUCT_NOT_READY');
      const s = (stream_id: string, amount: number, category: string, date: string, ids: string[]) => ({
        stream_id, account_id: 'chk-1111', description: stream_id, merchant_name: null, is_active: true, frequency: 'MONTHLY',
        last_amount: { amount }, average_amount: { amount }, last_date: day(-20), predicted_next_date: date,
        transaction_ids: ids, personal_finance_category: { primary: category, detailed: category },
      });
      return { inflow_streams: [s('payroll', -2000, 'INCOME', day(3), [])], outflow_streams: [s('servicer', 150, 'LOAN_PAYMENTS', day(10), ['loanpay'])] };
    }),
    institutionsSearch: on('institutions', () => ({ institutions: [] })),
    webhookVerificationKeyGet: on('webhookKey', () => ({ key: state.webhookKey })),
  };

  /** Sends a webhook signed as Plaid does, and returns the status. */
  async function webhook(h: Harness, body: object, how: { iat?: number; signed?: string; jwt?: string; environment?: string } = {}): Promise<number> {
    state.webhookKey ??= { ...(await exportJWK(signing.publicKey)), alg: 'ES256', kid: 'k1', expired_at: null };
    const text = JSON.stringify(body);
    const jwt = how.jwt ?? await new SignJWT({ request_body_sha256: sha256(how.signed ?? text).toString('hex') })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuedAt(how.iat).sign(signing.privateKey);
    const res = await fetch(`${h.url}/webhooks/plaid${how.environment ? `?environment=${how.environment}` : ''}`, {
      method: 'POST', body: text, headers: { 'plaid-verification': jwt, 'content-type': 'application/json' },
    });
    return res.status;
  }

  /** The transaction requests made since the last look: first day, last day, accounts. */
  let seen = 0;
  const ranges = () => {
    const made = (calls.transactions ?? []).slice(seen);
    seen = calls.transactions?.length ?? 0;
    return made.map((r) => [r.start_date, r.end_date, r.options.account_ids]);
  };
  return { plaid: plaid as unknown as Plaid, calls, state, webhook, ranges };
}
