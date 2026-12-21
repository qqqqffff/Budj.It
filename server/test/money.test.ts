import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monthlyInterest, payoff } from '../src/money/payoff.js';
import { buildUpcoming, occurrences, type UpcomingLiability, type UpcomingStream } from '../src/money/upcoming.js';
import { categorize, effectiveApr, mapHoldings } from '../src/plaid/map.js';

const account = (id: string, category: string, connection_id = 'bank') =>
  ({ id, connection_id, name: id, mask: '0000', institution: 'Bank', category });
const loan = (account_id: string, over: Partial<UpcomingLiability> = {}): UpcomingLiability => ({
  account_id, kind: 'student', next_payment_due_date: '2026-12-28', next_payment_cents: 10_000,
  last_payment_cents: 10_000, last_payment_date: '2026-11-28', last_statement_cents: null,
  last_statement_date: null, is_overdue: false, ...over,
});
const stream = (over: Partial<UpcomingStream> = {}): UpcomingStream => ({
  account_id: 'chk', direction: 'out', name: 'Power Co', category: 'RENT_AND_UTILITIES', frequency: 'MONTHLY',
  last_cents: 8_000, predicted_next_date: '2026-12-27', transaction_ids: ['t1'], ...over,
});
const today = '2026-12-21';

test('occurrences covers every date in the window', () => {
  assert.deepEqual(occurrences('2026-12-24', 'WEEKLY', today, '2027-01-04'), ['2026-12-24', '2026-12-31']);
  assert.deepEqual(occurrences('2026-12-15', 'BIWEEKLY', today, '2027-01-04'), ['2026-12-29']);
  assert.deepEqual(occurrences('2026-12-15', 'SEMI_MONTHLY', today, '2027-01-20'), ['2026-12-30', '2027-01-15']);
  assert.deepEqual(occurrences('2026-12-31', 'MONTHLY', '2027-02-01', '2027-02-28'), ['2027-02-28']);
  assert.deepEqual(occurrences('2026-12-01', 'UNKNOWN', today, '2027-01-04'), []);
});

test('income and bills carry the account they hit', () => {
  const items = buildUpcoming({
    today, accounts: [account('chk', 'checking'), account('card', 'credit')], liabilities: [], payments: [],
    streams: [
      stream({ direction: 'in', name: 'Payroll', category: 'INCOME', frequency: 'WEEKLY', predicted_next_date: '2026-12-24' }),
      stream({ account_id: 'card', name: 'Music', predicted_next_date: '2027-01-02' }),
      stream({ name: 'To savings', category: 'TRANSFER_OUT' }),
      stream({ account_id: 'card', direction: 'in', name: 'Card payment', category: 'LOAN_PAYMENTS' }),
      stream({ name: 'Too far out', predicted_next_date: '2027-01-05' }),
    ],
  });
  assert.deepEqual(items.map((i) => [i.date, i.kind, i.name, i.account_id]), [
    ['2026-12-24', 'income', 'Payroll', 'chk'],
    ['2026-12-31', 'income', 'Payroll', 'chk'],
    ['2027-01-02', 'bill', 'Music', 'card'],
  ]);
});

test('one servicer payment covering several loans is listed once per loan, not again as a bill', () => {
  const items = buildUpcoming({
    today,
    accounts: [account('chk', 'checking'), account('loanA', 'installment', 'mohela'), account('loanB', 'installment', 'mohela')],
    liabilities: [loan('loanA'), loan('loanB', { last_payment_cents: 15_000, next_payment_cents: 15_000 })],
    payments: [{ plaid_transaction_id: 'pay', account_id: 'chk', amount_cents: 25_000, date: '2026-11-29', category: 'LOAN_PAYMENTS' }],
    streams: [stream({ name: 'MOHELA', category: 'LOAN_PAYMENTS', transaction_ids: ['pay'] })],
  });
  assert.deepEqual(items.map((i) => [i.kind, i.owed_account_id, i.account_id, i.amount_cents]), [
    ['loan_payment', 'loanA', 'chk', 10_000], ['loan_payment', 'loanB', 'chk', 15_000],
  ]);
});

test('due dates: past ones only when overdue, and paid minimums are marked', () => {
  const accounts = [account('a', 'credit'), account('b', 'credit'), account('c', 'credit')];
  const card = (id: string, over: Partial<UpcomingLiability>) => loan(id, { kind: 'credit', last_statement_cents: 50_000, last_statement_date: '2026-12-01', ...over });
  const items = buildUpcoming({
    today, accounts, streams: [], payments: [],
    liabilities: [
      card('a', { next_payment_due_date: '2026-12-10' }),
      card('b', { next_payment_due_date: '2026-12-15', is_overdue: true }),
      card('c', { last_payment_date: '2026-12-10', last_payment_cents: 20_000 }),
    ],
  });
  assert.deepEqual(items.map((i) => [i.owed_account_id, i.overdue, i.paid]), [['b', true, false], ['c', false, true]]);
});

test('payoff splits a payment and shows the effect of paying more', () => {
  assert.equal(monthlyInterest(1_000_000, 24), 20_000);
  const slow = payoff(1_000_000, 24, 25_000);
  assert.equal(slow.interest_cents, 20_000);
  assert.equal(slow.principal_cents, 5_000);
  const fast = payoff(1_000_000, 24, 50_000);
  assert.ok(fast.months! < slow.months! && fast.total_interest_cents! < slow.total_interest_cents!);
  assert.equal(fast.balances.at(-1), 0);
  assert.equal(payoff(1_000_000, 24, 20_000).months, null, 'interest-only never clears');
  assert.deepEqual(payoff(12_000, 0, 1_000).months, 12);
});

test('accounts are sorted into the five categories', () => {
  assert.equal(categorize('depository', 'checking'), 'checking');
  assert.equal(categorize('depository', 'money market'), 'savings');
  assert.equal(categorize('investment', 'roth'), 'brokerage');
  assert.equal(categorize('loan', 'student'), 'installment');
  assert.equal(categorize('loan', 'line of credit'), 'credit');
  assert.equal(categorize('credit', 'credit card'), 'credit');
});

test('card rate is weighted by balance, and holdings are summed per security', () => {
  const apr = (type: string, rate: number, balance_cents: number | null) => ({ type, rate, balance_cents, interest_cents: null });
  assert.equal(effectiveApr([apr('cash_apr', 30, 0), apr('purchase_apr', 20, null)]), 20);
  assert.equal(effectiveApr([apr('purchase_apr', 20, 300), apr('special', 0, 100)]), 15);
  const lot = { account_id: 'a', security_id: 's', quantity: 1, institution_value: 10, institution_price: 10, cost_basis: 5 };
  const rows = mapHoldings([lot, lot] as never, [{ security_id: 's', name: 'Fund' }] as never);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.value_cents, 2000);
});
