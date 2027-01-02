import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { withUser } from '../src/db.js';
import { dailyCleanup } from '../src/maintenance.js';
import { purgeUser } from '../src/routes/me.js';
import { fakePlaid } from './fake-plaid.js';
import { ALICE, BOB, type Harness, ORIGIN, skip, startHarness } from './harness.js';
import type { TestingAccess } from '../src/auth.js';

describe('environments', { skip }, () => {
  let h: Harness;
  const sandbox = fakePlaid();
  const production = fakePlaid();
  // Plaid's IDs never repeat, in whatever environment.
  production.state.item = 100;
  production.state.accounts = production.state.accounts.map((a) => ({ ...a, account_id: `p-${a.account_id}`, name: 'Real account' }));
  production.state.transactions = [];

  const signIn = async (userId: string, roles: string[], testing?: TestingAccess) => {
    const start = await fetch(`${h.url}/auth/start`, { redirect: 'manual' });
    const back = new URL(new URL(start.headers.get('location')!).searchParams.get('return')!);
    const code = crypto.randomUUID();
    h.codes.set(code, { userId, username: 'x', roles, testing });
    const res = await fetch(`${h.url}/auth/handoff?state=${back.searchParams.get('state')}&code=${code}`, {
      redirect: 'manual', headers: { cookie: start.headers.get('set-cookie')!.split(';')[0]! } });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('__Host-budjit='))?.split(';')[0];
    return { cookie, location: res.headers.get('location') };
  };
  const as = (cookie: string) => async (method: string, path: string, body?: unknown) => {
    const res = await fetch(h.url + path, {
      method, headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const drain = async () => {
    for (const bank of Object.values(h.banks)) {
      await bank.worker.stop();
      await bank.worker.drain();
    }
  };

  before(async () => {
    h = await startHarness(sandbox.plaid, { apollo: true, production: production.plaid });
    h.config.requiredRole = 'premium';
  });
  after(() => h.stop());

  test('an admin switches one session, and each environment has its own data', async () => {
    const first = as((await signIn(ALICE, ['admin'])).cookie!);
    const second = as((await signIn(ALICE, ['admin'])).cookie!);
    const me = (await first('GET', '/auth/me')).body;
    assert.deepEqual([me.plaid_env, me.environments], ['sandbox', ['sandbox', 'production']]);

    const budget = { category: 'Food', month: 1, year: 2027, limit_cents: 100 };
    await first('POST', '/terms/acceptance', { version: (await first('GET', '/terms')).body.version });
    assert.equal((await first('POST', '/connections', { public_token: 'p' })).status, 201);
    assert.equal((await first('POST', '/budgets', budget)).status, 201);
    const goal = (await first('POST', '/goals', { name: 'Test', kind: 'purchase', target_cents: 5 })).body.id;
    await drain();
    const overview = (await first('GET', '/overview')).body;
    assert.ok(JSON.stringify(overview).includes('checking acct'));

    assert.deepEqual((await first('PUT', '/auth/environment', { environment: 'production' })).body, { plaid_env: 'production' });
    assert.equal((await first('GET', '/auth/me')).body.plaid_env, 'production');
    assert.equal((await second('GET', '/auth/me')).body.plaid_env, 'sandbox', 'other sessions stay where they are');
    for (const [path, key] of [['/budgets', 'budgets'], ['/goals', 'goals'], ['/accounts', 'accounts'], ['/connections', 'connections']] as const) {
      assert.deepEqual((await first('GET', path)).body[key], [], path);
    }
    assert.equal((await first('GET', `/goals/${goal}`)).status, 404);
    assert.equal((await first('POST', `/goals/${goal}/contributions`, { amount_cents: 1 })).status, 404);

    // The same category and month again, and a bank through the other key.
    assert.equal((await first('POST', '/budgets', { ...budget, limit_cents: 999 })).status, 201);
    const calls = sandbox.calls.exchange!.length;
    assert.equal((await first('POST', '/connections/link-token', { kind: 'bank' })).status, 200);
    assert.equal(production.calls.linkTokenCreate!.at(-1).webhook, `${ORIGIN}/production-hook`);
    assert.equal((await first('POST', '/connections', { public_token: 'p' })).status, 201);
    assert.equal(sandbox.calls.exchange!.length, calls);
    await drain();
    const names = (r: { body: { accounts: { name: string }[] } }) => new Set(r.body.accounts.map((a) => a.name));
    assert.deepEqual(names(await first('GET', '/accounts')), new Set(['Real account']));
    assert.ok(!names(await second('GET', '/accounts')).has('Real account'));
    assert.equal((await second('GET', '/budgets')).body.budgets[0].limit_cents, 100);
    assert.equal((await h.events()).filter((e) => e.event === 'environment_switched').length, 1);

    // The export has both, and says which is which.
    const exported = (await second('GET', '/me/export')).body;
    for (const name of ['connections', 'accounts', 'budgets']) {
      assert.deepEqual(new Set(exported[name].map((r: any) => r.environment)), new Set(['sandbox', 'production']), name);
    }
  });

  test('a webhook reaches only connections of the environment that signed it', async () => {
    const { rows: [real] } = await h.admin.query("SELECT plaid_item_id FROM connections WHERE environment = 'production'");
    const event = { webhook_type: 'ITEM', webhook_code: 'PENDING_DISCONNECT', item_id: real.plaid_item_id };
    const status = async () => (await h.admin.query("SELECT status FROM connections WHERE environment = 'production'")).rows[0].status;
    assert.equal(await sandbox.webhook(h, event), 200);
    assert.equal(await status(), 'ok');
    assert.equal(await production.webhook(h, event, { environment: 'production' }), 200);
    assert.equal(await status(), 'pending_disconnect');
    assert.equal(await sandbox.webhook(h, event, { environment: 'elsewhere' }), 404);
  });

  test('nobody else can switch, and losing the admin role switches back', async () => {
    const bob = as((await signIn(BOB, ['premium'])).cookie!);
    assert.deepEqual((await bob('GET', '/auth/me')).body.environments, []);
    assert.equal((await bob('PUT', '/auth/environment', { environment: 'production' })).status, 403);
    await h.admin.query("UPDATE sessions SET environment = 'production' WHERE user_id = $1", [BOB]);
    assert.equal((await bob('GET', '/auth/me')).body.plaid_env, 'sandbox');
    assert.equal((await h.call(ALICE, 'PUT', '/auth/environment', { environment: 'production' })).status, 400, 'a Bearer token has no session');
    const alice = as((await signIn(ALICE, ['admin'])).cookie!);
    assert.equal((await alice('PUT', '/auth/environment', { environment: 'staging' })).status, 400);
  });

  test('without an environment the database shows nothing and stores nothing', async () => {
    await withUser(h.db, ALICE, async (c) => assert.equal((await c.query('SELECT 1 FROM budgets')).rowCount, 0));
    await assert.rejects(withUser(h.db, ALICE, (c) => c.query(
      "INSERT INTO goals (user_id, name, kind, target_cents) VALUES ($1, 'x', 'custom', 1)", [ALICE])));
    await assert.rejects(withUser(h.db, { userId: ALICE, environment: 'sandbox' }, (c) => c.query(
      "INSERT INTO goals (user_id, name, kind, target_cents, environment) VALUES ($1, 'x', 'custom', 1, 'production')", [ALICE])),
    /row-level security/);
  });

  test('erasing ends access in both', async () => {
    const real = production.calls.itemRemove?.length ?? 0;
    const deps = { db: h.db, tokenKeys: h.config.tokenKeys };
    await assert.rejects(purgeUser(h.db, h.config.tokenKeys, { sandbox: sandbox.plaid }, ALICE, { event: 'account_deleted' }), /not configured/);
    assert.equal((await h.admin.query("SELECT 1 FROM connections WHERE environment = 'production'")).rowCount, 1);
    // Withdrawn banks are only erased where Plaid can be told.
    await h.admin.query("UPDATE connections SET status = 'revoked', revoked_at = now() - interval '31 days'");
    await dailyCleanup({ ...deps, plaids: { sandbox: sandbox.plaid } });
    assert.equal((await h.admin.query('SELECT 1 FROM connections')).rowCount, 1);
    await purgeUser(h.db, h.config.tokenKeys, { sandbox: sandbox.plaid, production: production.plaid }, ALICE, { event: 'account_deleted' });
    assert.equal(production.calls.itemRemove!.length, real + 1);
    for (const table of ['connections', 'budgets', 'goals', 'accounts']) assert.equal((await h.admin.query(`SELECT 1 FROM ${table}`)).rowCount, 0, table);
  });

  describe('accounts from the testing period', () => {
    const soon = () => new Date(Date.now() + 86_400_000);
    test('get in with test banks, and say so', async () => {
      const { cookie } = await signIn(BOB, [], { until: null });
      assert.deepEqual((await as(cookie!)('GET', '/auth/me')).body.testing, { until: null });
      assert.equal((await as(cookie!)('GET', '/overview')).status, 200);
    });

    test('with test banks, so does everyone else', async () => {
      const bob = as((await signIn(BOB, [])).cookie!);
      assert.equal((await bob('GET', '/overview')).status, 200);
      const me = (await bob('GET', '/auth/me')).body;
      assert.deepEqual([me.is_premium, me.testing], [false, null]);
      // Not where Plaid is off, or its environment is merely unknown.
      const { plaid } = h.config;
      h.config.plaid = undefined;
      try {
        assert.equal((await bob('GET', '/overview')).status, 402);
      } finally {
        h.config.plaid = plaid;
      }
    });

    test('in production get in until the grace period ends, and then need premium', async () => {
      const { plaid } = h.config;
      h.config.environment = 'production';
      h.config.plaid = { ...plaid!, env: 'production' };
      try {
        assert.equal((await signIn(BOB, [])).location, '/login?error=premium');
        assert.ok((await signIn(ALICE, ['admin'])).cookie, 'admins need no subscription');
        assert.equal((await signIn(BOB, [], { until: null })).location, '/login?error=premium', 'Apollo has not ended the test yet');
        const until = soon();
        const bob = as((await signIn(BOB, [], { until })).cookie!);
        const me = (await bob('GET', '/auth/me')).body;
        assert.equal(me.testing.until, until.toISOString());
        assert.equal(me.plaid_env, 'production');
        // It ends while they are signed in, too.
        await h.admin.query("UPDATE sessions SET testing_until = now() - interval '1 second' WHERE user_id = $1", [BOB]);
        assert.equal((await bob('GET', '/overview')).status, 402);
        assert.equal((await signIn(BOB, [], { until: new Date(Date.now() - 1000) })).location, '/login?error=premium');
        const paid = as((await signIn(BOB, ['premium'], { until: new Date(0) })).cookie!);
        assert.equal((await paid('GET', '/auth/me')).body.testing, null);
      } finally {
        h.config.environment = 'sandbox';
        h.config.plaid = plaid;
      }
    });

    test('never stand in for another role', async () => {
      h.config.requiredRole = 'admin';
      assert.equal((await signIn(BOB, [], { until: null })).location, '/login?error=access');
      h.config.requiredRole = 'premium';
    });
  });
});

test('the other environment needs its own secret', () => {
  const env = {
    DATABASE_URL: 'x', PUBLIC_URL: 'https://b.test', KEYCLOAK_INTERNAL_URL: 'x', KEYCLOAK_PUBLIC_URL: 'x', KEYCLOAK_REALM: 'x',
    KEYCLOAK_CLIENT_SECRET: 'x', TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'), PLAID_CLIENT_ID: 'c', PLAID_SECRET: 's',
  };
  assert.equal(loadConfig(env).otherPlaid, undefined);
  const both = loadConfig({ ...env, PLAID_OTHER_SECRET: 'p' });
  assert.deepEqual([both.environment, both.plaid!.env, both.otherPlaid!.env, both.otherPlaid!.secret], ['sandbox', 'sandbox', 'production', 'p']);
  assert.equal(both.otherPlaid!.webhookUrl, 'https://b.test/api/v1/webhooks/plaid?environment=production');
  assert.equal(loadConfig({ ...env, PLAID_ENV: 'production', PLAID_OTHER_SECRET: 'p' }).otherPlaid!.env, 'sandbox');
});
