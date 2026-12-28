import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { api, localDay, type AccountDetail as Detail, type Delta, type Liability, type PayoffComparison, type StoredTransactions, type Transaction } from '../api';
import { LineChart } from '../components/LineChart';
import { MdWarningAmber } from 'react-icons/md';
import { RefreshButton } from '../components/RefreshButton';
import { Badge, ErrorNote, Fact, Notice, PageSkeleton, Section, Skeleton, Updated, usePageTitle } from '../components/ui';
import { UpcomingList } from '../components/Upcoming';
import { accountLabel, dateOf, day, fullDay, money, months, percent, signed, words } from '../format';
import { expectMore, useConnections } from '../updates';
import { useAccounts } from './Accounts';

const axis = (cents: number, compact: boolean) => compact
  ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 }).format(cents / 100)
  : money(cents);

export function AccountDetail() {
  // No account name in the tab: titles stay free of financial details (§1).
  usePageTitle('Account');
  const { accountId } = useParams({ from: '/app/accounts/$accountId' });
  const accounts = useAccounts();
  const connections = useConnections();
  const queries = useQueryClient();
  const { data, error, refetch, dataUpdatedAt } = useQuery({
    queryKey: ['account', accountId, localDay()],
    queryFn: () => api<Detail>(`/accounts/${accountId}?today=${localDay()}`),
  });
  if (error && !data) return <ErrorNote error={error} retry={() => void refetch()} />;
  if (!data) return <PageSkeleton layout="detail" />;

  const { account, deltas, month, history, liability, holdings, upcoming, refresh } = data;
  const owed = account.category === 'installment' || account.category === 'credit';
  const connection = connections.data?.find((c) => c.id === account.connection_id);
  const updating = connection?.refreshing ?? refresh.refreshing;
  const canRefresh = account.connection_status !== 'login_required' && account.connection_status !== 'revoked';
  const refreshNow = async () => {
    try {
      queries.setQueryData(['account', accountId, localDay()], await api<Detail>(`/accounts/${accountId}/refresh?today=${localDay()}`, { method: 'POST' }));
      void queries.invalidateQueries({ predicate: (q) => ['overview', 'accounts', 'connections', 'transactions'].includes(String(q.queryKey[0])) });
      expectMore(queries);
    } catch (err) {
      // The connection may need a new sign-in now.
      void queries.invalidateQueries({ predicate: (q) => ['account', 'connections'].includes(String(q.queryKey[0])) });
      throw err;
    }
  };
  const names = new Map((accounts.data ?? [account]).map((a) => [a.id, a]));

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm text-gray-500">{account.institution} · {words(account.subtype ?? account.type)}</p>
          <h1 className="page-title">{accountLabel(account)}</h1>
          <p className="mt-3 text-2xl leading-none font-bold text-gray-900 tabular-nums">{money(account.current_cents, account.currency)}{owed && <span className="ml-2 text-sm font-normal text-gray-500">owed</span>}</p>
          <p className="mt-2 text-sm text-gray-500">
            {account.available_cents !== null && `${money(account.available_cents, account.currency)} available`}
            {account.available_cents !== null && account.limit_cents !== null && ' · '}
            {account.limit_cents !== null && `${money(account.limit_cents, account.currency)} limit`}
          </p>
        </div>
        <div className="text-right">
          {canRefresh && <RefreshButton key={accountId} refresh={refreshNow} of={accountLabel(account)} cooldown={refresh.cooldown_seconds} since={dataUpdatedAt} updating={updating} />}
          <p className="mt-1 text-xs text-gray-500"><Updated at={account.refreshed_at} updating={updating} /></p>
        </div>
      </header>

      {refresh.notices.length > 0 && <Notice>{account.institution} didn’t provide: {refresh.notices.join(', ')}.</Notice>}
      {account.connection_status === 'login_required' && <Notice>This is the last saved data. Sign in to {account.institution} again from <BanksLink /> to update it.</Notice>}
      {account.connection_status === 'revoked' && (
        <Notice>
          Budj.It’s access to {account.institution} was withdrawn. This is the last saved data, and it will be erased{connection?.erase_after ? ` on ${dateOf(connection.erase_after)}` : ''} unless you reconnect in <BanksLink />.
        </Notice>
      )}

      <dl className="card grid grid-cols-3 divide-x divide-gray-100">
        {([['Since yesterday', deltas.day], ['Past 7 days', deltas.week], ['This month', deltas.month]] as const).map(([label, delta]) =>
          <DeltaTile key={label} label={label} delta={delta} owed={owed} currency={account.currency} />)}
      </dl>

      {history.length > 1 && (
        <div className="card p-5">
          <LineChart title={owed ? 'Amount owed, daily' : 'Balance, daily'} format={axis} x={(i) => day(history[i]!.day)}
            series={[{ label: owed ? 'Owed' : 'Balance', color: 'var(--series-1)', values: history.map((h) => h.current_cents) }]} />
        </div>
      )}

      {liability && <LiabilitySection liability={liability} />}
      {liability && liability.interest_rate !== null && (account.current_cents ?? 0) > 0 &&
        <PayoffSection key={`${accountId}-payoff`} accountId={accountId} liability={liability} balance={account.current_cents!} />}

      {upcoming.length > 0 && <Section title="Next two weeks"><UpcomingList items={upcoming} accounts={names} empty="" /></Section>}

      {holdings.length > 0 && <Holdings holdings={holdings} />}

      <Section title="This month’s transactions" aside={month.transactions.length > 0 && <>
        <span className="amount text-gray-900">{money(month.money_in_cents)}</span> in · <span className="amount text-gray-900">{money(month.money_out_cents)}</span> out
      </>}>
        {month.transactions.length === 0
          ? <p className="px-5 py-8 text-center text-sm text-gray-500">{account.type === 'loan' ? 'This lender doesn’t share individual transactions, or there are none this month.' : 'None so far this month.'}</p>
          : <TransactionList transactions={month.transactions} />}
      </Section>

      {/* Investment accounts report holdings instead. */}
      {['depository', 'credit', 'loan'].includes(account.type) && <EarlierTransactions key={`${accountId}-earlier`} accountId={accountId} bank={account.institution} />}
    </div>
  );
}

