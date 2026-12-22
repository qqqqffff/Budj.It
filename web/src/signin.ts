// Anyone without a Budj.It session signs in on Apollo SFS's login page and is
// sent back here (auth_handoff.md). The server's /auth/start decides where
// to go: Apollo's page, or Budj.It's own form when the handoff is off.

const RECENT = 'budjit.signin';

/** Leaves for sign-in, to come back to `next` (this page by default). */
export function signIn(next = window.location.pathname + window.location.search) {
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

export const startUrl = (next = '/') => `/api/v1/auth/start?${new URLSearchParams({ next })}`;
