import { addDays, addMonths, daysBetween, isoDay, parseDay } from './dates.js';

export interface UpcomingAccount {
  id: string;
  connection_id: string;
  name: string;
  mask: string | null;
  institution: string;
  category: string;
}
export interface UpcomingLiability {
  account_id: string;
  kind: string;
  next_payment_due_date: string | null;
  next_payment_cents: number | null;
  last_payment_cents: number | null;
  last_payment_date: string | null;
  last_statement_cents: number | null;
  last_statement_date: string | null;
  is_overdue: boolean;
}
export interface UpcomingStream {
  account_id: string;
  direction: 'in' | 'out';
  name: string;
  category: string | null;
  frequency: string;
  last_cents: number;
  predicted_next_date: string | null;
  transaction_ids: string[];
}
/** Money that left a bank account recently: used to find which account pays a loan or card. */
export interface UpcomingPayment {
  plaid_transaction_id: string;
  account_id: string;
  amount_cents: number;
  date: string;
  category: string | null;
}

export interface UpcomingItem {
  date: string;
  kind: 'income' | 'bill' | 'card_payment' | 'loan_payment';
  name: string;
  /** Null when the bank gives a due date but no amount. */
  amount_cents: number | null;
  /** True for predictions; false for amounts the lender reported. */
  estimated: boolean;
  /** Income: where it lands. Bills and payments: what is charged, when known. */
  account_id: string | null;
  /** Card and loan payments: the account being paid. */
  owed_account_id: string | null;
  statement_cents: number | null;
  overdue: boolean;
  /** The minimum has already been paid since the last statement. */
  paid: boolean;
}

export const WINDOW_DAYS = 14;
const DEPOSIT = new Set(['checking', 'savings', 'brokerage']);

export function buildUpcoming(input: {
  today: string;
  accounts: UpcomingAccount[];
  liabilities: UpcomingLiability[];
  streams: UpcomingStream[];
  payments: UpcomingPayment[];
}): UpcomingItem[] {
  const { today, liabilities, streams, payments } = input;
  const end = addDays(today, WINDOW_DAYS);
  const accounts = new Map(input.accounts.map((a) => [a.id, a]));
  const paidBy = matchPayments(liabilities, payments, accounts);
  const items: UpcomingItem[] = [];
  /** Transactions of a payment already listed as a loan or card due date. */
  const covered = new Set<string>();

  for (const l of liabilities) {
    const owed = accounts.get(l.account_id);
    const due = l.next_payment_due_date;
    if (!owed || !due || due > end) continue;
    // A date in the past only matters if the lender says it was missed.
    if (due < today && !l.is_overdue) continue;
    const revolving = l.kind === 'credit' || l.kind === 'line_of_credit';
    // No minimum on a card with a zero statement means nothing is due.
    if (revolving && !l.next_payment_cents && !l.last_statement_cents) continue;
    const payment = paidBy.get(l.account_id);
    if (payment) covered.add(payment.plaid_transaction_id);
    items.push({
      date: due,
      kind: revolving ? 'card_payment' : 'loan_payment',
      name: owed.name,
      amount_cents: l.next_payment_cents ?? l.last_statement_cents,
      estimated: false,
      account_id: payment?.account_id ?? null,
      owed_account_id: l.account_id,
      statement_cents: revolving ? l.last_statement_cents : null,
      overdue: due < today,
      paid: revolving && !l.is_overdue && l.last_payment_date !== null && l.last_statement_date !== null &&
        l.last_payment_date > l.last_statement_date && (l.last_payment_cents ?? 0) >= (l.next_payment_cents ?? 0),
    });
  }

  for (const s of streams) {
    const account = accounts.get(s.account_id);
    if (!account || !s.predicted_next_date) continue;
    // Moving money between your own accounts is neither income nor a bill.
    if (s.category === 'TRANSFER_IN' || s.category === 'TRANSFER_OUT') continue;
    if (s.direction === 'in') {
      // On a card or loan, an inflow is a payment or refund.
      if (!DEPOSIT.has(account.category) || s.category === 'LOAN_PAYMENTS' || s.category === 'LOAN_DISBURSEMENTS') continue;
    } else if (s.transaction_ids.some((id) => covered.has(id))) {
      continue;
    }
    for (const date of occurrences(s.predicted_next_date, s.frequency, today, end)) {
      items.push({
        date, kind: s.direction === 'in' ? 'income' : 'bill', name: s.name, amount_cents: s.last_cents,
        estimated: true, account_id: s.account_id, owed_account_id: null, statement_cents: null,
        overdue: false, paid: false,
      });
    }
  }
  return items.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

/** Every expected date in [from, to], stepping forward from the predicted one. */
export function occurrences(first: string, frequency: string, from: string, to: string): string[] {
  const step = (n: number): string | null => {
    switch (frequency) {
      case 'WEEKLY': return addDays(first, 7 * n);
      case 'BIWEEKLY': return addDays(first, 14 * n);
      // Twice a month: the same two days each month, about 15 days apart.
      case 'SEMI_MONTHLY': return n % 2 === 0
        ? isoDay(addMonths(parseDay(first), n / 2)) : addDays(isoDay(addMonths(parseDay(first), (n - 1) / 2)), 15);
      case 'MONTHLY': return isoDay(addMonths(parseDay(first), n));
      case 'ANNUALLY': return isoDay(addMonths(parseDay(first), 12 * n));
      default: return n === 0 ? first : null;
    }
  };
  const dates: string[] = [];
  for (let n = 0; n < 400; n++) {
    const date = step(n);
    if (!date || date > to) break;
    if (date >= from) dates.push(date);
  }
  return dates;
}

/**
 * Links each loan or card to the bank transaction that last paid it: same amount
 * within 5 days. Servicers often take one payment for several loans, so loans at
 * one institution paid on the same day are also matched by their total.
 */
function matchPayments(
  liabilities: UpcomingLiability[], payments: UpcomingPayment[], accounts: Map<string, UpcomingAccount>,
): Map<string, UpcomingPayment> {
  const matched = new Map<string, UpcomingPayment>();
  const find = (amount: number, date: string) =>
    payments
      .filter((p) => p.amount_cents === amount && Math.abs(daysBetween(p.date, date)) <= 5)
      .sort((a, b) =>
        Number(b.category === 'LOAN_PAYMENTS') - Number(a.category === 'LOAN_PAYMENTS') ||
        Math.abs(daysBetween(a.date, date)) - Math.abs(daysBetween(b.date, date)))[0];

  const groups = new Map<string, UpcomingLiability[]>();
  for (const l of liabilities) {
    if (!l.last_payment_cents || !l.last_payment_date) continue;
    const payment = find(l.last_payment_cents, l.last_payment_date);
    if (payment) {
      matched.set(l.account_id, payment);
    } else {
      const key = `${accounts.get(l.account_id)?.connection_id}|${l.last_payment_date}`;
      groups.set(key, [...(groups.get(key) ?? []), l]);
    }
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const payment = find(group.reduce((sum, l) => sum + l.last_payment_cents!, 0), group[0]!.last_payment_date!);
    if (payment) for (const l of group) matched.set(l.account_id, payment);
  }
  return matched;
}
