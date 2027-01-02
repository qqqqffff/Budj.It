import { MutationCache, QueryCache, QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, Link, Navigate, Outlet, RouterProvider, useLocation } from '@tanstack/react-router';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError, type Me } from './api';
import { Navbar } from './components/Navbar';
import { SandboxNotice, TestingNotice } from './components/TestingNotice';
import { ErrorNote, PageSkeleton } from './components/ui';
import './index.css';
import { useMe } from './me';
import { AccountDetail } from './pages/AccountDetail';
import { Accounts, ChooseAccount } from './pages/Accounts';
import { Connections, PlaidReturn } from './pages/Connections';
import { Login, type LoginSearch } from './pages/Login';
import { Overview } from './pages/Overview';
import { Profile } from './pages/Profile';
import { Terms } from './pages/Terms';
import { endingSession, isLeaving, leave, signedIn, signIn } from './signin';
import { BankUpdates } from './updates';

const isSignedOut = (err: unknown) => err instanceof ApiError && err.code === 'signed_out';

/** Refusals that concern the whole site, whichever request met them. */
function refused(err: unknown) {
  if (!(err instanceof ApiError)) return;
  if (isSignedOut(err) && !isLeaving()) {
    // Nobody asked for this, so nobody may be there: signing in again by itself
    // could succeed through Apollo SFS and undo the idle limit.
    if (err.background) leave({ signed_out: 'true' });
    else signIn();
  }
  // The shell takes it from here.
  const state = { mfa_setup_required: 'setup_required', mfa_sign_in_required: 'sign_in_required' }[err.code ?? ''];
  if (state) queries.setQueryData<Me>(['me'], (me) => me && { ...me, mfa: { ...me.mfa, state: state as Me['mfa']['state'] } });
}

const queries = new QueryClient({
  queryCache: new QueryCache({ onError: refused }),
  mutationCache: new MutationCache({ onError: refused }),
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      // Only updates.ts asks without being told to, and marks it (api.ts, inBackground).
      // A retry would lose the mark, and updates.ts asks again anyway.
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: (count, err) => count < 2 && err instanceof ApiError && !err.background && (err.status === 0 || err.status >= 500),
    },
  },
});

function Shell() {
  const me = useMe();
  const onProfile = useLocation({ select: (l) => l.pathname === '/profile' });
  const signOut = useMutation({
    mutationFn: () => endingSession(() => api('/auth/logout', { method: 'POST' })),
    onSuccess: () => leave({ signed_out: 'true' }),
    onError: () => leave({ error: 'signout' }),
  });
  const mfa = me.data?.mfa.state;
  useEffect(() => {
    if (mfa === 'sign_in_required') signIn();
    else if (mfa) signedIn();
  }, [mfa]);

  const main = 'mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8';
  if (me.error && !me.data && !isSignedOut(me.error)) {
    return <main className={main}><ErrorNote error={me.error} retry={() => void me.refetch()} /></main>;
  }
  // Signed out: the page is already on its way to sign-in.
  if (!me.data || mfa === 'sign_in_required') return <main className={main}><PageSkeleton /></main>;
  return (
    <div className="min-h-screen bg-gray-50">
      <Navbar viewer={me.data} signingOut={signOut.isPending} onSignOut={() => signOut.mutate()} />
      {mfa !== 'setup_required' && <BankUpdates />}
      <main className={main}>
        {/* The server refuses everything else until then, so no other page is even started. */}
        {me.data.testing ? <TestingNotice until={me.data.testing.until} />
          : !me.data.is_premium && me.data.plaid_env === 'sandbox' && <SandboxNotice />}
        {mfa === 'setup_required' ? <Profile /> : <Outlet />}
        {mfa === 'setup_required' && !onProfile && <Navigate to="/profile" hash="mfa" replace />}
      </main>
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
    ...(s.erased === 'done' || s.erased === 'plaid_open' ? { erased: s.erased } : {}),
  }),
});
const terms = createRoute({ getParentRoute: () => root, path: '/terms', component: Terms });
const app = createRoute({ getParentRoute: () => root, id: 'app', component: Shell });
const overview = createRoute({ getParentRoute: () => app, path: '/', component: Overview });
const accounts = createRoute({ getParentRoute: () => app, path: '/accounts', component: Accounts });
const chooseAccount = createRoute({ getParentRoute: () => accounts, path: '/', component: ChooseAccount });
const account = createRoute({ getParentRoute: () => accounts, path: '$accountId', component: AccountDetail });
const connections = createRoute({ getParentRoute: () => app, path: '/connections', component: Connections });
const profile = createRoute({ getParentRoute: () => app, path: '/profile', component: Profile });
const plaidReturn = createRoute({ getParentRoute: () => app, path: '/plaid-oauth', component: PlaidReturn });

const router = createRouter({
  routeTree: root.addChildren([login, terms, app.addChildren([overview, accounts.addChildren([chooseAccount, account]), connections, profile, plaidReturn])]),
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
