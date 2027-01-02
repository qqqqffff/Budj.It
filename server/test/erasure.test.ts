import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { UnsecuredJWT } from 'jose';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { createDirectory, type Directory } from '../src/keycloak.js';
import { checkDeletedAccounts, dailyCleanup } from '../src/maintenance.js';
import { day, fakePlaid } from './fake-plaid.js';
import { ADMIN_URL, ALICE, BOB, type Harness, skip, startHarness } from './harness.js';

const ROBOT = '99999999-9999-4999-8999-999999999999';
const user = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const USER_TABLES = ['transactions', 'balance_snapshots', 'liabilities', 'holdings', 'recurring_streams', 'accounts',
  'connections', 'budgets', 'goals', 'goal_contributions', 'terms_acceptances', 'visits', 'sessions'];

describe('erasing', { skip }, () => {
  let h: Harness;
  let fake: ReturnType<typeof fakePlaid>;
  const deps = () => ({ db: h.db, tokenKeys: h.config.tokenKeys, plaids: { sandbox: fake.plaid } });
  const count = async (table: string, userId: string) =>
    (await h.admin.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [userId])).rowCount!;
  const names = async (sql: string) => (await h.admin.query(sql)).rows.map((r) => Object.values(r)[0]);
  const erasures = () => names("SELECT event || ' ' || user_id FROM security_events WHERE event IN ('account_deleted', 'inactive_erased') ORDER BY id");

  /** A linked bank, a goal, a budget, a session and a visit. */
  async function populate(id: string) {
    await h.acceptTerms(id);
    await h.call(id, 'POST', '/visits');
    await h.call(id, 'POST', '/goals', { name: 'Car', kind: 'purchase', target_cents: 50_000 });
    const goal = (await h.call(id, 'GET', '/goals')).body.goals[0].id;
    await h.call(id, 'POST', `/goals/${goal}/contributions`, { amount_cents: 5, occurred_on: day(-800) });
    await h.call(id, 'POST', '/budgets', { category: 'Food', month: 1, year: 2200, limit_cents: 1 });
    // Plaid's IDs are unique across users.
    const suffix = id.slice(0, 4);
    fake.state.accounts = fake.state.accounts.map((a) => ({ ...a, account_id: `${a.account_id.split('/')[0]}/${suffix}` }));
    fake.state.transactions = ['a', 'b'].map((n) => ({
      transaction_id: `${n}/${suffix}`, account_id: `chk-1111/${suffix}`, amount: 5, date: day(-3), name: n, merchant_name: null,
      pending: false, iso_currency_code: 'USD', personal_finance_category: { primary: 'X', detailed: 'X' } }));
    assert.equal((await h.call(id, 'POST', '/connections', { public_token: 'p' })).status, 201);
    await h.worker.stop();
    await h.worker.drain();
    const { rows: [card] } = await h.admin.query("SELECT id FROM accounts WHERE user_id = $1 AND type = 'credit'", [id]);
    await h.admin.query("INSERT INTO liabilities (account_id, user_id, kind, origination_date) VALUES ($1, $2, 'credit', '2001-01-01')", [card.id, id]);
    await h.admin.query("INSERT INTO holdings (account_id, user_id, security_id, name, quantity, value_cents) VALUES ($1, $2, 's', 'x', 1, 1)", [card.id, id]);
    for (const [name, last] of [['new', day(-30)], ['stale', day(-366)]]) {
      await h.admin.query(
        `INSERT INTO recurring_streams (stream_id, account_id, user_id, direction, name, frequency, last_cents, average_cents, last_date, transaction_ids)
         VALUES ($1, $2, $3, 'out', $4, 'ANNUALLY', 1, 1, $5, '{}')`, [`${name}/${suffix}`, card.id, id, name, last]);
    }
    await h.admin.query(
      `INSERT INTO sessions (token_hash, user_id, username, roles, access_expires_at, expires_at)
       VALUES (sha256($1::text::bytea), $1::uuid, 'x', '{}', now() + interval '1 hour', now() + interval '1 hour')`, [id]);
  }

  before(async () => {
    fake = fakePlaid();
    h = await startHarness(new Proxy({} as any, { get: (_t, name) => (fake.plaid as any)[name] }));
  });
  beforeEach(async () => {
    await h.worker.stop();
    fake = fakePlaid();
    await h.admin.query('TRUNCATE budgets, goals, connections, sessions, terms_acceptances, visits, security_events CASCADE');
  });
  after(() => h.stop());

  describe('after a year', () => {
    test('old bank records and budgets go; goals, newer records and the present stay', async () => {
      await populate(ALICE);
      const { rows: [account] } = await h.admin.query("SELECT * FROM accounts WHERE plaid_account_id LIKE 'chk%'");
      for (const n of [365, 366, 700]) {
        await h.admin.query('INSERT INTO balance_snapshots VALUES ($1, $2, $3, 1)', [account.id, ALICE, day(-n)]);
        await h.admin.query(
          `INSERT INTO transactions (user_id, account_id, plaid_transaction_id, amount_cents, date, name, pending)
           VALUES ($1, $2, $3, 1, $4, 'x', false)`, [ALICE, account.id, `t${n}`, day(-n)]);
      }
      await h.admin.query('UPDATE accounts SET transactions_from = $1 WHERE id = $2', [day(-700), account.id]);
      const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
      const budget = async (back: number) => {
        const d = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - back, 1));
        await h.admin.query("INSERT INTO budgets (user_id, category, month, year, limit_cents) VALUES ($1, 'Car', $2, $3, $4)",
          [ALICE, d.getUTCMonth() + 1, d.getUTCFullYear(), back]);
      };
      for (const back of [0, 11, 14, 30]) await budget(back);
      await h.admin.query("INSERT INTO security_events (event, at) VALUES ('signed_in', now() - interval '13 months'), ('signed_in', now() - interval '11 months')");
      const fetched = fake.calls.accountsGet!.length;

      await dailyCleanup(deps());

      assert.deepEqual(await names("SELECT plaid_transaction_id FROM transactions ORDER BY 1"), ['a/1111', 'b/1111', 't365']);
      assert.deepEqual(await names(`SELECT day FROM balance_snapshots WHERE account_id = '${account.id}' ORDER BY day`), [day(-365), day(0)]);
      assert.deepEqual(await names(`SELECT transactions_from FROM accounts WHERE id = '${account.id}'`), [day(-365)]);
      assert.deepEqual(await names("SELECT limit_cents FROM budgets WHERE category = 'Car' ORDER BY 1"), [0, 11]);
      assert.equal(await count('goal_contributions', ALICE), 1, 'progress is their sum');
      assert.equal(await count('terms_acceptances', ALICE), 1);
      assert.equal(await count('liabilities', ALICE), 1, 'current terms, however old the loan');
      assert.equal(await count('holdings', ALICE), 1);
      assert.deepEqual(await names('SELECT name FROM recurring_streams'), ['new']);
      assert.deepEqual(await names("SELECT count(*) FROM security_events WHERE event = 'signed_in'"), [1]);
      assert.equal(fake.calls.accountsGet!.length, fetched, 'it fetches nothing');
    });

    test('a bank that has not answered for a year keeps no old figures', async () => {
      await populate(ALICE);
      await h.admin.query("UPDATE accounts SET refreshed_at = now() - interval '366 days', closed = (type = 'credit')");
      await h.admin.query("UPDATE liabilities SET updated_at = now() - interval '366 days'");
      await h.admin.query("UPDATE holdings SET account_id = (SELECT id FROM accounts WHERE type = 'loan')");
      await dailyCleanup(deps());
      assert.equal(await count('liabilities', ALICE), 0);
      assert.equal(await count('holdings', ALICE), 0);
      assert.equal(await count('accounts', ALICE), 3, 'the closed one is gone');
      assert.deepEqual(await names('SELECT count(current_cents) FROM accounts'), [0]);
      assert.equal((await h.call(ALICE, 'GET', '/overview')).status, 200);
    });

    test('someone who has not visited is erased completely, everyone else stays', async () => {
      await populate(ALICE);
      await populate(BOB);
      await h.admin.query("UPDATE visits SET last_visit_at = now() - interval '364 days', known_since = now() - interval '900 days'");
      await h.admin.query('DELETE FROM sessions');
      await dailyCleanup(deps());
      assert.deepEqual(await erasures(), []);

      await h.admin.query("UPDATE visits SET last_visit_at = now() - interval '366 days' WHERE user_id = $1", [ALICE]);
      fake.state.failing.itemRemove = 'INTERNAL_SERVER_ERROR';
      await dailyCleanup(deps());
      assert.equal(await count('connections', ALICE), 1, 'kept until access has ended at Plaid');
      assert.equal(await count('goals', ALICE), 1);
      const moveTo = (environment: string) => h.admin.query('UPDATE connections SET environment = $2 WHERE user_id = $1', [ALICE, environment]);
      await moveTo('production');
      await dailyCleanup(deps());
      assert.equal(await count('connections', ALICE), 1, 'nor is the token of a real bank thrown away while its environment is off');
      await moveTo('sandbox');

      fake.state.failing.itemRemove = undefined;
      await dailyCleanup(deps());
      for (const table of USER_TABLES) assert.equal(await count(table, ALICE), 0, table);
      for (const table of ['connections', 'accounts', 'goals', 'visits']) assert.ok(await count(table, BOB) > 0, table);
      assert.deepEqual(await erasures(), [`inactive_erased ${ALICE}`]);
    });

    test('people who never sent a visit get a full year, and someone signed in is not gone', async () => {
      await populate(ALICE);
      await h.admin.query('DELETE FROM visits');
      await dailyCleanup(deps());
      assert.equal(await count('visits', ALICE), 1);
      await h.admin.query("UPDATE visits SET known_since = now() - interval '366 days'");
      await dailyCleanup(deps());
      assert.equal(await count('goals', ALICE), 1, 'has a live session');
      await h.admin.query('DELETE FROM sessions');
      await dailyCleanup(deps());
      assert.equal(await count('goals', ALICE), 0);
    });
  });

  describe('when the Apollo SFS account is deleted', () => {
    /** Keycloak's token and admin endpoints, over HTTP. */
    const kc = {
      users: new Set<string>(),
      answer: undefined as ((id: string) => { status: number; body: string; location?: string } | 'hang' | undefined) | undefined,
      token: 200,
      lookups: 0,
    };
    const server = createServer((req, res) => {
      const send = (status: number, body: string, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body);
      if (req.url === '/realms/test/protocol/openid-connect/token') {
        let form = '';
        req.on('data', (d) => (form += d)).on('end', () => {
          const p = new URLSearchParams(form);
          const ok = p.get('grant_type') === 'client_credentials' && p.get('client_id') === 'budjit' && p.get('client_secret') === 's3';
          send(ok ? kc.token : 401, JSON.stringify({ access_token: new UnsecuredJWT({}).setSubject(robot).encode() }));
        });
        return;
      }
      const id = /^\/admin\/realms\/test\/users\/([0-9a-f-]+)$/.exec(req.url!)?.[1];
      if (!id || !req.headers.authorization?.startsWith('Bearer ')) return void send(404, '{"error":"Not Found"}');
      kc.lookups++;
      const special = kc.answer?.(id);
      if (special === 'hang') return void req.socket.destroy();
      if (special) return void send(special.status, special.body, special.location ? { location: special.location } : {});
      if (kc.users.has(id)) return void send(200, JSON.stringify({ id, username: 'someone', email: 'x@example.com' }));
      send(404, '{"error":"User not found"}');
    });
    let robot = ROBOT;
    let directory: Directory;
    const pass = () => checkDeletedAccounts(deps(), directory);
    /** As if a minute had gone by since the last pass. */
    const minute = () => h.admin.query("UPDATE visits SET missing_since = missing_since - interval '1 minute'");

    before(async () => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      directory = createDirectory({ ...h.config, keycloak: {
        internalUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, publicUrl: '', realm: 'test', clientId: 'budjit', clientSecret: 's3' } });
    });
    beforeEach(async () => {
      robot = ROBOT;
      Object.assign(kc, { users: new Set([ROBOT, ALICE, BOB]), answer: undefined, token: 200, lookups: 0 });
      await populate(ALICE);
      await populate(BOB);
      await pass(); // this Keycloak has now seen both
      kc.lookups = 0;
    });
    after(() => server.close());

    test('a rebuilt Keycloak erases nobody it never knew, not even an only user', async () => {
      await h.admin.query('DELETE FROM visits WHERE user_id = $1', [BOB]);
      for (const table of ['connections', 'goals', 'budgets', 'terms_acceptances', 'sessions']) {
        await h.admin.query(`DELETE FROM ${table} WHERE user_id = $1`, [BOB]);
      }
      // Same address, same client, but every account has a new ID, our own included.
      robot = '88888888-8888-4888-8888-888888888888';
      kc.users = new Set([robot]);
      for (let n = 0; n < 3; n++) {
        await pass();
        await minute();
      }
      assert.equal(await count('goals', ALICE), 1);
      assert.equal(await count('sessions', ALICE), 1);
      assert.deepEqual(await erasures(), []);

      // Should Alice turn up there after all, a later deletion counts again.
      kc.users.add(ALICE);
      await pass();
      kc.users.delete(ALICE);
      await pass();
      await minute();
      await pass();
      assert.deepEqual(await erasures(), [`account_deleted ${ALICE}`]);
    });

    test('two passes in a row erase that user, at Plaid and everywhere, and nobody else', async () => {
      await pass();
      assert.deepEqual(await erasures(), []);
      kc.users.delete(ALICE);
      await pass();
      assert.equal(await count('goals', ALICE), 1, 'one answer is not enough');
      assert.equal(await count('sessions', ALICE), 0, 'but it ends the sessions');
      await pass();
      assert.equal(await count('goals', ALICE), 1, 'nor are two within the same minute');
      await minute();
      await pass();
      for (const table of USER_TABLES) assert.equal(await count(table, ALICE), 0, table);
      for (const table of ['connections', 'accounts', 'goals', 'visits', 'sessions']) assert.ok(await count(table, BOB) > 0, table);
      assert.equal(fake.calls.itemRemove!.length, 1);
      assert.deepEqual(await erasures(), [`account_deleted ${ALICE}`]);
      kc.lookups = 0;
      await pass();
      assert.equal(kc.lookups, 2, 'an erased user is no longer asked about');
    });

    test('being found again, or visiting, starts the count over', async () => {
      const missingOnce = async () => {
        kc.users.delete(ALICE);
        await pass();
        await minute();
      };
      await missingOnce();
      kc.users.add(ALICE);
      await pass();
      assert.deepEqual(await names('SELECT missing_since FROM visits WHERE missing_since IS NOT NULL'), []);
      await missingOnce();
      await h.call(ALICE, 'POST', '/visits');
      await pass();
      assert.equal(await count('goals', ALICE), 1);
      await minute();
      await pass();
      assert.equal(await count('goals', ALICE), 0);
    });

    test('anything but a clear answer for everyone erases nobody', async () => {
      kc.users.delete(ALICE);
      await pass();
      await minute();
      const bad: Record<string, () => void> = {
        'token refused': () => (kc.token = 401),
        'token unreadable': () => (kc.token = 500),
        'no permission': () => (kc.answer = () => ({ status: 403, body: '{"error":"HTTP 403 Forbidden"}' })),
        'service account missing': () => kc.users.delete(ROBOT),
        'realm missing': () => (kc.answer = (id) => (id === ROBOT ? undefined : { status: 404, body: '{"error":"Realm not found."}' })),
        'proxy page': () => (kc.answer = (id) => (id === ROBOT ? undefined : { status: 404, body: '<html>404</html>' })),
        'another user': () => (kc.answer = (id) => (id === ALICE ? { status: 200, body: `{"id":"${BOB}"}` } : undefined)),
        'one server error': () => (kc.answer = (id) => (id === BOB ? { status: 500, body: '{}' } : undefined)),
        'one dropped connection': () => (kc.answer = (id) => (id === BOB ? 'hang' : undefined)),
        'redirect': () => (kc.answer = (id) => (id === ALICE ? { status: 302, body: '', location: '/admin/realms/test/users/x' } : undefined)),
        'lost halfway': () => {
          let asked = 0;
          kc.answer = (id) => (id === ROBOT && ++asked > 1 ? { status: 404, body: '{"error":"User not found"}' } : undefined);
        },
      };
      for (const [name, breakIt] of Object.entries(bad)) {
        breakIt();
        await assert.rejects(pass(), Error, name);
        assert.equal(await count('goals', ALICE), 1, name);
        assert.equal(await count('sessions', BOB), 1, name);
        Object.assign(kc, { users: new Set([ROBOT, BOB]), answer: undefined, token: 200 });
      }
      await pass();
      assert.equal(await count('goals', ALICE), 0, 'the first answer was not forgotten');
    });

    test('many vanishing at once stops everything', async () => {
      kc.users = new Set([ROBOT]);
      await pass();
      await minute();
      await pass();
      assert.deepEqual(await names('SELECT count(missing_since) FROM visits'), [0], 'not even counted');
      assert.equal(await count('sessions', ALICE), 1);

      // 3 of 22 is too many, 2 of 22 is not.
      for (let n = 0; n < 20; n++) {
        kc.users.add(user(n));
        await h.admin.query('INSERT INTO visits (user_id, seen_by) VALUES ($1, $2)', [user(n), ROBOT]);
      }
      kc.users.delete(user(0));
      await pass();
      assert.deepEqual(await names('SELECT count(missing_since) FROM visits'), [0]);
      kc.users.add(user(0));
      await pass();
      await minute();
      await pass();
      assert.deepEqual((await erasures()).sort(), [`account_deleted ${ALICE}`, `account_deleted ${BOB}`]);
    });

    test('while Plaid is out of reach the rows stay, and others are not held up', async () => {
      kc.users = new Set([ROBOT]);
      for (let n = 0; n < 30; n++) {
        kc.users.add(user(n));
        await h.admin.query('INSERT INTO visits (user_id, seen_by) VALUES ($1, $2)', [user(n), ROBOT]);
      }
      let first = true;
      fake.state.before = (name) => {
        if (name !== 'itemRemove') return;
        fake.state.failing.itemRemove = first ? 'INTERNAL_SERVER_ERROR' : undefined;
        first = false;
      };
      await pass();
      await minute();
      await pass();
      const left = await names('SELECT user_id FROM connections');
      assert.equal(left.length, 1, 'one failed, the other was erased');
      assert.equal(await count('goals', left[0] as string), 1);
      await pass();
      assert.equal((await erasures()).length, 2);
    });

    test('hundreds of users are asked about in one pass', async () => {
      for (let n = 0; n < 300; n++) {
        kc.users.add(user(n));
        await h.admin.query('INSERT INTO visits (user_id, seen_by) VALUES ($1, $2)', [user(n), ROBOT]);
      }
      const start = Date.now();
      await pass();
      assert.equal(kc.lookups, 303);
      assert.ok(Date.now() - start < 10_000);
    });
  });

  describe('on request', () => {
    test('says whether access at Plaid has ended', async () => {
      await populate(ALICE);
      const res = await h.call(ALICE, 'DELETE', '/me');
      assert.deepEqual([res.status, res.body], [200, { plaid_access_ended: true }]);
      for (const table of USER_TABLES) assert.equal(await count(table, ALICE), 0, table);
    });

    test('one bank Plaid cannot release does not keep the others linked', async () => {
      await populate(ALICE);
      await h.admin.query("UPDATE connections SET institution_id = 'ins_0'");
      fake.state.accounts = fake.state.accounts.map((a) => ({ ...a, account_id: `second-${a.account_id}` }));
      await h.call(ALICE, 'POST', '/connections', { public_token: 'p' });
      await h.worker.stop();
      let first = true;
      fake.state.before = (name) => {
        if (name !== 'itemRemove') return;
        fake.state.failing.itemRemove = first ? 'INTERNAL_SERVER_ERROR' : undefined;
        first = false;
      };
      assert.equal((await h.call(ALICE, 'DELETE', '/me')).status, 424);
      assert.equal(await count('connections', ALICE), 1);
      assert.equal(await count('goals', ALICE), 1);
      assert.equal((await h.call(ALICE, 'DELETE', '/me')).status, 200);
      assert.equal(await count('connections', ALICE), 0);
    });

    test('works while Plaid is switched off, and says so', async () => {
      const off = await startHarness(undefined, { bank: false }); // empties the database they share
      try {
        await populate(ALICE);
        assert.deepEqual((await off.call(ALICE, 'POST', '/visits')).body, { refreshing: 0 });
        const res = await off.call(ALICE, 'DELETE', '/me');
        assert.deepEqual([res.status, res.body], [200, { plaid_access_ended: false }]);
        for (const table of USER_TABLES) assert.equal(await count(table, ALICE), 0, table);
      } finally {
        await off.stop();
      }
    });
  });
});

