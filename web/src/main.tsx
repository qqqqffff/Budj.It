import { QueryCache, QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError } from './api';
import { Navbar, type Viewer } from './components/Navbar';
import { ErrorNote, PageSkeleton } from './components/ui';
import './index.css';
import { AccountDetail } from './pages/AccountDetail';
import { Accounts, ChooseAccount } from './pages/Accounts';
import { Connections, PlaidReturn } from './pages/Connections';
import { Login, type LoginSearch } from './pages/Login';
import { Overview } from './pages/Overview';
import { signIn } from './signin';

const signedOut = (err: unknown) => err instanceof ApiError && err.status === 401;

const queries = new QueryClient({
  queryCache: new QueryCache({
    // Any "signed out" answer goes to sign-in (Apollo SFS's login page) and back.
    onError: (err) => {
      if (signedOut(err)) signIn();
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
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<Viewer & { bank_linking: boolean }>('/auth/me') });
  const signOut = useMutation({
    mutationFn: () => api('/auth/logout', { method: 'POST' }).catch(() => {}),
    onSettled: async () => {
      client.clear();
      await router.navigate({ to: '/login', search: { signed_out: true } });
    },
  });
  const main = 'mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8';
  if (me.error && !signedOut(me.error)) {
    return <main className={main}><ErrorNote error={me.error} retry={() => void me.refetch()} /></main>;
  }
  // Signed out: the page is already on its way to sign-in.
  if (!me.data) return <main className={main}><PageSkeleton /></main>;
  return (
    <div className="min-h-screen bg-gray-50">
      <Navbar viewer={me.data} signingOut={signOut.isPending} onSignOut={() => signOut.mutate()} />
      <main className={main}><Outlet /></main>
    </div>
  );
}

const root = createRootRoute({
  notFoundComponent: () => <p className="p-16 text-center text-sm text-gray-500">Page not found. <Link to="/" className="link">Go to the overview</Link></p>,
});
const login = createRoute({
  getParentRoute: () => root, path: '/login', component: Login,
  validateSearch: (s: Record<string, unknown>): LoginSearch => ({
    ...(typeof s.error === 'string' ? { error: s.error } : {}),
    ...(typeof s.next === 'string' ? { next: s.next } : {}),
    ...(s.signed_out === true || s.signed_out === 'true' ? { signed_out: true } : {}),
  }),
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
