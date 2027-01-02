import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { safeNext } from '../src/routes/auth.js';
import { ALICE, APOLLO_LOGIN, type Harness, ORIGIN, skip, startHarness } from './harness.js';

const SETUP_URL = 'https://apollo.test/client/profile?section=mfa&return=https%3A%2F%2Fbudjit.test%2Fapi%2Fv1%2Fauth%2Fstart%3Fnext%3D%2F';

describe('safeNext', () => {
  test('keeps paths of this site, drops everything else', () => {
    assert.equal(safeNext('/accounts/abc?x=1'), '/accounts/abc?x=1');
    for (const bad of [undefined, 42, '', 'accounts', '//evil.com', '/\\evil.com', 'https://evil.com', '/a\nb',
      '/api/v1/overview', '/login', '/login?error=x', `/${'a'.repeat(600)}`]) {
      assert.equal(safeNext(bad), '/', String(bad));
    }
  });
});

describe('sign-in through Apollo SFS', { skip }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness(undefined, { apollo: true });
  });
  after(() => h.stop());

  const get = (path: string, cookie = '') => fetch(h.url + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  /** /auth/start: returns the flow cookie and the URL Apollo would send the browser back to. */
  const start = async (next = '') => {
    const res = await get(`/auth/start${next && `?next=${encodeURIComponent(next)}`}`);
    assert.equal(res.status, 302);
    const to = new URL(res.headers.get('location')!);
    return { to, flow: res.headers.get('set-cookie')!.split(';')[0]!, back: new URL(to.searchParams.get('return')!) };
  };
  const backWith = (back: URL, code: string, cookie: string) => {
    const url = new URL(back);
    url.searchParams.set('code', code);
    return get(`${url.pathname.replace('/api/v1', '')}${url.search}`, cookie);
  };
  const issue = (code: string, roles = ['admin']) => h.codes.set(code, { userId: ALICE, username: 'alice', roles });

  test('options tell the website to use Apollo', async () => {
    assert.deepEqual(await (await get('/auth/options')).json(), { apollo: true, plaid_env: 'sandbox' });
  });

  test('start sends the browser to Apollo with a return URL on this site', async () => {
    const { to, flow, back } = await start('/accounts');
    assert.equal(`${to.origin}${to.pathname}`, APOLLO_LOGIN);
    assert.equal(back.origin, ORIGIN);
    assert.equal(back.pathname, '/api/v1/auth/handoff');
    assert.match(back.searchParams.get('state')!, /^[\w-]{43}$/);
    assert.match(flow, /^budjit_handoff=/);
  });

  test('a code from Apollo becomes a host-only session, once, and returns to the page asked for', async () => {
    const { flow, back } = await start('/accounts');
    issue('code-1');
    const res = await backWith(back, 'code-1', flow);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/accounts');
    const cookies = res.headers.getSetCookie();
    const session = cookies.find((c) => c.startsWith('__Host-budjit='))!;
    assert.match(session, /Path=\/; .*HttpOnly; Secure; SameSite=Strict/);
    assert.ok(cookies.some((c) => c.startsWith('budjit_handoff=;')), 'flow cookie cleared');
    const cookie = session.split(';')[0]!;
    const me = await (await get('/auth/me', cookie)).json();
    assert.deepEqual(me, { username: 'alice', is_admin: true, is_premium: true, bank_linking: true, plaid_env: 'sandbox',
      environments: [], testing: null, mfa: { state: 'off', setup_url: SETUP_URL } });
    // The same code again, even with a fresh flow, is refused.
    const again = await start();
    assert.equal((await backWith(again.back, 'code-1', again.flow)).headers.get('location'), '/login?error=handoff');
    // Sign-out ends it without asking Keycloak (there is no token).
    const out = await fetch(`${h.url}/auth/logout`, { method: 'POST', headers: { cookie, origin: ORIGIN } });
    assert.equal(out.status, 204);
    assert.equal((await get('/overview', cookie)).status, 401);
  });

  test('a code arriving without this browser\'s state is refused (login CSRF)', async () => {
    const mine = await start();
    const theirs = await start();
    issue('code-2');
    assert.equal((await backWith(theirs.back, 'code-2', mine.flow)).headers.get('location'), '/login?error=handoff');
    issue('code-3');
    assert.equal((await backWith(mine.back, 'code-3', '')).headers.get('location'), '/login?error=handoff');
    assert.ok(h.codes.has('code-3'), 'not redeemed without a flow cookie');
  });

  test('a user without the required role gets no session', async () => {
    const { flow, back } = await start();
    issue('code-4', []);
    const res = await backWith(back, 'code-4', flow);
    assert.equal(res.headers.get('location'), '/login?error=access');
    assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith('__Host-budjit=')));
  });

  test('a handed-off session ends at its expiry without a renewal', async () => {
    const { flow, back } = await start();
    issue('code-5');
    const cookie = (await backWith(back, 'code-5', flow)).headers.getSetCookie().find((c) => c.startsWith('__Host-budjit='))!.split(';')[0]!;
    assert.equal((await get('/overview', cookie)).status, 200);
    await h.admin.query('UPDATE sessions SET access_expires_at = now()');
    assert.equal((await get('/overview', cookie)).status, 401);
  });

  test('Budj.It\'s own password and social sign-in are off', async () => {
    const res = await fetch(`${h.url}/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ username: 'alice', password: 'right' }),
    });
    // Unrouted, so they fall through to the session check.
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal((await get('/auth/social/google')).status, 401);
  });
});
