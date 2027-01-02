import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { MdCheckCircle, MdWarningAmber } from 'react-icons/md';
import { api, ApiError, type Environment, type Me } from '../api';
import { useTermsAcceptance } from '../components/Terms';
import { Badge, Banner, ConfirmModal, ErrorNote, PageSkeleton, Section, Skeleton, Updated, usePageTitle } from '../components/ui';
import { ACCOUNT_URL } from '../config/apps';
import { dateOf, fullDay } from '../format';
import { useMe } from '../me';
import { endingSession, leave } from '../signin';
import { useConnections } from '../updates';

/** Budj.It's own settings. The account itself lives in Apollo SFS (app_design_guidelines.md §6.3). */
export function Profile() {
  usePageTitle('Profile');
  const { data: me } = useMe();
  const hash = useLocation({ select: (l) => l.hash });
  useEffect(() => {
    if (hash === 'mfa') document.getElementById('mfa')?.focus(); // which scrolls to it too
  }, [hash]);
  if (!me) return <PageSkeleton />;
  // Until then the server answers nothing but who this is, and signing out.
  const blocked = me.mfa.state === 'setup_required';

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <h1 className="page-title">Profile</h1>
      <Section title="Account">
        <div className="flex flex-wrap items-center justify-between gap-3 p-5">
          <div>
            <p className="text-sm font-medium text-gray-900">{me.username}</p>
            <p className="mt-0.5 text-sm text-gray-600">Budj.It uses your Apollo SFS account.</p>
          </div>
          <a href={ACCOUNT_URL} className="btn-secondary">Change name or password</a>
        </div>
      </Section>
      <Mfa mfa={me.mfa} />
      {!blocked && me.plaid_env && me.environments.length > 0 && <Environments current={me.plaid_env} choices={me.environments} />}
      {!blocked && <Banks />}
      {!blocked && <TermsStatus />}
      {!blocked && <YourData />}
      <Sessions />
    </div>
  );
}

function Mfa({ mfa }: { mfa: Me['mfa'] }) {
  const setup = mfa.setup_url ?? ACCOUNT_URL;
  const only = 'Codes sent by email do not count.';
  return (
    <Section id="mfa" title="Multi-factor sign-in" aside={
      mfa.state === 'ok' ? <Badge tone="success"><MdCheckCircle aria-hidden />On</Badge>
        : mfa.state === 'off' ? <Badge>Not required yet</Badge>
        : <Badge tone="warning"><MdWarningAmber aria-hidden />Not set up</Badge>
    }>
      <div className="space-y-4 p-5 text-sm text-gray-600">
        {mfa.state === 'off' ? <p>Budj.It will soon ask for a second step at sign-in: an authenticator app or a passkey. You can already set one up in Apollo SFS. {only}</p>
          : mfa.state === 'ok' ? <p>Apollo SFS confirmed your authenticator app or passkey when you signed in. {only}</p>
          : <>
            <Banner>Budj.It shows your bank data, so it opens only after a second step at sign-in. Set that up in Apollo SFS to continue.</Banner>
            <p>Use an authenticator app or a passkey (fingerprint, face, PIN or security key). {only}</p>
          </>}
        {(mfa.state === 'ok' || mfa.state === 'off') && <a href={setup} className="link inline-block">Manage in Apollo SFS</a>}
        {mfa.state === 'setup_required' && <a href={setup} className="btn-primary">Set up in Apollo SFS</a>}
      </div>
    </Section>
  );
}

const ENVIRONMENT_NAMES: Record<Environment, [string, string]> = {
  sandbox: ['Sandbox', 'Plaid’s test banks. No real accounts.'],
  production: ['Production', 'Real banks and real balances.'],
};

/** For administrators. Only this session changes, and nothing is copied. */
function Environments({ current, choices }: { current: Environment; choices: Environment[] }) {
  const change = useMutation({
    mutationFn: (environment: Environment) => api('/auth/environment', { method: 'PUT', body: { environment } }),
    // A full load, so that nothing of the other environment stays on screen.
    onSuccess: () => window.location.reload(),
  });
  const pending = change.isPending || change.isSuccess;
  return (
    <Section title="Plaid environment" aside={<Badge>Admin</Badge>}>
      <div className="space-y-4 p-5 text-sm text-gray-600">
        <p>Switches this session only, until you sign in again. Each environment has its own banks, budgets and goals.</p>
        {change.error ? <ErrorNote error={change.error} /> : null}
        <fieldset disabled={pending} className="grid gap-2 sm:grid-cols-2">
          <legend className="sr-only">Plaid environment</legend>
          {choices.map((e) => (
            <label key={e} className={`flex cursor-pointer gap-3 rounded-lg border p-3 ${e === current ? 'border-blue-600 bg-blue-50' : 'border-gray-300'}`}>
              <input type="radio" name="environment" className="mt-0.5" checked={e === (pending ? change.variables : current)} onChange={() => change.mutate(e)} />
              <span><span className="block font-medium text-gray-900">{ENVIRONMENT_NAMES[e][0]}</span>{ENVIRONMENT_NAMES[e][1]}</span>
            </label>
          ))}
        </fieldset>
      </div>
    </Section>
  );
}

