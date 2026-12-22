import { type ReactNode, useEffect, useId, useRef } from 'react';
import { MdCheckCircle, MdErrorOutline, MdInfoOutline, MdWarningAmber } from 'react-icons/md';
import { ApiError } from '../api';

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

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-gray-100 px-5 py-4">
        <h2 className="text-base font-semibold text-gray-900">{title}</h2>
        {aside && <div className="text-sm text-gray-500">{aside}</div>}
      </header>
      {children}
    </section>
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

/**
 * Confirms a destructive action in a modal that names the object (§5). The
 * safe choice has focus; Esc and the scrim cancel.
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
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    cancel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      opener?.focus();
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby={heading} className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl">
        <h2 id={heading} className="text-base font-semibold text-gray-900">{title}</h2>
        <div className="mt-2 text-sm text-gray-600">{children}</div>
        {error ? <div className="mt-4"><ErrorNote error={error} /></div> : null}
        <div className="mt-6 flex justify-end gap-2">
          <button ref={cancel} className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-danger" disabled={pending} onClick={onConfirm}>{pending ? pendingAction : action}</button>
        </div>
      </div>
    </div>
  );
}
