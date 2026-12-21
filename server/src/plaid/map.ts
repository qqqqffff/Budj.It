import type { AccountBase, APR, Holding, LiabilitiesObject, Security, TransactionStream } from 'plaid/legacy';

export type Category = 'checking' | 'savings' | 'brokerage' | 'installment' | 'credit' | 'other';

export const toCents = (amount: number): number => Math.round(amount * 100);
const centsOrNull = (amount: number | null | undefined) => (amount == null ? null : toCents(amount));

const SAVINGS = new Set(['savings', 'money market', 'cd', 'hsa']);
const REVOLVING_LOANS = new Set(['line of credit', 'home equity', 'commercial line of credit', 'overdraft']);

export function categorize(type: string, subtype: string | null): Category {
  switch (type) {
    case 'depository':
      return SAVINGS.has(subtype ?? '') ? 'savings' : 'checking';
    case 'credit':
      return 'credit';
    case 'loan':
      return REVOLVING_LOANS.has(subtype ?? '') ? 'credit' : 'installment';
    case 'investment':
    case 'brokerage':
      return 'brokerage';
    default:
      return 'other';
  }
}

export function mapAccount(a: AccountBase) {
  return {
    plaid_account_id: a.account_id,
    name: a.name,
    official_name: a.official_name,
    mask: a.mask,
    type: a.type as string,
    subtype: a.subtype as string | null,
    category: categorize(a.type, a.subtype),
    current_cents: centsOrNull(a.balances.current),
    available_cents: centsOrNull(a.balances.available),
    limit_cents: centsOrNull(a.balances.limit),
    currency: a.balances.iso_currency_code ?? 'USD',
  };
}
export type MappedAccount = ReturnType<typeof mapAccount>;

export interface MappedApr {
  type: string;
  rate: number;
  balance_cents: number | null;
  interest_cents: number | null;
}

export interface MappedLiability {
  plaid_account_id: string;
  kind: 'credit' | 'line_of_credit' | 'student' | 'mortgage' | 'loan';
  interest_rate: number | null;
  interest_rate_type: string | null;
  next_payment_due_date: string | null;
  next_payment_cents: number | null;
  last_payment_cents: number | null;
  last_payment_date: string | null;
  last_statement_cents: number | null;
  last_statement_date: string | null;
  outstanding_interest_cents: number | null;
  ytd_interest_cents: number | null;
  ytd_principal_cents: number | null;
  origination_cents: number | null;
  origination_date: string | null;
  payoff_date: string | null;
  past_due_cents: number | null;
  is_overdue: boolean;
  status_text: string | null;
  plan_text: string | null;
  aprs: MappedApr[];
}

const EMPTY = {
  interest_rate: null, interest_rate_type: null, next_payment_due_date: null, next_payment_cents: null,
  last_payment_cents: null, last_payment_date: null, last_statement_cents: null, last_statement_date: null,
  outstanding_interest_cents: null, ytd_interest_cents: null, ytd_principal_cents: null,
  origination_cents: null, origination_date: null, payoff_date: null, past_due_cents: null,
  is_overdue: false, status_text: null, plan_text: null, aprs: [],
} satisfies Omit<MappedLiability, 'plaid_account_id' | 'kind'>;

const mapAprs = (aprs: APR[] | null | undefined): MappedApr[] =>
  (aprs ?? []).map((a) => ({
    type: a.apr_type,
    rate: a.apr_percentage,
    balance_cents: centsOrNull(a.balance_subject_to_apr),
    interest_cents: centsOrNull(a.interest_charge_amount),
  }));

/** The rate actually being paid: balance-weighted where known, else the purchase APR. */
export function effectiveApr(aprs: MappedApr[]): number | null {
  const weighted = aprs.filter((a) => (a.balance_cents ?? 0) > 0);
  const total = weighted.reduce((sum, a) => sum + a.balance_cents!, 0);
  if (total > 0) return weighted.reduce((sum, a) => sum + a.rate * a.balance_cents!, 0) / total;
  return (aprs.find((a) => a.type === 'purchase_apr') ?? aprs[0])?.rate ?? null;
}

const overdue = (pastDue: number | null | undefined) => (pastDue ?? 0) > 0;

