import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createHandoff } from '../src/apollo.js';
import type { SignedIn } from '../src/auth.js';
import { MFA_MAX_AGE, type MfaReport, mfaState, readMfa } from '../src/mfa.js';
import { ALICE, type Harness, ORIGIN, skip, startHarness } from './harness.js';

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
const checked = (seconds: number): MfaReport => ({ enrolled: true, method: 'totp', verifiedAt: ago(seconds) });

test('only a readable, recent, past check satisfies the requirement', () => {
  const state = (mfa: unknown) => mfaState(true, readMfa(mfa));
  const good = { enrolled: true, method: 'totp', verified_at: ago(60).toISOString() };
  assert.equal(state(good), 'ok');
  assert.equal(state({ ...good, method: 'passkey' }), 'ok');
  assert.equal(state({ ...good, method: 'passkey', verified_at: ago(MFA_MAX_AGE + 5).toISOString() }), 'sign_in_required');
  // Readable, so not a broken reply, but not a factor that counts.
  for (const method of ['email', 'recovery', 'Passkey', 'TOTP', 'totp ', '']) {
    assert.equal(readMfa({ ...good, method })?.method, method);
    assert.equal(state({ ...good, method }), 'sign_in_required', method);
  }
  // Go writes nanoseconds and may write an offset.
  assert.equal(readMfa({ ...good, verified_at: '2026-12-23T18:04:05.123456789+02:00' })?.verifiedAt?.toISOString(), '2026-12-23T16:04:05.123Z');
  assert.equal(state({ ...good, verified_at: ago(MFA_MAX_AGE - 5).toISOString() }), 'ok');
  for (const bad of [
    undefined, null, true, 'yes', [], {}, { ...good, enrolled: 'true' }, { ...good, enrolled: undefined },
    { ...good, method: 1 }, { ...good, method: null }, { ...good, method: undefined },
    { ...good, verified_at: null }, { ...good, verified_at: undefined }, { ...good, verified_at: 'now' },
    { ...good, verified_at: Date.now() }, { ...good, verified_at: '2026-12-23' },
    { ...good, verified_at: ago(MFA_MAX_AGE + 5).toISOString() }, { ...good, verified_at: ago(-60).toISOString() },
  ]) assert.equal(state(bad), 'sign_in_required', JSON.stringify(bad));
  assert.equal(state({ enrolled: false, method: null, verified_at: null }), 'setup_required');
  assert.equal(state({ ...good, enrolled: false }), 'setup_required');
  assert.equal(state({ ...good, enrolled: false, method: 'email' }), 'setup_required', 'only emailed codes set up');
  assert.equal(mfaState(false, undefined), 'off');
});

test('the redeem reply is read with, without and with a broken mfa field', async () => {
  let body: object = {};
  const server = createServer((_req, res) => res.end(JSON.stringify(body))).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const handoff = createHandoff({ loginUrl: '', redeemUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, secret: 'x', sessionSeconds: 1 });
  try {
    const who = { user_id: ALICE, username: 'alice', roles: ['premium'] };
    const expected = { userId: ALICE, username: 'alice', roles: ['premium'] };
    for (const mfa of [undefined, null, 'broken', { enrolled: 1 }]) {
      body = { ...who, mfa };
      assert.deepEqual(await handoff.redeem('c'), { ...expected, mfa: undefined, testing: undefined });
    }
    for (const testing of [null, true, {}, { until: 'soon' }]) {
      body = { ...who, testing };
      assert.equal((await handoff.redeem('c')).testing, undefined);
    }
    body = { ...who, testing: { until: null } };
    assert.deepEqual((await handoff.redeem('c')).testing, { until: null });
    body = { ...who, testing: { until: '2027-02-01T00:00:00Z' } };
    assert.deepEqual((await handoff.redeem('c')).testing, { until: new Date('2027-02-01T00:00:00Z') });
    body = { ...who, mfa: { enrolled: true, method: 'totp', verified_at: '2026-12-23T18:04:05Z' } };
    assert.deepEqual((await handoff.redeem('c')).mfa, { enrolled: true, method: 'totp', verifiedAt: new Date('2026-12-23T18:04:05Z') });
  } finally {
    server.close();
  }
});

