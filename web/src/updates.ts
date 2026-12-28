// When Budj.It fetches from banks (on a visit), and how the page finds out that
// new data arrived.
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { api, type Connection, inBackground } from './api';

const CONNECTIONS = ['connections'];

export const useConnections = () =>
  useQuery({ queryKey: CONNECTIONS, queryFn: async () => (await api<{ connections: Connection[] }>('/connections')).connections });

const refreshing = (connections: Connection[] | undefined) => connections?.some((c) => c.refreshing) ?? false;

/** Whether new data is on its way: from any bank, or from one. */
export const useUpdating = (connectionId?: string): boolean =>
  refreshing(useConnections().data?.filter((c) => !connectionId || c.id === connectionId));

/** Fetches again whatever is shown that came from a bank. */
const refreshShown = (queries: QueryClient) => inBackground(() => queries.invalidateQueries({
  predicate: ({ queryKey }) => ['overview', 'accounts', 'account', 'transactions', 'payoff'].includes(String(queryKey[0])),
}));

const lookAgain = (queries: QueryClient) =>
  inBackground(() => queries.refetchQueries({ queryKey: CONNECTIONS, type: 'active' }));

/** After a refresh someone asked for, the bank's newest transactions follow within a minute, if at all. */
export function expectMore(queries: QueryClient) {
  for (const seconds of [10, 45]) setTimeout(() => void lookAgain(queries), seconds * 1000);
}

const VISIT_EVERY = 10 * 60_000;
const POLL_FOR = 10 * 60_000;
/** Of this page load. */
let lastVisit = 0;

/**
 * Tells the server that someone opened Budj.It, which is what lets it fetch from
 * their banks, and shows the result once it is there. Part of every signed-in
 * page, but only once the server lets the user in.
 */
export function BankUpdates() {
  const queries = useQueryClient();
  const pathname = useLocation({ select: (l) => l.pathname });
  const { data } = useConnections();
  const updating = refreshing(data);

  const { mutate: visit } = useMutation({
    mutationFn: () => api<{ refreshing: number }>('/visits', { method: 'POST' }),
    onSuccess: async (started) => {
      if (started.refreshing === 0) return;
      await queries.invalidateQueries({ queryKey: CONNECTIONS });
      // Usually still running; if not, what is shown may be from before it.
      if (!refreshing(queries.getQueryData(CONNECTIONS))) void refreshShown(queries);
    },
    onError: () => { lastVisit = 0; }, // the next page tries again
  });
  useEffect(() => {
    // On opening and on moving around, and when someone returns to an old tab. Never on a timer.
    const seen = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastVisit < VISIT_EVERY) return;
      lastVisit = Date.now();
      visit();
    };
    seen();
    document.addEventListener('visibilitychange', seen);
    return () => document.removeEventListener('visibilitychange', seen);
  }, [visit, pathname]);

  // Every finished fetch, link and removal changes this, whoever noticed it.
  const state = data && JSON.stringify(data.map((c) => [c.id, c.status, c.refreshed_at]));
  const shown = useRef<string>(undefined);
  useEffect(() => {
    if (shown.current !== undefined && state !== undefined && state !== shown.current) void refreshShown(queries);
    shown.current = state;
  }, [queries, state]);

  useEffect(() => {
    if (!updating) return;
    const started = Date.now();
    let timer = 0;
    const next = () => {
      const age = Date.now() - started;
      if (age < POLL_FOR) timer = window.setTimeout(look, age < 60_000 ? 3000 : 15_000);
      // Give up until the next page, and stop saying it is coming.
      else queries.setQueryData<Connection[]>(CONNECTIONS, (old) => old?.map((c) => ({ ...c, refreshing: false })), { updatedAt: queries.getQueryState(CONNECTIONS)?.dataUpdatedAt });
    };
    const look = async () => {
      timer = 0;
      if (document.visibilityState === 'visible') await lookAgain(queries);
      if (!stopped) next();
    };
    let stopped = false;
    next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [queries, updating, pathname]);

  return null;
}