function Banks() {
  const { data, error, refetch } = useConnections();
  return (
    <Section title="Linked banks" aside={<Link to="/connections" className="link">Manage in Banks</Link>}>
      {error && !data ? <div className="p-5"><ErrorNote error={error} retry={() => void refetch()} /></div>
        : !data ? <div className="p-5"><Skeleton className="h-10 w-full" /></div>
        : data.length === 0 ? <p className="px-5 py-8 text-center text-sm text-gray-500">Nothing linked yet.</p>
        : <ul className="divide-y divide-gray-100">{data.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-3">
            <span className="text-sm font-medium text-gray-900">{c.institution_name}</span>
            <span className="text-xs text-gray-500">{c.status === 'revoked' ? 'Permission withdrawn' : c.status === 'login_required' ? 'Sign-in needed' : <Updated at={c.refreshed_at} updating={c.refreshing} />}</span>
          </li>))}
        </ul>}
    </Section>
  );
}

function TermsStatus() {
  const { data, error, refetch } = useTermsAcceptance();
  return (
    <Section title="Terms" aside={<Link to="/terms" className="link">Read the terms</Link>}>
      <div className="p-5 text-sm text-gray-600">
        {data ? <p>
          Version of {fullDay(data.version)}. {data.accepted_at ? `You accepted it on ${dateOf(data.accepted_at)}.` : 'You have not accepted it. Budj.It asks before you link a bank.'}
        </p>
          : error ? <ErrorNote error={error} retry={() => void refetch()} />
          : <Skeleton className="h-5 w-64 max-w-full" />}
      </div>
    </Section>
  );
}

function YourData() {
  const queries = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const download = useMutation({
    // Fetched here rather than by a link, so a refusal shows up on this page.
    mutationFn: () => api<unknown>('/me/export'),
    onSuccess: (data) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'budjit-export.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000); // some browsers start late
    },
  });
  const erase = useMutation({
    mutationFn: () => endingSession(() => api<{ plaid_access_ended: boolean }>('/me', { method: 'DELETE' })),
    onSuccess: ({ plaid_access_ended }) => leave({ erased: plaid_access_ended ? 'done' : 'plaid_open' }),
    // Banks that were released before the failure are already gone.
    onError: () => void queries.invalidateQueries(),
  });
  const { reset } = erase;
  const close = useCallback(() => {
    setConfirming(false);
    reset();
  }, [reset]);
  const failure = erase.error instanceof ApiError && erase.error.status === 424
    ? new ApiError(424, 'One of your banks could not be disconnected, so this is not finished. What is left is unchanged. Please try again.', null)
    : erase.error;

  return (
    <Section title="Your data">
      <div className="space-y-4 p-5 text-sm text-gray-600">
        <p>
          Budj.It deletes bank records once they are more than one year old. If you do not open it for a year, it ends its
          access to your banks and deletes all your data.
        </p>
        {download.error ? <ErrorNote error={download.error} /> : null}
        <div>
          <div className="flex flex-wrap gap-2">
            <button className="btn-secondary" disabled={download.isPending} onClick={() => download.mutate()}>{download.isPending ? 'Preparing…' : 'Download my data'}</button>
            <button className="btn-secondary !text-red-600" onClick={() => setConfirming(true)}>Delete all my data</button>
          </div>
          <p role="status" className="mt-3 text-xs text-gray-500 empty:mt-0">{download.isSuccess && 'Downloaded budjit-export.json. It holds your financial data, so keep it somewhere safe.'}</p>
        </div>
      </div>
      {confirming && (
        <ConfirmModal title="Delete all your Budj.It data?" action="Delete everything" pendingAction="Deleting…"
          pending={erase.isPending} error={failure} onConfirm={() => erase.mutate()} onClose={close}>
          <p>This cannot be undone. It deletes:</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>your linked banks, and Budj.It’s access to them</li>
            <li>accounts, balances, transactions, loan and card details, and holdings</li>
            <li>budgets and goals</li>
            <li>your acceptance of the terms, and your sign-ins on every device</li>
          </ul>
          <p className="mt-3">Your Apollo SFS account stays. A security record of actions such as signing in stays for one year, and encrypted backups can hold the data for about 30 days.</p>
        </ConfirmModal>
      )}
    </Section>
  );
}

function Sessions() {
  const signOut = useMutation({
    mutationFn: () => endingSession(() => api('/auth/logout-everywhere', { method: 'POST' })),
    onSuccess: () => leave({ signed_out: 'true' }),
  });
  return (
    <Section title="Sign-ins">
      <div className="space-y-4 p-5 text-sm text-gray-600">
        <p>Ends your Budj.It sign-ins on every device, including this one. Your Apollo SFS sign-in is not affected.</p>
        {signOut.error ? <ErrorNote error={signOut.error} /> : null}
        <button className="btn-secondary" disabled={signOut.isPending} onClick={() => signOut.mutate()}>{signOut.isPending ? 'Signing out…' : 'Sign out everywhere'}</button>
      </div>
    </Section>
  );
}