const BanksLink = () => <Link to="/connections" className="font-medium underline">Banks</Link>;

/** Stored transactions from before this month, and more from the bank on request. */
function EarlierTransactions({ accountId, bank }: { accountId: string; bank: string }) {
  const queries = useQueryClient();
  const [open, setOpen] = useState(false);
  const reach = useRef<HTMLParagraphElement>(null);
  const key = ['transactions', accountId];
  const { data, error, refetch } = useQuery({
    queryKey: key, queryFn: () => api<StoredTransactions>(`/accounts/${accountId}/transactions`), enabled: open,
  });
  const older = useMutation({
    mutationFn: () => api<StoredTransactions>(`/accounts/${accountId}/history`, { method: 'POST' }),
    onSuccess: (all) => {
      queries.setQueryData(key, all);
      // The button that had focus is about to go.
      if (!all.older_available) reach.current?.focus();
    },
    // The bank may have asked for a new sign-in, or withdrawn access.
    onError: () => void queries.invalidateQueries({ queryKey: ['connections'] }),
  });
  const monthStart = `${localDay().slice(0, 7)}-01`;
  const byMonth = Map.groupBy(data?.transactions.filter((t) => t.date < monthStart) ?? [], (t) => t.date.slice(0, 7));

  return (
    <Section title="Earlier transactions" aside={
      <button className="link cursor-pointer" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}<span className="sr-only"> earlier transactions</span></button>
    }>
      {!open ? <p className="px-5 py-4 text-sm text-gray-500">Up to one year back.</p>
        : error && !data ? <div className="p-5"><ErrorNote error={error} retry={() => void refetch()} /></div>
        : !data ? <div role="status" className="p-5"><span className="sr-only">Loading…</span><Skeleton className="h-24 w-full" /></div>
        : <>
          {byMonth.size === 0 && <p className="px-5 py-8 text-center text-sm text-gray-500">None saved from before this month.</p>}
          {[...byMonth].map(([month, transactions]) => (
            <div key={month} className="border-b border-gray-100">
              <h3 className="px-5 pt-4 pb-1 text-xs font-semibold text-gray-500">{day(`${month}-01`, { month: 'long', year: 'numeric' })}</h3>
              <TransactionList transactions={transactions} />
            </div>
          ))}
          <div className="space-y-3 px-5 py-4">
            {older.error ? <ErrorNote error={older.error} /> : null}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p ref={reach} tabIndex={-1} role="status" className="text-sm text-gray-500">{data.stored_from
                ? `The list goes back to ${fullDay(data.stored_from)}.${Date.parse(data.stored_from) < Date.now() - 364 * 86_400_000 ? ' Budj.It keeps up to one year.' : ''}`
                : `${bank} is still preparing older transactions.`}</p>
              {data.older_available && <button className="btn-secondary" disabled={older.isPending} onClick={() => older.mutate()}>{older.isPending ? 'Loading…' : 'Load older transactions'}</button>}
            </div>
          </div>
        </>}
    </Section>
  );
}

