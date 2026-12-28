// Anyone without a Budj.It session signs in on Apollo SFS's login page and is
// sent back here (auth_handoff.md). The server's /auth/start decides where
// to go: Apollo's page, or Budj.It's own form when the handoff is off.

const RECENT = 'budjit.signin';

/** This page is on its way out, or is ending its session: "signed out" answers are no news. */
let leaving = false;
export const isLeaving = () => leaving;
// Back to a page the browser kept in memory: load it again instead of showing old data.
window.addEventListener('pageshow', (e) => {
  if (e.persisted) window.location.reload();
});

/** Leaves for sign-in, to come back to `next` (this page by default). */
export function signIn(next = window.location.pathname + window.location.search) {
  // Several requests can find out at once.
  if (leaving) return;
  leaving = true;
  // A browser that refuses Budj.It's cookie would come back signed out every
  // time and bounce through Apollo forever: stop after two quick tries.
  const now = Date.now();
  let recent: number[] = [];
  try {
    recent = (JSON.parse(sessionStorage.getItem(RECENT) ?? '[]') as number[]).filter((t) => now - t < 60_000);
  } catch {
    // Unreadable: start counting again.
  }
  if (recent.length >= 2) {
    sessionStorage.removeItem(RECENT);
    window.location.assign('/login?error=cookies');
    return;
  }
  sessionStorage.setItem(RECENT, JSON.stringify([...recent, now]));
  window.location.assign(startUrl(next));
}

/** A session that works is not part of a loop, however soon it ends. */
export const signedIn = () => sessionStorage.removeItem(RECENT);

export const startUrl = (next = '/') => `/api/v1/auth/start?${new URLSearchParams({ next })}`;

/** Runs a request that ends the session, without treating its effect on others as a reason to sign in. */
export async function endingSession<T>(request: () => Promise<T>): Promise<T> {
  leaving = true;
  try {
    return await request();
  } catch (err) {
    leaving = false;
    throw err;
  }
}

/**
 * Shows the signed-out page. A full load, so no balance stays in memory, and
 * without what this browser saved: the server asks for that too
 * (Clear-Site-Data), but not every browser listens.
 */
export function leave(why: { signed_out: 'true' } | { error: 'signout' } | { erased: 'done' | 'plaid_open' }) {
  leaving = true;
  localStorage.clear();
  sessionStorage.clear();
  window.location.replace(`/login?${new URLSearchParams(why)}`);
}
