import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { usePlaidLink } from 'react-plaid-link';
import { api, ApiError, type Connection, type Institution } from '../api';
import { MdWarningAmber } from 'react-icons/md';
import { Badge, ConfirmModal, ErrorNote, Notice, PageSkeleton, Section, usePageTitle } from '../components/ui';
import { accountLabel, ago } from '../format';

/** One run of Plaid Link. Saved because some banks send the browser away and back. */
interface LinkRun {
  token: string;
  /** Set when repairing or changing an existing connection. */
  connection_id?: string;
}
const SAVED = 'budjit.link';
const save = (run: LinkRun | null) => (run ? localStorage.setItem(SAVED, JSON.stringify(run)) : localStorage.removeItem(SAVED));
const saved = (): LinkRun | null => {
  try {
    return JSON.parse(localStorage.getItem(SAVED) ?? 'null');
  } catch {
    return null;
  }
};

function PlaidLink({ run, returned = false, onClose }: { run: LinkRun; returned?: boolean; onClose: (error?: unknown) => void }) {
  const queries = useQueryClient();
  const onSuccess = useCallback(async (public_token: string | null) => {
    try {
      // Repairing keeps the same access token, so there is nothing to exchange.
      if (run.connection_id) await api(`/connections/${run.connection_id}/reconnected`, { method: 'POST' });
      else await api('/connections', { method: 'POST', body: { public_token } });
      await queries.invalidateQueries();
      onClose();
    } catch (err) {
      onClose(err);
    }
  }, [run, queries, onClose]);
  const { open, ready, error } = usePlaidLink({
    token: run.token,
    onSuccess,
    onExit: () => onClose(),
    receivedRedirectUri: returned ? window.location.href : undefined,
  });
  useEffect(() => {
    if (ready) open();
  }, [ready, open]);
  useEffect(() => {
    if (error) onClose(new ApiError(0, 'Plaid could not be loaded. An ad or script blocker may be stopping it.', null));
  }, [error, onClose]);
  return null;
}

export function Connections() {
  usePageTitle('Banks');
  const queries = useQueryClient();
  const [run, setRun] = useState<LinkRun | null>(null);
  const [removing, setRemoving] = useState<Connection | null>(null);
  const [linkError, setLinkError] = useState<unknown>(null);
  const { data, error, refetch } = useQuery({
    queryKey: ['connections'],
    queryFn: async () => (await api<{ connections: Connection[] }>('/connections')).connections,
    refetchInterval: (q) => (q.state.data?.some((c) => !c.refreshed_at && c.status === 'ok') ? 3000 : false),
  });
  const start = useMutation({
    mutationFn: async (body: { kind: string } | { connection_id: string; choose_accounts: boolean }) => {
      const { link_token } = await api<{ link_token: string }>('/connections/link-token', { method: 'POST', body });
      return { token: link_token, connection_id: 'connection_id' in body ? body.connection_id : undefined };
    },
    onMutate: () => setLinkError(null),
    onSuccess: (next) => {
      save(next);
      setRun(next);
    },
    onError: setLinkError,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/connections/${id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setRemoving(null);
      await queries.invalidateQueries();
    },
  });
  const closeRemove = useCallback(() => {
    setRemoving(null);
    remove.reset();
  }, [remove.reset]);
  const close = useCallback((err?: unknown) => {
    save(null);
    setRun(null);
    setLinkError(err ?? null);
  }, []);
  const busy = start.isPending || run !== null;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <h1 className="page-title">Banks</h1>
      {run && <PlaidLink run={run} onClose={close} />}
      {linkError ? <ErrorNote error={linkError} /> : null}

      <Section title="Add a connection">
        <div className="grid gap-3 p-5 sm:grid-cols-3">
          {([
            ['bank', 'Bank or card', 'Checking, savings, credit cards and loans at a bank'],
            ['loan', 'Loan servicer', 'Student loans, mortgages and auto loans'],
            ['brokerage', 'Brokerage', 'Investment and retirement accounts'],
          ] as const).map(([kind, title, text]) => (
            <button key={kind} disabled={busy} onClick={() => start.mutate({ kind })}
              className="cursor-pointer rounded-lg border border-gray-200 p-4 text-left transition-colors hover:border-blue-500 hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50">
              <span className="block text-sm font-semibold text-gray-900">+ {title}</span>
              <span className="mt-1 block text-xs text-gray-500">{text}</span>
            </button>
          ))}
        </div>
        <Coverage />
        <p className="border-t border-gray-100 px-5 py-3 text-xs text-gray-500">
          You sign in through Plaid. Budj.It never sees your bank password and can’t move money.
        </p>
      </Section>

      {error && !data ? <ErrorNote error={error} retry={() => void refetch()} /> : !data ? <PageSkeleton /> : data.length === 0
        ? <p className="py-8 text-center text-sm text-gray-500">Nothing linked yet.</p>
        : data.map((c) => (
          <Section key={c.id} title={c.institution_name} aside={<Status connection={c} />}>
            <div className="space-y-4 p-5">
              {c.status === 'login_required' && <Notice>{c.institution_name} needs you to sign in again. Until then, Budj.It shows the last saved data.</Notice>}
              {c.status === 'pending_disconnect' && <Notice>This connection will expire soon. Sign in again to keep it working.</Notice>}
              {c.status === 'error' && <Notice>The last update failed. Budj.It will try again automatically.</Notice>}
              {c.notices.length > 0 && <p className="text-sm text-gray-600">Not provided by this institution: {c.notices.join(', ')}.</p>}
              <ul className="flex flex-wrap gap-2 empty:hidden">
                {c.accounts.map((a) => <li key={a.id}><Badge>{accountLabel(a)}</Badge></li>)}
              </ul>
              <div className="flex flex-wrap gap-2">
                {c.status !== 'ok' && c.status !== 'error' &&
                  <button className="btn-primary" disabled={busy} onClick={() => start.mutate({ connection_id: c.id, choose_accounts: false })}>Sign in again</button>}
                <button className="btn-secondary" disabled={busy} onClick={() => start.mutate({ connection_id: c.id, choose_accounts: true })}>Choose accounts</button>
                <button className="btn-secondary !text-red-600" onClick={() => setRemoving(c)}>Remove</button>
              </div>
            </div>
          </Section>
        ))}
      {removing && (
        <ConfirmModal title={`Remove ${removing.institution_name}?`} action="Remove" pendingAction="Removing…"
          pending={remove.isPending} error={remove.error} onConfirm={() => remove.mutate(removing.id)} onClose={closeRemove}>
          Budj.It stops updating from {removing.institution_name} and deletes its accounts, balances and transactions here.
          Nothing changes at the bank, and you can link it again later.
        </ConfirmModal>
      )}
    </div>
  );
}