function TransactionList({ transactions }: { transactions: Transaction[] }) {
  return (
    <ul className="divide-y divide-gray-100">{transactions.map((t) => (
      <li key={t.id} className="flex items-center gap-4 px-5 py-3 hover:bg-gray-50">
        <span className="w-12 shrink-0 text-xs text-gray-500">{day(t.date)}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-gray-900">{t.merchant_name ?? t.name}</span>
          <span className="block text-xs text-gray-500">{t.category && words(t.category)}{t.pending && ' · Pending'}</span>
        </span>
        <span className={`amount shrink-0 text-sm ${t.amount_cents < 0 ? 'text-green-700' : ''}`}>{signed(0 - t.amount_cents, t.currency)}</span>
      </li>))}
    </ul>
  );
}

function DeltaTile({ label, delta, owed, currency }: { label: string; delta: Delta | null; owed: boolean; currency: string }) {
  const change = delta?.change_cents ?? 0;
  const good = owed ? change < 0 : change > 0;
  return (
    <div className="px-3 py-4 sm:px-5">
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className={`amount mt-1 text-sm sm:text-lg ${change === 0 ? '' : good ? 'text-green-700' : 'text-red-700'}`}>
        {delta ? <>{change !== 0 && <span aria-hidden>{change > 0 ? '▲ ' : '▼ '}</span>}<span className="whitespace-nowrap">{signed(change, currency)}</span></> : '—'}
      </dd>
      <dd className="text-xs text-gray-500">{!delta ? 'Not enough history yet' : delta.estimated ? 'From transactions' : ''}</dd>
    </div>
  );
}

/** Interest against principal, as one bar with both amounts written out. */
function Split({ title, interest, principal, note }: { title: string; interest: number; principal: number; note?: string }) {
  const share = (interest / (interest + principal || 1)) * 100;
  return (
    <div>
      <p className="text-xs text-gray-500">{title}</p>
      <div className="my-2 flex h-2 gap-0.5 overflow-hidden rounded-full" aria-hidden>
        {interest > 0 && <span style={{ width: `${share}%`, background: 'var(--series-2)' }} />}
        {principal > 0 && <span className="flex-1" style={{ background: 'var(--series-1)' }} />}
      </div>
      <p className="flex flex-wrap justify-between gap-2 text-sm">
        <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full" style={{ background: 'var(--series-2)' }} aria-hidden /><span className="amount">{money(interest)}</span> interest</span>
        <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full" style={{ background: 'var(--series-1)' }} aria-hidden /><span className="amount">{money(principal)}</span> principal</span>
      </p>
      {note && <p className="mt-1 text-xs text-gray-500">{note}</p>}
    </div>
  );
}

