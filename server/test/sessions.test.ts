import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/crypto.js';
import { TERMS } from '../src/terms.js';
import { ADMIN_URL, ALICE, BOB, type Harness, MIGRATIONS, ORIGIN, skip, startHarness } from './harness.js';

const cookieOf = (res: Response) =>
  res.headers.getSetCookie().find((c) => /^__Host-budjit=[^;]/.test(c))?.split(';')[0] ?? '';
const hashOf = (cookie: string) => sha256(cookie.slice(cookie.indexOf('=') + 1));

/** Everything written to the console while fn runs. */
async function logged(fn: () => Promise<unknown>): Promise<string> {
  const lines: unknown[] = [];
  const kept = { log: console.log, warn: console.warn, error: console.error };
  const keep = (...args: unknown[]) => void lines.push(...args);
  Object.assign(console, { log: keep, warn: keep, error: keep });
  try {
    await fn();
  } finally {
    Object.assign(console, kept);
  }
  return lines.map(String).join('\n');
}

describe('sessions that hold a Keycloak token', { skip }, () => {
  let h: Harness;
  // One each: sign-in allows 10 attempts a minute, and refusals are remembered.
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(() => h.stop());

  const post = (path: string, cookie = '', body: unknown = {}) =>
    fetch(h.url + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin: ORIGIN, cookie } });
  const get = (path: string, cookie: string, headers = {}) => fetch(h.url + path, { headers: { cookie, ...headers } });
  const signIn = async () => cookieOf(await post('/auth/login', '', { username: 'alice', password: 'right' }));
  const background = { 'x-background': '1' };
  /** Moves the last activity back, and returns what is stored now. */
  const idleFor = (minutes: number) =>
    h.admin.query('UPDATE sessions SET last_seen_at = now() - make_interval(mins => $1)', [minutes]);
  const idleSeconds = async () =>
    (await h.admin.query('SELECT extract(epoch FROM now() - last_seen_at)::float8 AS s FROM sessions')).rows[0].s as number;

  test('a session ends after 15 minutes without a request, and activity starts them again', async () => {
    const cookie = await signIn();
    await idleFor(14);
    assert.equal((await get('/overview', cookie)).status, 200);
    assert.ok((await idleSeconds()) < 5);
    await idleFor(15);
    assert.equal((await get('/overview', cookie)).status, 401);
    assert.equal((await get('/overview', cookie)).status, 401, 'asking again does not revive it');
  });

  test('erasing all data signs out and clears the browser', async () => {
    const cookie = await signIn();
    const res = await fetch(`${h.url}/me`, { method: 'DELETE', headers: { origin: ORIGIN, cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('clear-site-data'), '"cache", "storage"');
    assert.match(res.headers.get('set-cookie') ?? '', /budjit=;/);
    assert.equal((await get('/overview', cookie)).status, 401);
  });

  test('background polling is answered but does not count as activity', async () => {
    const cookie = await signIn();
    await idleFor(14);
    assert.equal((await get('/overview', cookie, background)).status, 200);
    assert.ok((await idleSeconds()) > 13 * 60);
    // Nor does it when it is the request that renews the Keycloak token.
    await h.admin.query('UPDATE sessions SET access_expires_at = now()');
    h.issued.count = 0;
    assert.equal((await get('/overview', cookie, background)).status, 200);
    assert.equal(h.issued.count, 1);
    assert.ok((await idleSeconds()) > 13 * 60);
    // Any other value is a person using the page.
    assert.equal((await get('/overview', cookie, { 'x-background': '0' })).status, 200);
    assert.ok((await idleSeconds()) < 5);
  });

  test('activity is written at most once a minute', async () => {
    const cookie = await signIn();
    const version = async () => (await h.admin.query('SELECT xmin::text AS v FROM sessions')).rows[0].v;
    const before = await version();
    for (let i = 0; i < 3; i++) assert.equal((await get('/overview', cookie)).status, 200);
    assert.equal(await version(), before);
    await idleFor(2);
    const moved = await version();
    assert.equal((await get('/overview', cookie)).status, 200);
    assert.notEqual(await version(), moved);
  });

  test('sign-out ends one session, clears the browser and is recorded once', async () => {
    const [one, two] = [await signIn(), await signIn()];
    const res = await post('/auth/logout', one);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('clear-site-data'), '"cache", "storage"');
    assert.equal((await get('/overview', one)).status, 401);
    assert.equal((await get('/overview', two)).status, 200);
    assert.equal(h.live.size, 1, 'only that sign-in ended at Keycloak');
    assert.equal((await post('/auth/logout', one)).status, 204, 'signing out twice is fine');
    assert.deepEqual((await h.events()).map((e) => e.event), ['signed_in', 'signed_in', 'signed_out']);
    assert.ok((await h.events()).every((e) => e.user_id === ALICE && e.ip === '127.0.0.1'));
  });

  test('sign out everywhere ends every session of that user only', async () => {
    const [one, two] = [await signIn(), await signIn()];
    await h.admin.query(
      `INSERT INTO sessions (token_hash, user_id, username, roles, access_expires_at, expires_at)
       VALUES ('\\x01', $1, 'bob', '{}', now() + interval '1 hour', now() + interval '1 hour')`, [BOB]);
    assert.equal((await post('/auth/logout-everywhere')).status, 401);
    const foreign = await fetch(`${h.url}/auth/logout-everywhere`, { method: 'POST', headers: { cookie: one, origin: 'https://apollo-sfs.com' } });
    assert.equal(foreign.status, 403);
    // A token that no longer opens (another key) must not stop the rest.
    await h.admin.query("UPDATE sessions SET refresh_token_enc = '\\x00' WHERE token_hash = $1", [hashOf(two)]);

    const res = await post('/auth/logout-everywhere', one);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('clear-site-data'), '"cache", "storage"');
    assert.match(res.headers.get('set-cookie')!, /^__Host-budjit=;/);
    for (const cookie of [one, two]) assert.equal((await get('/overview', cookie)).status, 401);
    assert.deepEqual((await h.admin.query('SELECT user_id FROM sessions')).rows, [{ user_id: BOB }]);
    assert.equal(h.live.size, 1, 'the readable token was ended at Keycloak');
    const revoked = (await h.events()).filter((e) => e.event === 'sessions_revoked');
    assert.deepEqual(revoked, [{ event: 'sessions_revoked', user_id: ALICE, connection_id: null, ip: '127.0.0.1' }]);
  });

  test('a session revoked while it is being renewed stays revoked', async () => {
    const [mine, other] = [await signIn(), await signIn()];
    await h.admin.query('UPDATE sessions SET access_expires_at = now() WHERE token_hash = $1', [hashOf(mine)]);
    let revoking!: Promise<Response>;
    h.issued.duringRefresh = async () => {
      revoking = post('/auth/logout-everywhere', other);
      // Go on only once the deletion is waiting for the renewal's lock.
      for (;;) {
        const { rowCount } = await h.admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'DELETE FROM sessions%'");
        if (rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    await get('/overview', mine);
    assert.equal((await revoking).status, 204);
    assert.equal((await h.admin.query('SELECT 1 FROM sessions')).rowCount, 0);
    assert.equal((await get('/overview', mine)).status, 401);
    assert.equal(h.live.size, 0, 'the renewed token was ended at Keycloak, not the spent one');
  });

  test('the operator command ends a user\'s sessions', async () => {
    const cookie = await signIn();
    const run = (...args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
      const url = new URL(ADMIN_URL!);
      url.username = 'budjit_api';
      url.password = 'test';
      execFile(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/revoke-sessions.ts', import.meta.url)), ...args], {
        env: {
          PATH: process.env.PATH, DATABASE_URL: url.toString(), PUBLIC_URL: ORIGIN,
          // Nothing listens there: ending the session at Keycloak is best effort.
          KEYCLOAK_INTERNAL_URL: 'http://127.0.0.1:9', KEYCLOAK_PUBLIC_URL: 'https://auth.test', KEYCLOAK_REALM: 'test',
          KEYCLOAK_CLIENT_SECRET: 'x', TOKEN_ENCRYPTION_KEY: h.tokenKey.toString('base64'),
        },
      }, (err, stdout) => resolve({ code: Number(err?.code ?? 0), out: stdout }));
    });
    assert.equal((await run('not-an-id')).code, 2);
    assert.equal((await get('/overview', cookie)).status, 200);
    const { code, out } = await run(ALICE);
    assert.equal(code, 0);
    assert.match(out, /done: 1 session\(s\) ended/);
    assert.equal((await get('/overview', cookie)).status, 401);
    assert.deepEqual((await h.events()).at(-1), { event: 'sessions_revoked', user_id: ALICE, connection_id: null, ip: null });
  });

  test('re-applying the migration changes no session, except old 12-hour ones', async () => {
    await signIn();
    await idleFor(5);
    await h.admin.query(
      `INSERT INTO sessions (token_hash, user_id, username, roles, access_expires_at, expires_at, last_seen_at) VALUES
         ('\\x01', $1, 'bob', '{}', now() + interval '60 minutes', now() + interval '60 minutes', now() - interval '7 minutes'),
         ('\\x02', $1, 'bob', '{}', now() + interval '12 hours', now() + interval '12 hours', now())`, [BOB]);
    const rows = async (which: string) => (await h.admin.query(`SELECT * FROM sessions WHERE token_hash ${which} '\\x02' ORDER BY token_hash`)).rows;
    const before = await rows('<>');
    await h.admin.query(readFileSync(new URL('007_session_idle.sql', MIGRATIONS), 'utf8'));
    assert.deepEqual(await rows('<>'), before);
    const [old] = await rows('=');
    for (const end of [old.expires_at, old.access_expires_at]) assert.equal(end - old.created_at, 3_600_000);
  });

  test('refused access is recorded once an hour per user, not once per request', async () => {
    const roleless = await h.sign(BOB, { realm_access: { roles: [] } });
    for (let i = 0; i < 3; i++) assert.equal((await h.call(BOB, 'GET', '/overview', undefined, roleless)).status, 403);
    const cookie = await signIn();
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${h.url}/goals`, { method: 'POST', headers: { cookie, origin: 'https://evil.test' } });
      assert.equal(res.status, 403);
    }
    // Nobody is behind these, so there is nothing to record.
    await fetch(`${h.url}/overview`);
    await get('/overview', '__Host-budjit=unknown');
    await h.call(ALICE, 'GET', '/overview', undefined, 'nonsense');
    const refused = (await h.events()).filter((e) => e.event === 'access_refused');
    assert.deepEqual(refused.map((e) => e.user_id), [BOB, ALICE]);
  });

  test('refused sign-ins and accepted terms are recorded', async () => {
    await post('/auth/login', '', { username: 'alice', password: 'wrong' });
    h.issued.roles = [];
    await post('/auth/login', '', { username: 'alice', password: 'right' });
    h.issued.roles = ['admin'];
    await h.call(ALICE, 'POST', '/terms/acceptance', { version: '2020-01-01' });
    await h.call(ALICE, 'POST', '/terms/acceptance', { version: TERMS.version });
    await h.call(ALICE, 'POST', '/terms/acceptance', { version: TERMS.version });
    assert.deepEqual((await h.events()).map((e) => [e.event, e.user_id]), [
      ['sign_in_refused', null], ['sign_in_refused', ALICE], ['terms_accepted', ALICE],
    ]);
  });

  test('a token must name our realm as its issuer', async () => {
    const status = async (claims: object) => (await h.call(ALICE, 'GET', '/budgets', undefined, await h.sign(ALICE, claims))).status;
    assert.equal(await status({}), 200);
    for (const iss of ['https://auth.test/realms/other', 'https://auth.test/realms/test/', 'http://auth.test/realms/test', undefined]) {
      assert.equal(await status({ iss }), 401, String(iss));
    }
  });

  test('a database error is logged without the value that caused it', async () => {
    // Fails with: invalid input syntax for type integer: "secret-4242"
    await h.admin.query(`CREATE OR REPLACE FUNCTION test_cast() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM NEW.name::int; RETURN NEW; END'`);
    await h.admin.query('CREATE OR REPLACE TRIGGER test_cast BEFORE INSERT ON goals FOR EACH ROW EXECUTE FUNCTION test_cast()');
    let out: string;
    try {
      out = await logged(async () => {
        const goal = { name: 'secret-4242', kind: 'purchase', target_cents: 50_000, target_date: '2099-01-01' };
        assert.equal((await h.call(ALICE, 'POST', '/goals', goal)).status, 500);
      });
    } finally {
      await h.admin.query('DROP FUNCTION test_cast CASCADE');
    }
    assert.match(out, /database error 22P02/);
    assert.doesNotMatch(out, /secret-4242/);
  });

  test('every response turns off device features Budj.It does not use', async () => {
    const policy = 'camera=(), microphone=(), geolocation=(), payment=()';
    for (const url of [`${h.url}/health`, `${h.url}/overview`, h.url.replace('/api/v1', '/nowhere')]) {
      assert.equal((await fetch(url)).headers.get('permissions-policy'), policy, url);
    }
  });
});

