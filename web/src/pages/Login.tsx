import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearch } from '@tanstack/react-router';
import { type FormEvent, useEffect, useState } from 'react';
import { api } from '../api';
import { BudjitIcon } from '../components/BudjitIcon';
import { Banner, ErrorNote, Skeleton, usePageTitle } from '../components/ui';
import { APOLLO_URL } from '../config/apps';
import { startUrl } from '../signin';

export interface LoginSearch {
  error?: string;
  next?: string;
  signed_out?: boolean;
}

const ERRORS: Record<string, string> = {
  access: 'Your account does not have access to Budj.It yet.',
  premium: 'Budj.It needs an Apollo SFS premium subscription.',
  unavailable: 'Sign-in is temporarily unavailable. Please try again in a few minutes.',
  cookies: 'Your browser didn’t keep Budj.It’s sign-in. Allow cookies for this site and try again.',
};

/** Only a path on this site: the server checks it again. */
const safeNext = (next: string | undefined) => (next && next.startsWith('/') && !next.startsWith('//') ? next : '/');

/**
 * Where sign-in starts and ends up when it can't finish. Normally nobody sees
 * it: the visitor goes straight to Apollo SFS's login page and comes back.
 */
export function Login() {
  usePageTitle('Sign in');
  const { error, next, signed_out } = useSearch({ from: '/login' });
  const options = useQuery({ queryKey: ['auth-options'], queryFn: () => api<{ apollo: boolean }>('/auth/options'), staleTime: Infinity });
  const apollo = options.data?.apollo;
  const start = startUrl(safeNext(next));
  // Arriving here with nothing to say (a bookmark, an old link): go and sign in.
  const passThrough = apollo === true && !error && !signed_out;
  useEffect(() => {
    if (passThrough) window.location.replace(start);
  }, [passThrough, start]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-50 px-4 py-10">
      <div className="card w-full max-w-sm p-8">
        <div className="mb-6 flex items-center gap-2">
          <BudjitIcon size={26} />
          <span className="text-sm font-semibold tracking-tight text-gray-900">Budj.It</span>
        </div>
        <h1 className="text-xl font-bold text-gray-900">{signed_out ? 'You’re signed out' : 'Sign in to Budj.It'}</h1>
        <p className="mt-1 mb-6 text-sm text-gray-500">Budj.It uses your Apollo SFS account.</p>
        <div className="mb-4 empty:hidden">
          {error ? <Banner tone="danger">{ERRORS[error] ?? 'That sign-in didn’t finish. Please try again.'}</Banner>
            : signed_out && apollo ? <Banner tone="info">You’re still signed in to Apollo SFS. <a className="font-medium underline" href={APOLLO_URL}>Sign out there</a> to end that session too.</Banner>
            : null}
        </div>
        {options.error ? <ErrorNote error={options.error} retry={() => void options.refetch()} />
          : apollo === undefined || passThrough ? <div role="status"><span className="sr-only">Loading…</span><Skeleton className="h-9 w-full" /></div>
          : apollo ? <a href={start} className="btn-primary w-full">Sign in with Apollo SFS</a>
          : <LocalSignIn next={safeNext(next)} />}
      </div>
    </main>
  );
}

const PROVIDERS = [['google', 'Google'], ['apple', 'Apple'], ['microsoft', 'Microsoft']] as const;

/** Budj.It's own form, offered only when the server has no Apollo handoff (development). */
function LocalSignIn({ next }: { next: string }) {
  const queries = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const login = useMutation({
    mutationFn: () => api('/auth/login', { method: 'POST', body: { username, password } }),
    onSuccess: () => {
      queries.clear();
      window.location.assign(next);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate();
  };
  return (
    <>
      {login.error ? <div className="mb-4"><ErrorNote error={login.error} /></div> : null}
      <form onSubmit={submit} className="flex flex-col gap-4">
        <label className="label">
          Username or email
          <input className="input font-normal" autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label className="label">
          Password
          <input className="input font-normal" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button className="btn-primary" disabled={login.isPending}>{login.isPending ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <p className="my-5 flex items-center gap-3 text-xs text-gray-400 before:h-px before:flex-1 before:bg-gray-200 after:h-px after:flex-1 after:bg-gray-200">or continue with</p>
      <div className="flex gap-2">
        {PROVIDERS.map(([id, label]) => <a key={id} href={`/api/v1/auth/social/${id}`} className="btn-secondary flex-1 px-2">{label}</a>)}
      </div>
    </>
  );
}
