import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { api } from '../api';
import { ErrorNote } from '../components/ui';

const PROVIDERS = [['google', 'Google'], ['apple', 'Apple'], ['microsoft', 'Microsoft']] as const;

export function Login() {
  const queries = useQueryClient();
  const navigate = useNavigate();
  const { error } = useSearch({ from: '/login' });
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const login = useMutation({
    mutationFn: () => api('/auth/login', { method: 'POST', body: { username, password } }),
    onSuccess: async () => {
      queries.clear();
      await navigate({ to: '/' });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate();
  };

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="card w-full max-w-sm p-8">
        <h1 className="text-xl font-semibold">Sign in to Budj.It</h1>
        <p className="mt-1 mb-6 text-sm text-gray-500">Use your Apollo SFS account.</p>
        <div className="mb-4 empty:hidden">
          {login.error ? <ErrorNote error={login.error} />
            : error === 'access' ? <p role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">Your account does not have access to Budj.It yet.</p>
            : error ? <p role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">That sign-in didn’t finish. Please try again.</p> : null}
        </div>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
            Username or email
            <input className="input font-normal" autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium text-gray-700">
            Password
            <input className="input font-normal" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <button className="btn-primary" disabled={login.isPending}>{login.isPending ? 'Signing in…' : 'Sign in'}</button>
        </form>
        <p className="my-5 flex items-center gap-3 text-xs text-gray-500 before:h-px before:flex-1 before:bg-gray-200 after:h-px after:flex-1 after:bg-gray-200">or continue with</p>
        <div className="flex gap-2">
          {PROVIDERS.map(([id, label]) => <a key={id} href={`/api/v1/auth/social/${id}`} className="btn-quiet flex-1 px-2">{label}</a>)}
        </div>
      </div>
    </main>
  );
}