test('the deletion check is off by default, and a typo stops the server', () => {
  const env = {
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'), PUBLIC_URL: 'http://x', DATABASE_URL: 'x', KEYCLOAK_INTERNAL_URL: 'http://x',
    KEYCLOAK_PUBLIC_URL: 'http://x', KEYCLOAK_REALM: 'x', KEYCLOAK_CLIENT_SECRET: 'x',
  };
  assert.equal(loadConfig(env).accountDeletionCheck, false);
  assert.throws(() => loadConfig({ ...env, ACCOUNT_DELETION_CHECK: 'yes' }), /must be true or false/);
  assert.equal(loadConfig({ ...env, ACCOUNT_DELETION_CHECK: 'true' }).accountDeletionCheck, true);
});

describe('deploying over an existing database', { skip }, () => {
  const dir = new URL('../db/migrations/', import.meta.url);
  const files = readdirSync(dir).sort();
  let admin: pg.Client;
  let old: pg.Client;
  const apply = async (names: string[]) => {
    for (const name of names) await old.query(`BEGIN;${readFileSync(new URL(name, dir), 'utf8')};COMMIT;`);
  };
  before(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('DROP DATABASE IF EXISTS budjit_upgrade');
    await admin.query('CREATE DATABASE budjit_upgrade');
    const url = new URL(ADMIN_URL!);
    url.pathname = '/budjit_upgrade';
    old = new pg.Client({ connectionString: url.toString() });
    await old.connect();
  });
  after(async () => {
    await old.end();
    await admin.query('DROP DATABASE budjit_upgrade');
    await admin.end();
  });

  test('nothing due under the old schedule is fetched, and what is stored is known', async () => {
    await apply(files.filter((f) => f < '006'));
    const c = '44444444-4444-4444-8444-444444444444';
    await old.query(
      `INSERT INTO connections (id, user_id, plaid_item_id, institution_name, access_token_enc, sync_cursor, refreshed_at, next_refresh_at)
       VALUES ($1, $2, 'i', 'Bank', '', 'cursor', now() - interval '2 days', now() - interval '1 day')`, [c, ALICE]);
    const account = async (plaid: string, type: string, days: number[]) => {
      const { rows } = await old.query(
        `INSERT INTO accounts (user_id, connection_id, plaid_account_id, name, type, category)
         VALUES ($1, $2, $3, 'x', $4, 'other') RETURNING id`, [ALICE, c, plaid, type]);
      for (const n of days) {
        await old.query(`INSERT INTO transactions (user_id, account_id, plaid_transaction_id, amount_cents, date, name, pending)
                         VALUES ($1, $2, $3, 1, $4, 'x', false)`, [ALICE, rows[0].id, `${plaid}-${n}`, day(-n)]);
      }
    };
    await account('long', 'depository', [1, 700]);
    await account('short', 'credit', [1, 200]);
    await account('empty', 'depository', []);
    await old.query(
      `INSERT INTO connections (id, user_id, plaid_item_id, institution_name, access_token_enc, status, error_code)
       VALUES (gen_random_uuid(), $1, 'w', 'Bank', '', 'login_required', 'USER_PERMISSION_REVOKED'),
              (gen_random_uuid(), $1, 'l', 'Bank', '', 'login_required', 'ITEM_LOGIN_REQUIRED')`, [BOB]);

    await apply(files);
    await old.query("SET app.environment = 'sandbox'"); // as the app does
    const known = async () => (await old.query(
      'SELECT plaid_account_id, transactions_from, transactions_through FROM accounts ORDER BY 1')).rows.map((r) => Object.values(r));
    assert.deepEqual((await old.query('SELECT DISTINCT environment FROM transactions')).rows, [{ environment: 'sandbox' }]);
    const expected = [['empty', null, null], ['long', day(-365), day(-2)], ['short', day(-200), day(-2)]];
    assert.deepEqual(await known(), expected);
    assert.deepEqual((await old.query("SELECT plaid_item_id, status, revoked_at IS NOT NULL AS dated FROM connections WHERE status <> 'ok' ORDER BY 1")).rows,
      [{ plaid_item_id: 'l', status: 'login_required', dated: false }, { plaid_item_id: 'w', status: 'revoked', dated: true }]);
    assert.equal((await old.query("SELECT * FROM claim_queued_connection('1 minute', 'sandbox')")).rowCount, 0);
    assert.equal((await old.query("SELECT 1 FROM pg_proc WHERE proname = 'claim_due_connection'")).rowCount, 0);
    assert.equal((await old.query("SELECT 1 FROM information_schema.columns WHERE column_name = 'sync_cursor'")).rowCount, 0);

    // State that later deploys must not touch: an incomplete first load, and visits.
    await old.query("INSERT INTO transactions (user_id, account_id, plaid_transaction_id, amount_cents, date, name, pending) SELECT user_id, id, 'part', 1, now(), 'x', false FROM accounts WHERE plaid_account_id = 'empty'");
    await old.query("INSERT INTO visits VALUES ($1, now() - interval '400 days', now() - interval '366 days', now())", [ALICE]);
    await old.query("UPDATE connections SET status = 'revoked', revoked_at = now() - interval '5 days', fetch_at = now() + interval '1 hour' WHERE plaid_item_id = 'i'");
    const state = async () => JSON.stringify([(await old.query('SELECT * FROM visits')).rows, (await old.query('SELECT * FROM connections ORDER BY id')).rows, await known()]);
    const before = await state();
    await apply(files);
    assert.equal(await state(), before);
    assert.deepEqual((await old.query('SELECT * FROM inactive_users()')).rows, [{ user_id: ALICE }]);
  });
});
