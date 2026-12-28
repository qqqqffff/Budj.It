import { Link } from '@tanstack/react-router';
import { TermsText, useTerms } from '../components/Terms';
import { ErrorNote, PageSkeleton, usePageTitle } from '../components/ui';

/** Public, so the terms can be read without an account. */
export function Terms() {
  usePageTitle('Terms');
  const { data, error, refetch } = useTerms();
  return (
    <main className="mx-auto max-w-2xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
      <Link to="/" className="link text-sm">← Budj.It</Link>
      {data ? (
        <>
          <h1 className="page-title">{data.title}</h1>
          <TermsText terms={data} />
        </>
      ) : error ? <ErrorNote error={error} retry={() => void refetch()} /> : <PageSkeleton layout="detail" />}
    </main>
  );
}