/** Flattens Plaid's five liability shapes into one. */
export function mapLiabilities(l: LiabilitiesObject): MappedLiability[] {
  const out: MappedLiability[] = [];
  for (const c of l.credit ?? []) {
    if (!c.account_id) continue;
    const aprs = mapAprs(c.aprs);
    out.push({
      ...EMPTY, plaid_account_id: c.account_id, kind: 'credit', aprs, interest_rate: effectiveApr(aprs),
      next_payment_due_date: c.next_payment_due_date, next_payment_cents: centsOrNull(c.minimum_payment_amount),
      last_payment_cents: centsOrNull(c.last_payment_amount), last_payment_date: c.last_payment_date,
      last_statement_cents: centsOrNull(c.last_statement_balance), last_statement_date: c.last_statement_issue_date,
      is_overdue: c.is_overdue ?? false,
    });
  }
  for (const s of l.student ?? []) {
    if (!s.account_id) continue;
    out.push({
      ...EMPTY, plaid_account_id: s.account_id, kind: 'student',
      interest_rate: s.interest_rate_percentage,
      next_payment_due_date: s.next_payment_due_date, next_payment_cents: centsOrNull(s.minimum_payment_amount),
      last_payment_cents: centsOrNull(s.last_payment_amount), last_payment_date: s.last_payment_date,
      last_statement_cents: centsOrNull(s.last_statement_balance), last_statement_date: s.last_statement_issue_date,
      outstanding_interest_cents: centsOrNull(s.outstanding_interest_amount),
      ytd_interest_cents: centsOrNull(s.ytd_interest_paid), ytd_principal_cents: centsOrNull(s.ytd_principal_paid),
      origination_cents: centsOrNull(s.origination_principal_amount), origination_date: s.origination_date,
      payoff_date: s.expected_payoff_date, is_overdue: s.is_overdue ?? false,
      status_text: s.loan_status?.type ?? null,
      plan_text: s.repayment_plan?.description ?? s.repayment_plan?.type ?? null,
    });
  }
  for (const m of l.mortgage ?? []) {
    out.push({
      ...EMPTY, plaid_account_id: m.account_id, kind: 'mortgage',
      interest_rate: m.interest_rate?.percentage ?? null, interest_rate_type: m.interest_rate?.type ?? null,
      next_payment_due_date: m.next_payment_due_date, next_payment_cents: centsOrNull(m.next_monthly_payment),
      last_payment_cents: centsOrNull(m.last_payment_amount), last_payment_date: m.last_payment_date,
      ytd_interest_cents: centsOrNull(m.ytd_interest_paid), ytd_principal_cents: centsOrNull(m.ytd_principal_paid),
      origination_cents: centsOrNull(m.origination_principal_amount), origination_date: m.origination_date,
      payoff_date: m.maturity_date, past_due_cents: centsOrNull(m.past_due_amount),
      is_overdue: overdue(m.past_due_amount), plan_text: m.loan_term ?? m.loan_type_description,
    });
  }
  for (const n of l.loan ?? []) {
    out.push({
      ...EMPTY, plaid_account_id: n.account_id, kind: 'loan',
      interest_rate: n.interest_rate?.percentage ?? null, interest_rate_type: n.interest_rate?.type ?? null,
      next_payment_due_date: n.next_payment_due_date, next_payment_cents: centsOrNull(n.next_payment_amount),
      last_payment_cents: centsOrNull(n.last_payment_amount), last_payment_date: n.last_payment_date,
      ytd_interest_cents: centsOrNull(n.ytd_interest_paid),
      origination_cents: centsOrNull(n.origination_principal_amount), origination_date: n.origination_date,
      payoff_date: n.maturity_date,
      plan_text: n.loan_term_months ? `${n.loan_term_months} months` : null,
    });
  }
  for (const c of l.line_of_credit ?? []) {
    const aprs = mapAprs(c.aprs);
    out.push({
      ...EMPTY, plaid_account_id: c.account_id, kind: 'line_of_credit', aprs,
      interest_rate: c.interest_rate?.percentage ?? effectiveApr(aprs), interest_rate_type: c.interest_rate?.type ?? null,
      next_payment_due_date: c.next_payment_due_date,
      next_payment_cents: centsOrNull(c.minimum_payment_amount ?? c.next_payment_amount),
      last_payment_cents: centsOrNull(c.last_payment_amount), last_payment_date: c.last_payment_date,
      last_statement_cents: centsOrNull(c.last_statement_balance), last_statement_date: c.last_statement_issue_date,
      past_due_cents: centsOrNull(c.past_due_amount), is_overdue: overdue(c.past_due_amount),
    });
  }
  return out;
}

/** Plaid may list one security in several lots; one row per account and security. */
export function mapHoldings(holdings: Holding[], securities: Security[]) {
  const byId = new Map(securities.map((s) => [s.security_id, s]));
  const rows = new Map<string, {
    plaid_account_id: string; security_id: string; name: string; ticker: string | null; type: string | null;
    quantity: number; price: number | null; value_cents: number; cost_basis_cents: number | null;
  }>();
  for (const h of holdings) {
    const key = `${h.account_id}|${h.security_id}`;
    const security = byId.get(h.security_id);
    const cost = centsOrNull(h.cost_basis);
    const row = rows.get(key);
    if (row) {
      row.quantity += h.quantity ?? 0;
      row.value_cents += toCents(h.institution_value ?? 0);
      row.cost_basis_cents = row.cost_basis_cents == null || cost == null ? null : row.cost_basis_cents + cost;
    } else {
      rows.set(key, {
        plaid_account_id: h.account_id, security_id: h.security_id,
        name: security?.name ?? security?.ticker_symbol ?? 'Unnamed holding',
        ticker: security?.ticker_symbol ?? null, type: security?.type ?? null,
        quantity: h.quantity ?? 0, price: h.institution_price ?? null,
        value_cents: toCents(h.institution_value ?? 0), cost_basis_cents: cost,
      });
    }
  }
  return [...rows.values()];
}

export function mapStream(s: TransactionStream, direction: 'in' | 'out') {
  return {
    plaid_account_id: s.account_id,
    stream_id: s.stream_id,
    direction,
    name: s.merchant_name || s.description,
    category: s.personal_finance_category?.primary ?? null,
    category_detail: s.personal_finance_category?.detailed ?? null,
    frequency: s.frequency as string,
    // Inflows are negative in Plaid's convention; direction already says so.
    last_cents: Math.abs(toCents(s.last_amount.amount ?? 0)),
    average_cents: Math.abs(toCents(s.average_amount.amount ?? 0)),
    last_date: s.last_date,
    predicted_next_date: s.predicted_next_date ?? null,
    transaction_ids: s.transaction_ids,
  };
}
