import { QueryCache, QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError } from './api';
import { ErrorNote, Spinner } from './components/ui';
import './index.css';
import { AccountDetail } from './pages/AccountDetail';
import { Accounts, ChooseAccount } from './pages/Accounts';
import { Connections, PlaidReturn } from './pages/Connections';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';

const queries = new QueryClient({
  queryCache: new QueryCache({
    // Any "signed out" answer sends the visitor to the login page.
    onError: (err) => {
      if (err instanceof ApiError && err.status === 401) void router.navigate({ to: '/login' });
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      retry: (count, err) => count < 2 && err instanceof ApiError && (err.status === 0 || err.status >= 500),
    },
  },
});

function Shell() {
  const client = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<{ username: string; bank_linking: boolean }>('/auth/me') });
  if (me.error && !(me.error instanceof ApiError && me.error.status === 401)) {
    return <main className="mx-auto max-w-lg p-10"><ErrorNote error={me.error} retry={() => void me.refetch()} /></main>;
  }
  if (!me.data) return <Spinner />;
  const signOut = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    client.clear();
    await router.navigate({ to: '/login' });
  };
  const tab = 'rounded-lg px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100';
  const active = { className: '!bg-blue-50 !text-blue-700 font-medium' };
  return (
    <>
      <header className="border-b border-gray-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <Link to="/" className="flex items-center gap-2 font-semibold"><img src="/favicon.svg" alt="" className="h-6 w-6" />Budj.It</Link>
          <nav aria-label="Main" className="flex gap-1">
            <Link to="/" className={tab} activeProps={active} activeOptions={{ exact: true }}>Overview</Link>
            <Link to="/accounts" className={tab} activeProps={active}>Accounts</Link>
            <Link to="/connections" className={tab} activeProps={active}>Banks</Link>
          </nav>
          <div className="ml-auto flex items-center gap-3 text-sm text-gray-500">
            <span className="hidden sm:inline">{me.data.username}</span>
            <button onClick={() => void signOut()} className="hover:text-gray-900">Sign out</button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6"><Outlet /></main>
    </>
  );
}

const root = createRootRoute({ notFoundComponent: () => <p className="p-16 text-center text-sm text-gray-500">Page not found. <Link to="/" className="underline">Go to the overview</Link></p> });
const login = createRoute({
  getParentRoute: () => root, path: '/login', component: Login,
  validateSearch: (s: Record<string, unknown>): { error?: string } => (typeof s.error === 'string' ? { error: s.error } : {}),
});
const app = createRoute({ getParentRoute: () => root, id: 'app', component: Shell });
const overview = createRoute({ getParentRoute: () => app, path: '/', component: Overview });
const accounts = createRoute({ getParentRoute: () => app, path: '/accounts', component: Accounts });
const chooseAccount = createRoute({ getParentRoute: () => accounts, path: '/', component: ChooseAccount });
const account = createRoute({ getParentRoute: () => accounts, path: '$accountId', component: AccountDetail });
const connections = createRoute({ getParentRoute: () => app, path: '/connections', component: Connections });
const plaidReturn = createRoute({ getParentRoute: () => app, path: '/plaid-oauth', component: PlaidReturn });

const router = createRouter({
  routeTree: root.addChildren([login, app.addChildren([overview, accounts.addChildren([chooseAccount, account]), connections, plaidReturn])]),
  scrollRestoration: true,
});
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queries}><RouterProvider router={router} /></QueryClientProvider>
  </StrictMode>,
);