describe('sessions from an Apollo sign-in', { skip }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness(undefined, { apollo: true });
  });
  after(() => h.stop());

  const start = async () => {
    const res = await fetch(`${h.url}/auth/start`, { redirect: 'manual' });
    const back = new URL(new URL(res.headers.get('location')!).searchParams.get('return')!);
    return { flow: res.headers.get('set-cookie')!.split(';')[0]!, state: back.searchParams.get('state')! };
  };
  const arrive = (code: string, state: string, flow: string) =>
    fetch(`${h.url}/auth/handoff?${new URLSearchParams({ state, code })}`, { redirect: 'manual', headers: { cookie: flow } });

  test('last 60 minutes however busy they are, and idle out like any other', async () => {
    const signIn = async (code: string) => {
      h.codes.set(code, { userId: ALICE, username: 'alice', roles: ['admin'] });
      const { flow, state } = await start();
      return cookieOf(await arrive(code, state, flow));
    };
    const overview = async (cookie: string) => (await fetch(`${h.url}/overview`, { headers: { cookie } })).status;
    const busy = await signIn('busy');
    const { rows } = await h.admin.query('SELECT expires_at - created_at AS lasts FROM sessions');
    assert.equal(rows[0].lasts.hours, 1);
    // 59 minutes in, still in use.
    await h.admin.query("UPDATE sessions SET expires_at = expires_at - interval '59 minutes', access_expires_at = access_expires_at - interval '59 minutes', last_seen_at = now() - interval '2 minutes'");
    assert.equal(await overview(busy), 200);
    await h.admin.query("UPDATE sessions SET expires_at = expires_at - interval '1 minute', access_expires_at = access_expires_at - interval '1 minute'");
    assert.equal(await overview(busy), 401);

    const idle = await signIn('idle');
    await h.admin.query("UPDATE sessions SET last_seen_at = now() - interval '15 minutes'");
    assert.equal(await overview(idle), 401);
  });

  test('a rejected handoff is recorded, and logs neither the code nor the state', async () => {
    await h.admin.query('TRUNCATE security_events');
    const { flow, state } = await start();
    const other = await start();
    h.codes.set('secret-code-3', { userId: BOB, username: 'bob', roles: [] });
    const out = await logged(async () => {
      for (const [code, s, cookie] of [
        ['secret-code-1', state, flow], ['secret-code-2', other.state, flow], ['secret-code-2', state, ''],
        ['secret-code-2', state, 'budjit_handoff=tampered'], ['secret-code-3', state, flow],
      ] as const) {
        assert.match((await arrive(code, s, cookie)).headers.get('location')!, /^\/login\?error=(handoff|access)$/);
      }
    });
    assert.match(out, /handoff sign-in failed/);
    for (const secret of ['secret-code', state, other.state, flow.split('=')[1]!]) assert.ok(!out.includes(secret));
    assert.deepEqual((await h.events()).map((e) => [e.event, e.user_id]), [
      ...Array(4).fill(['sign_in_refused', null]), ['sign_in_refused', BOB],
    ]);
  });
});