for (const mfa of [true, false]) {
  describe(`multi-factor sign-in ${mfa ? 'required' : 'not required'}`, { skip }, () => {
    let h: Harness;
    before(async () => {
      h = await startHarness(undefined, { apollo: true, mfa });
    });
    after(() => h.stop());
    beforeEach(() => h.admin.query('TRUNCATE sessions, security_events'));

    const get = (path: string, cookie = '') => fetch(h.url + path, { redirect: 'manual', headers: { cookie } });
    /** A whole trip through Apollo that ends with this report. */
    const signIn = async (report?: MfaReport, roles = ['admin']) => {
      const start = await get('/auth/start?next=/accounts');
      const to = new URL(start.headers.get('location')!);
      const back = new URL(to.searchParams.get('return')!);
      const who: SignedIn = { userId: ALICE, username: 'alice', roles, mfa: report };
      h.codes.set('code', who);
      const res = await get(`/auth/handoff${back.search}&code=code`, start.headers.get('set-cookie')!.split(';')[0]);
      const cookie = res.headers.getSetCookie().find((c) => /^__Host-budjit=[^;]/.test(c))?.split(';')[0];
      return { to, location: res.headers.get('location'), cookie };
    };
    const me = async (cookie: string) => (await (await get('/auth/me', cookie)).json()).mfa;

    if (!mfa) {
      test('nothing is asked for, checked or kept', async () => {
        for (const report of [undefined, checked(60), { enrolled: false, method: null, verifiedAt: null }]) {
          const { to, location, cookie } = await signIn(report);
          assert.deepEqual([...to.searchParams.keys()], ['return']);
          assert.equal(location, '/accounts');
          assert.equal((await me(cookie!)).state, 'off');
          assert.equal((await get('/overview', cookie)).status, 200);
        }
        assert.equal((await h.call(ALICE, 'GET', '/overview')).status, 200);
        assert.equal((await h.admin.query('SELECT 1 FROM sessions WHERE num_nonnulls(mfa_enrolled, mfa_method, mfa_verified_at) > 0')).rowCount, 0);
      });
      return;
    }

    // Every route behind the sign-in, including one that does not exist: a new
    // route is refused before anyone has thought about it.
    const ROUTES = [
      ['GET', '/overview'], ['GET', '/accounts'], ['GET', '/connections'], ['POST', '/connections/link-token'], ['GET', '/budgets'],
      ['POST', '/goals'], ['GET', '/me/export'], ['DELETE', '/me'], ['GET', '/terms/acceptance'], ['POST', '/terms/acceptance'], ['GET', '/not-written-yet'],
    ] as const;
    const refusedEverywhere = async (code: string, headers: Record<string, string>) => {
      for (const [method, path] of ROUTES) {
        const res = await fetch(h.url + path, { method, headers: { origin: ORIGIN, ...headers } });
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.equal((await res.json()).code, code, `${method} ${path}`);
      }
    };

    test('Apollo is asked for a second factor, and a recent one opens everything', async () => {
      const { to, location, cookie } = await signIn(checked(60));
      assert.equal(to.searchParams.get('mfa'), 'required');
      assert.equal(to.searchParams.get('mfa_max_age'), '43200');
      assert.equal(location, '/accounts');
      assert.equal((await me(cookie!)).state, 'ok');
      assert.equal((await get('/overview', cookie)).status, 200);
    });

    test('without one set up, only the profile page\'s needs and signing out work', async () => {
      const { location, cookie } = await signIn({ enrolled: false, method: null, verifiedAt: null });
      assert.equal(location, '/profile#mfa');
      assert.deepEqual(await me(cookie!), {
        state: 'setup_required',
        setup_url: 'https://apollo.test/client/profile?section=mfa&return=https%3A%2F%2Fbudjit.test%2Fapi%2Fv1%2Fauth%2Fstart%3Fnext%3D%2F',
      });
      await refusedEverywhere('mfa_setup_required', { cookie: cookie! });
      assert.deepEqual((await h.events()).map((e) => e.event), ['signed_in', 'access_refused']);
      const everywhere = await fetch(`${h.url}/auth/logout-everywhere`, { method: 'POST', headers: { cookie: cookie!, origin: ORIGIN } });
      assert.equal(everywhere.status, 204);
      assert.equal((await get('/auth/me', cookie)).status, 401);
    });

    test('a check that grows too old during the session is asked for again', async () => {
      const { cookie } = await signIn(checked(60));
      await h.admin.query("UPDATE sessions SET mfa_verified_at = now() - interval '12 hours 1 second'");
      assert.equal((await me(cookie!)).state, 'sign_in_required');
      await refusedEverywhere('mfa_sign_in_required', { cookie: cookie! });
      // As does a session from before the requirement.
      await h.admin.query('UPDATE sessions SET mfa_enrolled = NULL, mfa_method = NULL, mfa_verified_at = NULL');
      assert.equal((await get('/overview', cookie)).status, 403);
      const out = await fetch(`${h.url}/auth/logout`, { method: 'POST', headers: { cookie: cookie!, origin: ORIGIN } });
      assert.equal(out.status, 204);
    });

    test('a fresh sign-in without a usable check stops at the sign-in page instead of looping', async () => {
      const refused = [
        undefined, checked(MFA_MAX_AGE + 60), checked(-60), { enrolled: true, method: null, verifiedAt: null },
        { ...checked(60), method: 'email' }, { ...checked(60), method: 'recovery' },
      ];
      for (const report of refused) {
        const { location, cookie } = await signIn(report);
        assert.equal(location, '/login?error=mfa');
        assert.equal(cookie, undefined);
      }
      assert.deepEqual((await h.events()).map((e) => [e.event, e.user_id]), Array(refused.length).fill(['sign_in_refused', ALICE]));
      // Someone without access is told that, not to go and set up a second factor.
      assert.equal((await signIn({ enrolled: false, method: null, verifiedAt: null }, [])).location, '/login?error=access');
    });

    test('Bearer tokens carry no second factor, so they are refused', async () => {
      const authorization = `Bearer ${await h.sign(ALICE)}`;
      await refusedEverywhere('mfa_sign_in_required', { authorization });
      assert.equal((await h.call(ALICE, 'GET', '/auth/me')).body.mfa.state, 'sign_in_required');
    });
  });
}
