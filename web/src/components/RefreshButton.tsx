import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiError } from '../api';

/** The server enforces the 5 minutes; this only counts down what it reported. */
export function RefreshButton({ refresh, of, cooldown, since, updating }: {
  refresh: () => Promise<unknown>;
  /** What is refreshed, for people who can't see which card the button is in. */
  of: string;
  /** Seconds left when the server answered, at `since`. */
  cooldown: number;
  since: number;
  /** New data is already on its way. */
  updating: boolean;
}) {
  const [now, setNow] = useState(Date.now());
  const [blockedUntil, setBlockedUntil] = useState(0);
  const run = useMutation({
    mutationFn: refresh,
    onError: (err) => {
      if (err instanceof ApiError && err.retryAfter) setBlockedUntil(Date.now() + err.retryAfter * 1000);
    },
    onSettled: () => setNow(Date.now()),
  });
  const left = Math.max(0, Math.ceil((Math.max(since + cooldown * 1000, blockedUntil) - now) / 1000));
  useEffect(() => {
    if (left === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [left === 0]);
  useEffect(() => setNow(Date.now()), [since]);

  return (
    <>
      <button className="btn-secondary tabular-nums" disabled={run.isPending || updating || left > 0} onClick={() => run.mutate()}>
        {run.isPending ? 'Refreshing…' : left > 0 ? `Refresh in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Refresh'}
        <span className="sr-only"> {of}</span>
      </button>
      {run.error && !(run.error instanceof ApiError && run.error.status === 429) &&
        <p role="alert" className="mt-1 max-w-56 text-xs text-red-700">{(run.error as Error).message}</p>}
    </>
  );
}
