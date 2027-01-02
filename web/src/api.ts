export class ApiError extends Error {
  constructor(
    readonly status: number, message: string, readonly retryAfter: number | null,
    /** `signed_out`, or a refusal the server names, e.g. `terms_required`. */
    readonly code?: string,
    /** The page asked by itself; see inBackground. */
    readonly background = false,
  ) {
    super(message);
  }
}

let automatic = false;

/**
 * Marks every request that `start` sends right away as the page's own doing.
 * The server answers those without counting them as activity, so a page nobody
 * is using still signs out after 15 minutes.
 */
export function inBackground<T>(start: () => T): T {
  automatic = true;
  try {
    return start();
  } finally {
    automatic = false;
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const background = automatic;
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(background ? { 'x-background': '1' } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, 'Budj.It could not be reached. Check your connection and try again.', null, undefined, background);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // A proxy error page; the status says enough.
  }
  if (!res.ok) {
    // On the development sign-in form, 401 means a wrong password.
    if (res.status === 401 && path !== '/auth/login') {
      throw new ApiError(401, 'Your session has ended. Taking you to sign-in…', null, 'signed_out', background);
    }
    const message = data?.error ? data.error[0].toUpperCase() + data.error.slice(1) + '.'
      : res.status === 429 ? 'Too many requests.' : `Something went wrong (${res.status}).`;
    const retry = Number(res.headers.get('retry-after'));
    throw new ApiError(res.status, message.replace(/\.\.$/, '.'), retry > 0 ? retry : null, data?.code, background);
  }
  return data as T;
}

/** The viewer's calendar day, so "due today" means today where they are. */
export function localDay(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Each has its own banks, budgets and goals. */
export type Environment = 'sandbox' | 'production';

/** The signed-in user. */
export interface Me {
  username: string;
  is_admin: boolean;
  is_premium: boolean;
  /** Whether the server can link banks at all. */
  bank_linking: boolean;
  /** The Plaid environment of this session; null when bank linking is off. */
  plaid_env: Environment | null;
  /** What an admin can switch this session to. Empty when there is no choice. */
  environments: Environment[];
  /** Made while Budj.It was being tested, and without premium. `until` is when access ends, once that is known. */
  testing: { until: string | null } | null;
  mfa: {
    /** Anything but `off` and `ok` means the server refuses every other request. */
    state: 'off' | 'setup_required' | 'sign_in_required' | 'ok';
    setup_url: string | null;
  };
}

export type CategoryKey = 'checking' | 'savings' | 'brokerage' | 'installment' | 'credit' | 'other';
export type ConnectionStatus = 'ok' | 'login_required' | 'pending_disconnect' | 'error' | 'revoked';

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
  connections: { id: string; institution_name: string; status: ConnectionStatus; refreshed_at: string | null; refreshing: boolean }[];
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

/** What is stored for an account, newest first. */
export interface StoredTransactions {
  transactions: Transaction[];
  /** The day the list reaches back to; null while the bank is still preparing it. */
  stored_from: string | null;
  older_available: boolean;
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
  refresh: { cooldown_seconds: number; refreshing: boolean; notices: string[] };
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
  /** A fetch is running or about to. */
  refreshing: boolean;
  /** Seconds until someone may ask for a refresh again. */
  cooldown_seconds: number;
  /** When a `revoked` connection's data is erased. */
  erase_after: string | null;
  accounts: { id: string; name: string; mask: string | null; category: CategoryKey }[];
}

export interface TermsSection {
  title: string;
  paragraphs?: string[];
  bullets?: string[];
}

export interface TermsDocument {
  /** Also the effective date, YYYY-MM-DD. */
  version: string;
  title: string;
  operator: string;
  intro: string;
  sections: TermsSection[];
  /** Accepted together with the terms. */
  documents: { title: string; intro: string; sections: TermsSection[] }[];
  links: { label: string; url: string }[];
  consent: string;
}

/** Whether the viewer has accepted the current terms. */
export interface TermsAcceptance {
  version: string;
  accepted_at: string | null;
}

export interface Institution {
  id: string;
  name: string;
  transactions: boolean;
  liabilities: boolean;
  investments: boolean;
}