function Status({ connection: c }: { connection: Connection }) {
  if (c.status === 'login_required') return <Badge tone="danger"><MdWarningAmber aria-hidden />Sign-in needed</Badge>;
  if (c.status === 'pending_disconnect') return <Badge tone="warning"><MdWarningAmber aria-hidden />Expiring soon</Badge>;
  if (!c.refreshed_at) return <>Loading…</>;
  return <>Updated {ago(c.refreshed_at)}</>;
}

/** Looks an institution up before linking: not every servicer shares loan details. */
function Coverage() {
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const { data, error, isFetching } = useQuery({
    queryKey: ['institutions', query],
    queryFn: async () => (await api<{ institutions: Institution[] }>(`/connections/institutions?q=${encodeURIComponent(query)}`)).institutions,
    enabled: query.length >= 2,
    staleTime: Infinity,
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setQuery(text.trim());
  };
  return (
    <div className="border-t border-gray-100 p-5">
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <label className="label min-w-48 flex-1">
          Check what an institution supports
          <input className="input font-normal" placeholder="e.g. MOHELA" value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <button className="btn-secondary" disabled={text.trim().length < 2 || isFetching}>{isFetching ? 'Checking…' : 'Check'}</button>
      </form>
      {error && <div className="mt-3"><ErrorNote error={error} /></div>}
      {data && (data.length === 0
        ? <p className="mt-3 text-sm text-gray-600">Plaid has no institution matching “{query}”.</p>
        : <ul className="mt-3 divide-y divide-gray-100 text-sm">{data.map((i) => (
          <li key={i.id} className="flex flex-wrap justify-between gap-x-4 py-2">
            <span className="font-medium text-gray-900">{i.name}</span>
            <span className="text-gray-600">{[i.transactions && 'Transactions', i.liabilities && 'Loan and card details', i.investments && 'Investments'].filter(Boolean).join(' · ') || 'Balances only'}</span>
          </li>))}
        </ul>)}
    </div>
  );
}

/** Where a bank's own site returns to (Plaid's redirect_uri); resumes the saved run. */
export function PlaidReturn() {
  const navigate = useNavigate();
  const [run] = useState(saved);
  const [error, setError] = useState<unknown>(null);
  const close = useCallback((err?: unknown) => {
    save(null);
    if (err) setError(err);
    else void navigate({ to: '/connections' });
  }, [navigate]);
  if (!run || error) {
    return (
      <div className="mx-auto max-w-lg space-y-4 py-10">
        <ErrorNote error={error ?? new ApiError(0, 'That bank sign-in has expired. Please start again.', null)} />
        <button className="btn-primary" onClick={() => void navigate({ to: '/connections' })}>Back to Banks</button>
      </div>
    );
  }
  return (
    <>
      <p role="status" className="py-16 text-center text-sm text-gray-500">Finishing with your bank…</p>
      <PlaidLink run={run} returned onClose={close} />
    </>
  );
}
