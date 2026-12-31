import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { MdClose } from 'react-icons/md';
import { api, ApiError, type TermsAcceptance, type TermsDocument, type TermsSection } from '../api';
import { fullDay } from '../format';
import { ErrorNote, Skeleton, useDialog } from './ui';

/** The server holds the only copy of the terms (server/src/terms.ts). */
export const useTerms = () => useQuery({ queryKey: ['terms'], queryFn: () => api<TermsDocument>('/terms') });

export const useTermsAcceptance = () =>
  useQuery({ queryKey: ['terms-acceptance'], queryFn: () => api<TermsAcceptance>('/terms/acceptance') });

function Sections({ sections, heading: Heading }: { sections: TermsSection[]; heading: 'h3' | 'h4' }) {
  return sections.map((s) => (
    <section key={s.title} className="space-y-2">
      <Heading className="font-semibold text-gray-900">{s.title}</Heading>
      {s.paragraphs?.map((p) => <p key={p}>{p}</p>)}
      {s.bullets && <ul className="list-disc space-y-1 pl-5">{s.bullets.map((b) => <li key={b}>{b}</li>)}</ul>}
    </section>
  ));
}

/** The terms with the documents that belong to them, shared by the dialog and the /terms page. */
export function TermsText({ terms }: { terms: TermsDocument }) {
  return (
    <div className="space-y-5 text-sm leading-relaxed text-gray-700">
      <p className="text-xs text-gray-500">{terms.operator} · Effective {fullDay(terms.version)}</p>
      <p>{terms.intro}</p>
      <Sections sections={terms.sections} heading="h3" />
      {terms.documents.map((d) => (
        <article key={d.title} className="space-y-5 border-t border-gray-200 pt-5">
          <h3 className="text-base font-semibold text-gray-900">{d.title}</h3>
          <p>{d.intro}</p>
          <Sections sections={d.sections} heading="h4" />
        </article>
      ))}
      <ul className="flex flex-wrap gap-x-4 gap-y-1">
        {terms.links.map((l) => <li key={l.url}><a className="link" href={l.url} target="_blank" rel="noreferrer">{l.label}</a></li>)}
      </ul>
    </div>
  );
}

/** Asks for agreement before a bank is linked. Closing it any other way agrees to nothing. */
export function TermsDialog({ onAccepted, onClose }: { onAccepted: () => void; onClose: () => void }) {
  const queries = useQueryClient();
  const heading = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const [agreed, setAgreed] = useState(false);
  const { data: terms, error, refetch } = useTerms();
  const accept = useMutation({
    mutationFn: (version: string) => api<TermsAcceptance>('/terms/acceptance', { method: 'POST', body: { version } }),
    onSuccess: (acceptance) => {
      queries.setQueryData(['terms-acceptance'], acceptance);
      onAccepted();
    },
    onError: (err) => {
      // The text changed while this was open: show the new one, unticked.
      if (err instanceof ApiError && err.code === 'terms_changed') {
        setAgreed(false);
        void refetch();
      }
    },
  });

  useDialog(dialog, onClose);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={heading}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl bg-white shadow-xl outline-none">
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-gray-200 px-6 py-4">
          <div>
            <h2 id={heading} className="text-base font-semibold text-gray-900">{terms?.title ?? 'Terms and conditions'}</h2>
            <p className="text-xs text-gray-500">Please read and accept these before linking an account.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="cursor-pointer text-gray-500 hover:text-gray-900"><MdClose className="text-xl" /></button>
        </header>
        <div tabIndex={0} role="region" aria-label="Terms text" className="min-h-0 overflow-y-auto px-6 py-5">
          {terms ? <TermsText terms={terms} />
            : error ? <ErrorNote error={error} retry={() => void refetch()} />
            : <div role="status"><span className="sr-only">Loading…</span><Skeleton className="h-64 w-full" /></div>}
        </div>
        <footer className="shrink-0 space-y-4 border-t border-gray-200 px-6 py-4">
          {accept.error ? <ErrorNote error={accept.error} /> : null}
          {terms && (
            <label className="flex cursor-pointer items-start gap-3 text-sm text-gray-700">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} className="mt-0.5 size-4 shrink-0 accent-blue-600" />
              {terms.consent}
            </label>
          )}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={onClose}>Cancel</button>
            <button className="btn-primary" disabled={!terms || !agreed || accept.isPending} onClick={() => terms && accept.mutate(terms.version)}>
              {accept.isPending ? 'Saving…' : 'Agree and continue'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
