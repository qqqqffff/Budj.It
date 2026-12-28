import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { usePlaidLink } from 'react-plaid-link';
import { api, ApiError, type CategoryKey, type Connection, type Institution } from '../api';
import { MdWarningAmber } from 'react-icons/md';
import { RefreshButton } from '../components/RefreshButton';
import { TermsDialog, useTermsAcceptance } from '../components/Terms';
import { Badge, ConfirmModal, ErrorNote, Notice, PageSkeleton, Section, Updated, usePageTitle } from '../components/ui';
import { accountLabel, ago, dateOf } from '../format';
import { useMe } from '../me';
import { expectMore, useConnections } from '../updates';

/** One run of Plaid Link. */
interface LinkRun {
  token: string;
  /** Set when repairing or changing an existing connection. */
  connection_id?: string;
}
type LinkRequest = { kind: string } | { connection_id: string; choose_accounts: boolean };

// A run is saved because some banks send the browser away and back. In
// localStorage: on a phone the bank's app can open the return page in a new tab,
// which a run in sessionStorage would not reach. Other people may use this
// browser next, so it only counts for the same user, and not for long.
const SAVED = 'budjit.link';
const RUN_LASTS = 30 * 60_000;
const forget = () => localStorage.removeItem(SAVED);
const save = (run: LinkRun, username: string) => localStorage.setItem(SAVED, JSON.stringify({ run, username, at: Date.now() }));
function saved(username: string | undefined): LinkRun | null {
  try {
    const found = JSON.parse(localStorage.getItem(SAVED) ?? 'null');
    const age = Date.now() - found.at;
    if (username && found.username === username && age >= 0 && age < RUN_LASTS) return found.run;
  } catch {
    // Nothing saved, or not readable.
  }
  forget();
  return null;
}

