import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { api, localDay, type Account, type Overview as Data, type UpcomingItem } from '../api';
import { ErrorNote, Notice, PageSkeleton, Section, usePageTitle } from '../components/ui';
import { UpcomingList } from '../components/Upcoming';
import { accountLabel, ago, day, money } from '../format';
import { useUpdating } from '../updates';

const useOverview = () =>
  useQuery({
    queryKey: ['overview', localDay()],
    queryFn: () => api<Data>(`/overview?today=${localDay()}`),
  });

const sum = (items: UpcomingItem[]) => items.reduce((total, i) => total + (i.amount_cents ?? 0), 0);

export function Overview() {
  usePageTitle('Overview');
  const { data, error, refetch } = useOverview();
  const updating = useUpdating();
  if (error && !data) return <ErrorNote error={error} retry={() => void refetch()} />;
  if (!data) return <PageSkeleton layout="overview" />;
  if (data.connections.length === 0) return <Welcome />;

  const accounts = new Map<string, Account>(data.categories.flatMap((c) => c.accounts).map((a) => [a.id, a]));
  const income = data.upcoming.items.filter((i) => i.kind === 'income');
  const outgoing = data.upcoming.items.filter((i) => i.kind !== 'income');
  const unpaid = outgoing.filter((i) => !i.paid);
  // A bill put on a card doesn't leave the bank until the card is paid.
  const onCards = unpaid.filter((i) => i.kind === 'bill' && accounts.get(i.account_id ?? '')?.category === 'credit');
  const fromBank = unpaid.filter((i) => !onCards.includes(i));
  const broken = data.connections.filter((c) => c.status === 'login_required' || c.status === 'pending_disconnect');
  const revoked = data.connections.filter((c) => c.status === 'revoked');
  const loading = data.connections.filter((c) => !c.refreshed_at && c.refreshing);
  const oldest = data.connections.filter((c) => c.status !== 'revoked').map((c) => c.refreshed_at).filter((d) => d !== null).sort()[0] ?? null;

  return (
    <div className="space-y-6">
      <h1 className="page-title">Overview</h1>
      {broken.length > 0 && (
        <Notice>
          {broken.map((c) => c.institution_name).join(', ')} {broken.length === 1 ? 'needs' : 'need'} you to sign in again to stay up to date.{' '}
          <Link to="/connections" className="font-medium underline">Fix it in Banks</Link>
        </Notice>
      )}
      {revoked.length > 0 && (
        <Notice>
          Budj.It’s access to {revoked.map((c) => c.institution_name).join(', ')} was withdrawn, and the saved data will be erased.{' '}
          <Link to="/connections" className="font-medium underline">Reconnect or remove in Banks</Link>
        </Notice>
      )}
      {loading.length > 0 && <Notice>Loading {loading.map((c) => c.institution_name).join(', ')}. This can take a minute or two.</Notice>}

      <dl className="card grid grid-cols-2 sm:grid-cols-4">
        <Stat label="Net worth">{money(data.net_worth_cents)}</Stat>
        <Stat label="You have">{money(data.assets_cents)}</Stat>
        <Stat label="You owe">{money(data.debts_cents)}</Stat>
        <Stat label="Updated" small>{ago(oldest)}<span role="status" className="ml-2 text-xs font-normal text-gray-500">{updating && 'Updating…'}</span></Stat>
      </dl>

      <div>
        <h2 className="mb-3 text-base font-semibold text-gray-900">Next two weeks <span className="font-normal text-gray-500">{day(data.upcoming.from)} – {day(data.upcoming.to)}</span></h2>
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <Section title="Going out" aside={<>
            <span className="amount text-gray-900">{money(sum(fromBank))}</span> from your bank
            {onCards.length > 0 && <> · <span className="amount text-gray-900">{money(sum(onCards))}</span> on cards</>}
          </>}>
            <UpcomingList items={outgoing} accounts={accounts} empty="No bills or payments expected." />
          </Section>
          <Section title="Coming in" aside={<span className="amount text-gray-900">{money(sum(income))}</span>}>
            <UpcomingList items={income} accounts={accounts} empty="No pay or interest expected." />
          </Section>
        </div>
        <p className="mt-2 text-xs text-gray-500">~ marks an estimate based on past activity. Card and loan amounts come from the lender.</p>
      </div>

      <div>
        <h2 className="mb-3 text-base font-semibold text-gray-900">Accounts</h2>
        <div className="grid items-start gap-6 md:grid-cols-2 xl:grid-cols-3">
          {data.categories.map((category) => (
            <Section key={category.key} title={category.label}
              aside={<><span className="amount text-gray-900">{money(category.total_cents)}</span>{category.owed && ' owed'}</>}>
              {category.accounts.length === 0
                ? <p className="px-5 py-6 text-center text-sm text-gray-500">None linked</p>
                : <ul className="divide-y divide-gray-100">{category.accounts.map((a) => (
                  <li key={a.id}>
                    <Link to="/accounts/$accountId" params={{ accountId: a.id }} className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-gray-50">
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-gray-900">{accountLabel(a)}</span>
                        <span className="block truncate text-xs text-gray-500">{a.institution}</span>
                      </span>
                      <span className="amount shrink-0 text-sm">{money(a.current_cents, a.currency)}</span>
                    </Link>
                  </li>))}
                </ul>}
            </Section>
          ))}
        </div>
      </div>
    </div>
  );
}

/** §2 Big number: one figure and its label. */
function Stat({ label, small = false, children }: { label: string; small?: boolean; children: ReactNode }) {
  return (
    <div className="px-5 py-4">
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className={`mt-2 leading-none text-gray-900 tabular-nums ${small ? 'pt-1.5 text-sm font-medium' : 'text-2xl font-bold'}`}>{children}</dd>
    </div>
  );
}

function Welcome() {
  return (
    <div className="card mx-auto mt-10 max-w-lg p-10 text-center">
      <h1 className="page-title">Link your first bank</h1>
      <p className="mt-2 mb-6 text-sm text-gray-600">
        Budj.It shows your balances, loans and cards in one place, with the bills and pay to expect over the next two weeks.
      </p>
      <Link to="/connections" className="btn-primary">Link a bank</Link>
    </div>
  );
}