function LiabilitySection({ liability: l }: { liability: Liability }) {
  const revolving = l.kind === 'credit' || l.kind === 'line_of_credit';
  return (
    <Section title={revolving ? 'Card details' : 'Loan details'}
      aside={l.is_overdue ? <Badge tone="danger"><MdWarningAmber aria-hidden />Payment overdue</Badge> : l.status_text && words(l.status_text)}>
      <div className="space-y-6 p-5">
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3">
          {l.next_payment_due_date && <Fact label={revolving ? 'Minimum due' : 'Next payment'} note={`Due ${day(l.next_payment_due_date, { month: 'long', day: 'numeric' })}`}>{money(l.next_payment_cents)}</Fact>}
          {l.interest_rate !== null && <Fact label="Interest rate" note={l.interest_rate_type && words(l.interest_rate_type)}>{percent(l.interest_rate)}</Fact>}
          {l.monthly_interest_cents !== null && <Fact label="Interest per month" note="At today’s balance">~{money(l.monthly_interest_cents)}</Fact>}
          {revolving && l.last_statement_cents !== null && <Fact label="Last statement" note={l.last_statement_date && day(l.last_statement_date)}>{money(l.last_statement_cents)}</Fact>}
          {l.last_payment_cents !== null && <Fact label="Last payment" note={l.last_payment_date && day(l.last_payment_date)}>{money(l.last_payment_cents)}</Fact>}
          {l.past_due_cents ? <Fact label="Past due">{money(l.past_due_cents)}</Fact> : null}
          {l.outstanding_interest_cents !== null && <Fact label="Unpaid interest">{money(l.outstanding_interest_cents)}</Fact>}
          {l.origination_cents !== null && <Fact label="Original amount" note={l.origination_date && day(l.origination_date, { month: 'short', year: 'numeric' })}>{money(l.origination_cents)}</Fact>}
          {l.payoff_date && <Fact label="Ends">{day(l.payoff_date, { month: 'short', year: 'numeric' })}</Fact>}
          {l.plan_text && <Fact label="Plan">{words(l.plan_text)}</Fact>}
        </dl>
        <div className="grid gap-6 sm:grid-cols-2">
          {l.next_payment_split && <Split title={`Next payment of ${money(l.next_payment_split.payment_cents)}`} interest={l.next_payment_split.interest_cents} principal={l.next_payment_split.principal_cents}
            note={l.kind === 'mortgage' ? 'Estimated; escrow, if any, is counted as principal.' : 'Estimated from the rate and balance.'} />}
          {l.ytd_interest_cents !== null && l.ytd_principal_cents !== null && <Split title="Paid this year" interest={l.ytd_interest_cents} principal={l.ytd_principal_cents} note="Reported by the lender." />}
        </div>
        {l.aprs.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead><tr>
                <th className="th">Rate type</th><th className="th text-right">APR</th>
                <th className="th text-right">Balance at this rate</th><th className="th text-right">Interest charged</th>
              </tr></thead>
              <tbody className="divide-y divide-gray-100 border-t border-gray-100">{l.aprs.map((a, i) => (
                <tr key={i} className="hover:bg-gray-50">
                  <td className="py-2">{words(a.type)}</td><td className="amount py-2 text-right">{percent(a.rate)}</td>
                  <td className="amount py-2 text-right">{money(a.balance_cents)}</td><td className="amount py-2 text-right">{money(a.interest_cents)}</td>
                </tr>))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Section>
  );
}

function PayoffSection({ accountId, liability, balance }: { accountId: string; liability: Liability; balance: number }) {
  // Start from a payment that makes progress even when the minimum doesn't.
  const base = Math.max(liability.next_payment_cents ?? 0, (liability.monthly_interest_cents ?? 0) * 1.2, 2500);
  const [text, setText] = useState(String(Math.ceil((base * 1.5) / 1000) * 10));
  const cents = Math.round(Number(text) * 100);
  const valid = Number.isFinite(cents) && cents > 0 && cents < 1e11;
  const { data, error } = useQuery({
    queryKey: ['payoff', accountId, balance, cents],
    queryFn: () => api<PayoffComparison>(`/accounts/${accountId}/payoff?payment_cents=${cents}`),
    enabled: valid,
    placeholderData: keepPreviousData,
  });
  const now = data?.current;
  const plan = data?.proposed;
  const saved = now?.total_interest_cents != null && plan?.total_interest_cents != null ? now.total_interest_cents - plan.total_interest_cents : null;
  const required = liability.kind === 'credit' || liability.kind === 'line_of_credit' ? 'minimum' : 'scheduled payment';

  return (
    <Section title="What a different payment does">
      <div className="space-y-5 p-5">
        <label className="flex flex-wrap items-center gap-3 text-sm text-gray-700">
          If I pay
          <span className="relative"><span className="absolute top-2 left-3 text-sm text-gray-500">$</span>
            <input className="input w-32 pl-7 tabular-nums" type="number" min="1" step="10" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} /></span>
          every month
        </label>
        {error && <ErrorNote error={error} />}
        {plan && (plan.months === null
          ? <Notice>{money(plan.payment_cents)} a month doesn’t pay this off: about {money(plan.interest_cents)} of it goes to interest.</Notice>
          : <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead><tr>
                  <th className="th">Monthly payment</th><th className="th text-right">Paid off in</th>
                  <th className="th text-right">Total interest</th><th className="th text-right">Next payment’s interest</th>
                </tr></thead>
                <tbody className="divide-y divide-gray-100 border-t border-gray-100">{[now, plan].map((p, i) => p && (
                  <tr key={i} className="hover:bg-gray-50">
                    <td className="py-2"><span className="amount">{money(p.payment_cents)}</span>{i === 0 && <span className="text-gray-500"> · {required}</span>}</td>
                    <td className="amount py-2 text-right">{p.months === null ? 'Never' : months(p.months)}</td>
                    <td className="amount py-2 text-right">{money(p.total_interest_cents)}</td>
                    <td className="amount py-2 text-right">{money(p.interest_cents)}</td>
                  </tr>))}
                </tbody>
              </table>
            </div>
            {saved !== null && saved !== 0 && <p className="text-sm font-medium text-gray-900">{saved > 0
              ? `Saves ${money(saved)} in interest and ${months(now!.months! - plan.months)} compared with the ${required}.`
              : `Costs ${money(-saved)} more in interest than the ${required}.`}</p>}
            <LineChart title="Amount owed" format={axis} fromZero x={(i) => (i === 0 ? 'Today' : `In ${months(i)}`)}
              series={[
                ...(now?.months != null ? [{ label: words(required), color: 'var(--series-1)', values: now.balances }] : []),
                { label: 'Your payment', color: 'var(--series-2)', values: plan.balances },
              ]} />
          </>)}
        <p className="text-xs text-gray-500">Assumes the rate stays the same, no new charges, and a fixed payment. An estimate, not financial advice.</p>
      </div>
    </Section>
  );
}

function Holdings({ holdings }: { holdings: Detail['holdings'] }) {
  return (
    <Section title="Holdings">
      <div className="overflow-x-auto px-5 py-2">
        <table className="w-full text-left text-sm">
          <thead><tr>
            <th className="th">Holding</th><th className="th text-right">Shares</th>
            <th className="th text-right">Value</th><th className="th text-right">Gain</th>
          </tr></thead>
          <tbody className="divide-y divide-gray-100 border-t border-gray-100">{holdings.map((h) => (
            <tr key={h.security_id} className="hover:bg-gray-50">
              <td className="py-2 pr-3"><span className="font-medium text-gray-900">{h.ticker ?? h.name}</span>{h.ticker && <span className="block text-xs text-gray-500">{h.name}</span>}</td>
              <td className="py-2 text-right tabular-nums">{h.quantity.toLocaleString('en-US', { maximumFractionDigits: 4 })}</td>
              <td className="amount py-2 text-right">{money(h.value_cents)}</td>
              <td className="amount py-2 text-right">{h.cost_basis_cents === null ? '—' : signed(h.value_cents - h.cost_basis_cents)}</td>
            </tr>))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}
