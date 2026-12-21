import { useQuery } from '@tanstack/react-query';
import { Link, Outlet, useParams } from '@tanstack/react-router';
import { api, type Account } from '../api';
import { ErrorNote, Spinner } from '../components/ui';
import { money, words } from '../format';

export const useAccounts = () =>
  useQuery({ queryKey: ['accounts'], queryFn: async () => (await api<{ accounts: Account[] }>('/accounts')).accounts });

/** Accounts grouped by institution, with the chosen one beside them. */
export function Accounts() {
  const { data, error, refetch } = useAccounts();
  const { accountId } = useParams({ strict: false });
  if (error && !data) return <ErrorNote error={error} retry={() => void refetch()} />;
  if (!data) return <Spinner />;
  if (data.length === 0) {
    return <p className="py-16 text-center text-sm text-gray-500">No accounts yet. <Link to="/connections" className="font-medium text-blue-700 underline">Link a bank</Link></p>;
  }
  const byConnection = Map.groupBy(data, (a) => a.connection_id);

  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <nav aria-label="Accounts" className={`space-y-4 lg:sticky lg:top-6 ${accountId ? 'hidden lg:block' : ''}`}>
        {[...byConnection.values()].map((accounts) => (
          <div key={accounts[0]!.connection_id} className="card overflow-hidden">
            <h2 className="border-b border-gray-100 px-4 py-2.5 text-sm font-semibold">{accounts[0]!.institution}</h2>
            <ul>{accounts.map((a) => (
              <li key={a.id}>
                <Link to="/accounts/$accountId" params={{ accountId: a.id }}
                  className="flex items-center justify-between gap-3 border-l-2 border-transparent px-4 py-2.5 hover:bg-gray-50"
                  activeProps={{ className: '!border-blue-600 bg-blue-50', 'aria-current': 'page' }}>
                  <span className="min-w-0">
                    <span className="block truncate text-sm">{a.name}</span>
                    <span className="block text-xs text-gray-500">{words(a.subtype ?? a.type)}{a.mask && ` ••${a.mask}`}</span>
                  </span>
                  <span className="amount shrink-0 text-sm">{money(a.current_cents, a.currency)}</span>
                </Link>
              </li>))}
            </ul>
          </div>
        ))}
      </nav>
      <div>
        {accountId && <Link to="/accounts" className="mb-4 inline-block text-sm text-blue-700 lg:hidden">← All accounts</Link>}
        <Outlet />
      </div>
    </div>
  );
}

export function ChooseAccount() {
  return <p className="hidden py-16 text-center text-sm text-gray-500 lg:block">Choose an account to see its details.</p>;
}
