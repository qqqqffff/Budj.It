import { type ReactNode, type RefObject, useEffect, useId, useRef } from 'react';
import { MdCheckCircle, MdErrorOutline, MdInfoOutline, MdWarningAmber } from 'react-icons/md';
import { ApiError } from '../api';
import { ago } from '../format';

/** Tab title in the platform's `<Page> · <App>` form (§6.2). Never put account data in it. */
export function usePageTitle(page: string) {
  useEffect(() => {
    document.title = `${page} · Budj.It`;
  }, [page]);
}

/** A placeholder block for the skeleton screens shown while a page loads (§3 Loading). */
export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`rounded-lg bg-gray-100 motion-safe:animate-pulse ${className}`} aria-hidden />;
}

/** The loading state of a whole page, shaped like the page it stands in for. */
export function PageSkeleton({ layout = 'cards', label = 'Loading…' }: { layout?: 'overview' | 'detail' | 'cards'; label?: string }) {
  return (
    <div role="status" className="space-y-6">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-7 w-48" />
      {layout === 'overview' && (
        <div className="flex flex-wrap gap-8"><Skeleton className="h-10 w-40" /><Skeleton className="h-10 w-28" /><Skeleton className="h-10 w-28" /></div>
      )}
      {layout === 'detail' && <Skeleton className="h-20 w-full rounded-xl" />}
      <div className={`grid gap-6 ${layout === 'overview' ? 'lg:grid-cols-2' : ''}`}>
        <Skeleton className="h-48 rounded-xl" />
        <Skeleton className="h-48 rounded-xl" />
      </div>
    </div>
  );
}

type Tone = 'info' | 'warning' | 'danger' | 'success';
const BANNER: Record<Tone, { className: string; icon: ReactNode }> = {
  info: { className: 'border-blue-200 bg-blue-50 text-blue-700', icon: <MdInfoOutline /> },
  warning: { className: 'border-amber-200 bg-amber-50 text-amber-700', icon: <MdWarningAmber /> },
  danger: { className: 'border-red-200 bg-red-50 text-red-700', icon: <MdErrorOutline /> },
  success: { className: 'border-green-200 bg-green-50 text-green-700', icon: <MdCheckCircle /> },
};

/** A page-level state: rounded-lg border, -50 background and -700 text, with an icon (§3 Toasts / notices). */
export function Banner({ tone = 'warning', children }: { tone?: Tone; children: ReactNode }) {
  const { className, icon } = BANNER[tone];
  return (
    <div role={tone === 'danger' ? 'alert' : undefined} className={`flex gap-2 rounded-lg border px-4 py-3 text-sm ${className}`}>
      <span className="mt-0.5 shrink-0 text-base" aria-hidden>{icon}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export const Notice = ({ children }: { children: ReactNode }) => <Banner tone="warning">{children}</Banner>;

export function ErrorNote({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <Banner tone="danger">
      {error instanceof ApiError ? error.message : 'Something went wrong.'}
      {error instanceof ApiError && error.retryAfter !== null && ` You can try again in ${Math.ceil(error.retryAfter / 60)} min.`}
      {retry && <button onClick={retry} className="ml-3 cursor-pointer font-medium underline">Try again</button>}
    </Banner>
  );
}

const BADGE = {
  neutral: 'bg-gray-100 text-gray-700',
  danger: 'bg-red-50 text-red-700',
  warning: 'bg-amber-50 text-amber-700',
  success: 'bg-green-50 text-green-700',
};

/** §3 Badge / chip. Semantic tones always come with an icon or words, never color alone. */
export function Badge({ tone = 'neutral', children }: { tone?: keyof typeof BADGE; children: ReactNode }) {
  return <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ${BADGE[tone]}`}>{children}</span>;
}

/** With an `id` the section can be linked to and given focus. */
export function Section({ id, title, aside, children }: { id?: string; title: string; aside?: ReactNode; children: ReactNode }) {
  const heading = useId();
  return (
    <section id={id} tabIndex={id ? -1 : undefined} aria-labelledby={heading} className="card scroll-mt-20">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-gray-100 px-5 py-4">
        <h2 id={heading} className="text-base font-semibold text-gray-900">{title}</h2>
        {aside && <div className="text-sm text-gray-500">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

/** How old the data is, or that newer data is on its way. */
export function Updated({ at, updating }: { at: string | null; updating: boolean }) {
  return (
    <>
      <span role="status">{updating && 'Updating…'}</span>
      {!updating && (at ? `Updated ${ago(at)}` : 'No data yet')}
    </>
  );
}

export function Fact({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className="amount mt-0.5 text-sm">{children}</dd>
      {note && <dd className="text-xs text-gray-500">{note}</dd>}
    </div>
  );
}

/** What every modal needs: Esc closes it, Tab stays inside, and focus and scrolling return to the page after it. */
export function useDialog(dialog: RefObject<HTMLElement | null>, onClose: () => void, start: RefObject<HTMLElement | null> = dialog) {
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    start.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      opener?.focus();
    };
  }, [start]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key !== 'Tab' || !dialog.current) return;
      const stops = [...dialog.current.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), [tabindex="0"]')];
      const [first, last] = [stops[0], stops.at(-1)];
      const at = document.activeElement;
      if (!first || !dialog.current.contains(at)) {
        e.preventDefault();
        (first ?? dialog.current).focus();
      } else if (e.shiftKey && (at === first || at === dialog.current)) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [dialog, onClose]);
}

/**
 * Confirms a destructive action in a modal that names the object (§5). The
 * safe choice has focus; Esc and the scrim cancel, until the action has started.
 */
export function ConfirmModal({ title, children, action, pendingAction = 'Working…', pending = false, error, onConfirm, onClose }: {
  title: string;
  children: ReactNode;
  /** The destructive button's label, e.g. "Remove", and while it runs, e.g. "Removing…". */
  action: string;
  pendingAction?: string;
  pending?: boolean;
  error?: unknown;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const heading = useId();
  const text = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const safe = useRef<HTMLButtonElement>(null);
  const cancel = () => {
    if (!pending) onClose();
  };
  useDialog(dialog, cancel, safe);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => e.target === e.currentTarget && cancel()}>
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={heading} aria-describedby={text}
        className="max-h-full w-full max-w-md overflow-y-auto rounded-xl bg-white p-6 shadow-xl outline-none">
        <h2 id={heading} className="text-base font-semibold text-gray-900">{title}</h2>
        <div id={text} className="mt-2 text-sm text-gray-600">{children}</div>
        {error ? <div className="mt-4"><ErrorNote error={error} /></div> : null}
        <div className="mt-6 flex justify-end gap-2">
          <button ref={safe} className="btn-secondary" disabled={pending} onClick={cancel}>Cancel</button>
          <button className="btn-danger" disabled={pending} onClick={onConfirm}>{pending ? pendingAction : action}</button>
        </div>
      </div>
    </div>
  );
}