function PlaidLink({ run, returned = false, onClose }: { run: LinkRun; returned?: boolean; onClose: (error?: unknown) => void }) {
  const queries = useQueryClient();
  const { mutate: finish } = useMutation({
    // Repairing keeps the same access token, so there is nothing to exchange.
    mutationFn: (public_token: string | null) => run.connection_id
      ? api(`/connections/${run.connection_id}/reconnected`, { method: 'POST' })
      : api('/connections', { method: 'POST', body: { public_token } }),
    onSuccess: async () => {
      await queries.invalidateQueries({ queryKey: ['connections'] }); // the rest follows (updates.ts)
      onClose();
    },
    onError: (err) => {
      // The session ended: keep the run for after signing in, which comes back to this page.
      if (!(err instanceof ApiError && err.code === 'signed_out')) onClose(err);
    },
  });
  const onSuccess = useCallback((public_token: string | null) => finish(public_token), [finish]);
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
  /** What to link once the terms are accepted; the dialog is open while set. */
  const [awaitingTerms, setAwaitingTerms] = useState<LinkRequest | null>(null);
  const acceptance = useTermsAcceptance();
  /** The connection that Plaid can't repair. */
  const [broken, setBroken] = useState<string | null>(null);
  const me = useMe();
  const { data, error, refetch, dataUpdatedAt } = useConnections();
  const start = useMutation({
    mutationFn: async (body: LinkRequest) => {
      const { link_token } = await api<{ link_token: string }>('/connections/link-token', { method: 'POST', body });
      return { token: link_token, connection_id: 'connection_id' in body ? body.connection_id : undefined };
    },
    onMutate: () => setLinkError(null),
    onSuccess: (next) => {
      save(next, me.data!.username);
      setRun(next);
    },
    onError: async (err, body) => {
      // The server decides: it also asks when the terms changed since this page loaded.
      if (err instanceof ApiError && err.code === 'terms_required') setAwaitingTerms(body);
      else if (err instanceof ApiError && err.code === 'relink_required' && 'connection_id' in body) {
        await queries.invalidateQueries({ queryKey: ['connections'] }); // it counts as revoked now
        setBroken(body.connection_id);
      }
      else setLinkError(err);
    },
  });
  /** Every way to link, repair or widen a connection goes through the terms first. */
  const link = (body: LinkRequest) => (acceptance.data && !acceptance.data.accepted_at ? setAwaitingTerms(body) : start.mutate(body));
  const closeTerms = useCallback(() => setAwaitingTerms(null), []);
  const remove = useMutation({
    mutationFn: (id: string) => api(`/connections/${id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      setRemoving(null);
      await queries.invalidateQueries({ queryKey: ['connections'] }); // the rest follows (updates.ts)
    },
  });
  const closeRemove = useCallback(() => {
    setRemoving(null);
    remove.reset();
  }, [remove.reset]);
  const close = useCallback((err?: unknown) => {
    forget();
    setRun(null);
    setLinkError(err ?? null);
  }, []);
  const refresh = async (id: string) => {
    try {
      await api(`/connections/${id}/refresh`, { method: 'POST' });
      expectMore(queries);
    } finally {
      await queries.invalidateQueries({ queryKey: ['connections'] });
    }
  };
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
            <button key={kind} disabled={busy} onClick={() => link({ kind })}
              className="cursor-pointer rounded-lg border border-gray-200 p-4 text-left transition-colors hover:border-blue-500 hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50">
              <span className="block text-sm font-semibold text-gray-900">+ {title}</span>
              <span className="mt-1 block text-xs text-gray-500">{text}</span>
            </button>
          ))}
        </div>
        <Coverage />
        <p className="border-t border-gray-100 px-5 py-3 text-xs text-gray-500">
          You sign in through Plaid. Budj.It never sees your bank password and can’t move money.{' '}
          <Link to="/terms" className="link">Terms and conditions</Link>
          {acceptance.data?.accepted_at && <> · Accepted {ago(acceptance.data.accepted_at)}</>}
        </p>
      </Section>

      {error && !data ? <ErrorNote error={error} retry={() => void refetch()} /> : !data ? <PageSkeleton /> : data.length === 0
        ? <p className="py-8 text-center text-sm text-gray-500">Nothing linked yet.</p>
        : data.map((c) => (
          <Section key={c.id} title={c.institution_name} aside={<Status connection={c} />}>
            <div className="space-y-4 p-5">
              {c.status === 'login_required' && <Notice>{c.institution_name} needs you to sign in again. Until then, Budj.It shows the last saved data.</Notice>}
              {c.status === 'pending_disconnect' && <Notice>This connection will expire soon. Sign in again to keep it working.</Notice>}
              {c.status === 'error' && !c.refreshing && <Notice>The last update failed. The saved data is unchanged. Refresh to try now, or Budj.It tries again when you next open it.</Notice>}
              {c.status === 'revoked' && broken !== c.id && (
                <Notice>
                  Permission for {c.institution_name} was withdrawn, at Plaid or at your bank. Nothing new is fetched
                  {c.erase_after && <>, and the saved data will be erased on {dateOf(c.erase_after)}</>}. Reconnect to keep it, or remove it now.
                </Notice>
              )}
              {broken === c.id && (
                <Notice>This connection can’t be repaired. Link {c.institution_name} again and choose the same accounts: the new connection replaces this one.</Notice>
              )}
              {c.notices.length > 0 && <p className="text-sm text-gray-600">Not provided by this institution: {c.notices.join(', ')}.</p>}
              <ul className="flex flex-wrap gap-2 empty:hidden">
                {c.accounts.map((a) => <li key={a.id}><Badge>{accountLabel(a)}</Badge></li>)}
              </ul>
              <div className="flex flex-wrap items-start gap-2">
                {broken === c.id
                  ? <button className="btn-primary" disabled={busy} onClick={() => link({ kind: kindOf(c) })}>Link again<Of bank={c} /></button>
                  : ['login_required', 'pending_disconnect', 'revoked'].includes(c.status) &&
                    <button className="btn-primary" disabled={busy} onClick={() => link({ connection_id: c.id, choose_accounts: false })}>{c.status === 'revoked' ? 'Reconnect' : 'Sign in again'}<Of bank={c} /></button>}
                {c.status !== 'login_required' && c.status !== 'revoked' &&
                  <div><RefreshButton refresh={() => refresh(c.id)} of={c.institution_name} cooldown={c.cooldown_seconds} since={dataUpdatedAt} updating={c.refreshing} /></div>}
                {c.status !== 'revoked' &&
                  <button className="btn-secondary" disabled={busy} onClick={() => link({ connection_id: c.id, choose_accounts: true })}>Choose accounts<Of bank={c} /></button>}
                <button className="btn-secondary !text-red-600" onClick={() => setRemoving(c)}>Remove<Of bank={c} /></button>
              </div>
            </div>
          </Section>
        ))}
      <p className="text-xs text-gray-500">
        Budj.It updates when you open it, at most once a day, and when you refresh.{' '}
        <Link to="/profile" className="link">Download or delete your data</Link>
      </p>
      {awaitingTerms && (
        <TermsDialog onClose={closeTerms} onAccepted={() => {
          setAwaitingTerms(null);
          start.mutate(awaitingTerms);
        }} />
      )}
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

/** Names the bank in a button for people who can't see which card it is in. */
const Of = ({ bank }: { bank: Connection }) => <span className="sr-only"> {bank.institution_name}</span>;

/** What to ask Plaid for when linking the same institution anew. */
function kindOf({ accounts }: Connection): string {
  const only = (category: CategoryKey) => accounts.length > 0 && accounts.every((a) => a.category === category);
  return only('installment') ? 'loan' : only('brokerage') ? 'brokerage' : 'bank';
}

function Status({ connection: c }: { connection: Connection }) {
  if (c.status === 'revoked') return <Badge tone="danger"><MdWarningAmber aria-hidden />Permission withdrawn</Badge>;
  if (c.status === 'login_required') return <Badge tone="danger"><MdWarningAmber aria-hidden />Sign-in needed</Badge>;
  if (c.status === 'pending_disconnect') return <><span role="status">{c.refreshing && 'Updating… '}</span><Badge tone="warning"><MdWarningAmber aria-hidden />Expiring soon</Badge></>;
  return <Updated at={c.refreshed_at} updating={c.refreshing} />;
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
  const me = useMe();
  const [run] = useState(() => saved(me.data?.username));
  const [error, setError] = useState<unknown>(null);
  const close = useCallback((err?: unknown) => {
    forget();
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
