export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter: number | null) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method: init.method ?? 'GET',
      headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, 'Budj.It could not be reached. Check your connection and try again.', null);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // A proxy error page; the status says enough.
  }
  if (!res.ok) {
    const message = data?.error ? data.error[0].toUpperCase() + data.error.slice(1) + '.' : `Something went wrong (${res.status}).`;
    const retry = Number(res.headers.get('retry-after'));
    throw new ApiError(res.status, message.replace(/\.\.$/, '.'), retry > 0 ? retry : null);
  }
  return data as T;
}

/** The viewer's calendar day, so "due today" means today where they are. */
export function localDay(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export type CategoryKey = 'checking' | 'savings' | 'brokerage' | 'installment' | 'credit' | 'other';
export type ConnectionStatus = 'ok' | 'login_required' | 'pending_disconnect' | 'error';

export interface Account {
  id: string;
  connection_id: string;
  name: string;
  official_name: string | null;
  mask: string | null;
  type: string;
  subtype: string | null;
  category: CategoryKey;
  current_cents: number | null;
  available_cents: number | null;
  limit_cents: number | null;
  currency: string;
  refreshed_at: string | null;
  institution: string;
  connection_status: ConnectionStatus;
}

export interface UpcomingItem {
  date: string;
  kind: 'income' | 'bill' | 'card_payment' | 'loan_payment';
  name: string;
  amount_cents: number | null;
  estimated: boolean;
  account_id: string | null;
  owed_account_id: string | null;
  statement_cents: number | null;
  overdue: boolean;
  paid: boolean;
}

export interface Overview {
  net_worth_cents: number;
  assets_cents: number;
  debts_cents: number;
  categories: { key: CategoryKey; label: string; owed: boolean; total_cents: number; accounts: Account[] }[];
  upcoming: { from: string; to: string; items: UpcomingItem[] };
  connections: { id: string; institution_name: string; status: ConnectionStatus; refreshed_at: string | null }[];
}

export interface Transaction {
  id: string;
  date: string;
  name: string;
  merchant_name: string | null;
  /** Positive leaves the account, negative arrives. */
  amount_cents: number;
  category: string | null;
  pending: boolean;
  currency: string;
}

export interface Liability {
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
  aprs: { type: string; rate: number; balance_cents: number | null; interest_cents: number | null }[];
  next_payment_split: { payment_cents: number; interest_cents: number; principal_cents: number } | null;
  monthly_interest_cents: number | null;
}

export interface Delta {
  change_cents: number;
  estimated: boolean;
}

export interface AccountDetail {
  account: Account;
  refresh: { cooldown_seconds: number; next_scheduled_at: string; notices: string[] };
  deltas: { day: Delta | null; week: Delta | null; month: Delta | null };
  month: { money_out_cents: number; money_in_cents: number; transactions: Transaction[] };
  history: { day: string; current_cents: number }[];
  liability: Liability | null;
  holdings: {
    security_id: string; name: string; ticker: string | null; type: string | null;
    quantity: number; price: number | null; value_cents: number; cost_basis_cents: number | null;
  }[];
  upcoming: UpcomingItem[];
}

export interface PayoffPlan {
  payment_cents: number;
  months: number | null;
  total_interest_cents: number | null;
  interest_cents: number;
  principal_cents: number;
  balances: number[];
}
export interface PayoffComparison {
  balance_cents: number;
  interest_rate: number;
  current: PayoffPlan | null;
  proposed: PayoffPlan;
}

export interface Connection {
  id: string;
  institution_name: string;
  status: ConnectionStatus;
  notices: string[];
  refreshed_at: string | null;
  next_refresh_at: string;
  accounts: { id: string; name: string; mask: string | null; category: CategoryKey }[];
}

export interface Institution {
  id: string;
  name: string;
  transactions: boolean;
  liabilities: boolean;
  investments: boolean;
}
