import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sha256 } from '../src/crypto.js';
import { dailyCleanup } from '../src/maintenance.js';
import type { Plaid } from '../src/plaid/client.js';
import { createWebhookVerifier } from '../src/plaid/webhook.js';
import { day, fakePlaid, txn } from './fake-plaid.js';
import { ALICE, type Harness, skip, startHarness } from './harness.js';

test('webhook keys are asked for again after a day, and retired ones refused', async () => {
  const pair = await generateKeyPair('ES256');
  const key = { ...(await exportJWK(pair.publicKey)), alg: 'ES256', kid: 'k', expired_at: null as number | null };
  let asked = 0;
  let clock = Date.now();
  const verify = createWebhookVerifier({
    webhookVerificationKeyGet: async () => { asked++; return { data: { key: { ...key } } }; },
  } as unknown as Plaid, () => clock);
  const body = Buffer.from('{}');
  const jwt = await new SignJWT({ request_body_sha256: sha256(body).toString('hex') })
    .setProtectedHeader({ alg: 'ES256', kid: 'k' }).setIssuedAt().sign(pair.privateKey);

  await verify(jwt, body);
  await verify(jwt, body);
  assert.equal(asked, 1);
  key.expired_at = Math.floor(clock / 1000) - 1; // retired just after it was cached
  clock += 23 * 3_600_000;
  await verify(jwt, body);
  clock += 2 * 3_600_000;
  await assert.rejects(verify(jwt, body), { status: 401 });
  assert.equal(asked, 2);
  await assert.rejects(verify(jwt, body), { status: 401 });
  // A key that is going to expire works until then, also from the cache.
  key.expired_at = Math.floor(clock / 1000) + 25 * 3600 + 60;
  clock += 25 * 3_600_000;
  await verify(jwt, body);
  clock += 120_000;
  await assert.rejects(verify(jwt, body), { status: 401 });
  assert.equal(asked, 3);
});

describe('permission withdrawn', { skip }, () => {
  let h: Harness;
  let fake: ReturnType<typeof fakePlaid>;
  let connection: string;
  const drain = async () => {
    await h.worker.stop();
    await h.worker.drain();
  };
  const row = async () => (await h.admin.query('SELECT * FROM connections')).rows[0];
  const listed = async () => (await h.call(ALICE, 'GET', '/connections')).body.connections;
  const link = async () => {
    const res = await h.call(ALICE, 'POST', '/connections', { public_token: 'p' });
    await drain();
    return res.body.id as string;
  };
  const revoke = () => fake.webhook(h, {
    webhook_type: 'ITEM', webhook_code: 'USER_PERMISSION_REVOKED', item_id: `item-${fake.state.item}`,
    error: { error_code: 'USER_PERMISSION_REVOKED' },
  });
  const events = async (event: string) =>
    (await h.admin.query('SELECT connection_id FROM security_events WHERE event = $1', [event])).rows.map((r) => r.connection_id);
  const cleanup = () => dailyCleanup({ db: h.db, tokenKeys: h.config.tokenKeys, plaids: { sandbox: fake.plaid } });

  before(async () => {
    fake = fakePlaid();
    h = await startHarness(new Proxy({} as any, { get: (_t, name) => (fake.plaid as any)[name] }));
    await h.acceptTerms(ALICE);
  });
  beforeEach(async () => {
    await h.worker.stop();
    fake = fakePlaid();
    await h.admin.query('TRUNCATE connections, visits, security_events CASCADE');
    connection = await link();
  });
  after(() => h.stop());

  test('fetching stops at once and the bank says when its data goes; repeats change nothing', async () => {
    assert.equal(await revoke(), 200);
    const [item] = await listed();
    assert.equal(item.status, 'revoked');
    assert.equal(Math.round((Date.parse(item.erase_after) - Date.now()) / 86_400_000), 30);
    await h.admin.query("UPDATE connections SET revoked_at = now() - interval '10 days', refreshed_at = now() - interval '10 days', last_attempt_at = NULL");
    await revoke();
    for (const [type, code] of [['ITEM', 'LOGIN_REPAIRED'], ['ITEM', 'PENDING_DISCONNECT'], ['TRANSACTIONS', 'DEFAULT_UPDATE']]) {
      await fake.webhook(h, { webhook_type: type, webhook_code: code, item_id: 'item-1' });
    }
    await fake.webhook(h, { webhook_type: 'ITEM', webhook_code: 'ERROR', item_id: 'item-1', error: { error_code: 'ITEM_LOGIN_REQUIRED' } });
    assert.equal(Math.round((Date.parse((await listed())[0].erase_after) - Date.now()) / 86_400_000), 20, 'the clock keeps running');
    assert.deepEqual(await events('bank_permission_revoked'), [connection]);

    const calls = fake.calls.accountsGet!.length;
    assert.deepEqual((await h.call(ALICE, 'POST', '/visits')).body, { refreshing: 0 });
    await drain();
    const { id } = (await h.call(ALICE, 'GET', '/accounts')).body.accounts[0];
    for (const path of [`/connections/${connection}/refresh`, `/accounts/${id}/refresh`, `/accounts/${id}/history`]) {
      assert.equal((await h.call(ALICE, 'POST', path)).status, 409, path);
    }
    assert.equal((await h.call(ALICE, 'GET', `/accounts/${id}/transactions`)).body.older_available, false);
    assert.equal(fake.calls.accountsGet!.length, calls);
  });

  test('withdrawal is also noticed when Plaid refuses a fetch', async () => {
    for (const code of ['USER_PERMISSION_REVOKED', 'ITEM_NOT_FOUND']) {
      await h.admin.query("UPDATE connections SET status = 'ok', refreshed_at = NULL, last_attempt_at = NULL");
      fake.state.fail = code;
      await h.call(ALICE, 'POST', '/visits');
      await drain();
      assert.equal((await row()).status, 'revoked', code);
    }
  });

  test('withdrawn while a fetch runs: nothing more is stored', async () => {
    await h.admin.query("UPDATE connections SET refreshed_at = NULL, last_attempt_at = NULL");
    fake.state.checking = 7777;
    fake.state.before = async (name) => {
      if (name === 'recurring') await revoke();
    };
    await h.call(ALICE, 'POST', '/visits');
    await drain();
    const c = await row();
    assert.deepEqual([c.status, c.lease_until], ['revoked', null]);
    assert.equal((await h.admin.query('SELECT 1 FROM accounts WHERE current_cents = 777700')).rowCount, 0);
  });

  test('reconnecting works when Plaid allows it', async () => {
    await revoke();
    assert.equal((await h.call(ALICE, 'POST', '/connections/link-token', { connection_id: connection })).status, 200);
    assert.equal((await h.call(ALICE, 'POST', `/connections/${connection}/reconnected`)).status, 204);
    await drain();
    const [item] = await listed();
    assert.deepEqual([item.status, item.erase_after], ['ok', null]);
    // A later withdrawal gets its own 30 days.
    await revoke();
    assert.equal(Math.round((Date.parse((await listed())[0].erase_after) - Date.now()) / 86_400_000), 30);
  });

  test('when Plaid refuses to repair it, linking anew replaces it', async () => {
    await revoke();
    fake.state.failing.linkTokenCreate = 'ITEM_NOT_FOUND';
    const refused = await h.call(ALICE, 'POST', '/connections/link-token', { connection_id: connection });
    assert.deepEqual([refused.status, refused.body.code], [424, 'relink_required']);
    fake.state.accounts = fake.state.accounts.map((a) => ({ ...a, account_id: `new-${a.account_id}` }));
    fake.state.transactions = [];
    fake.state.failing.itemRemove = 'ITEM_NOT_FOUND';
    const fresh = await link();
    assert.deepEqual((await listed()).map((c: any) => [c.id, c.status]), [[fresh, 'ok']]);
    assert.equal((await h.call(ALICE, 'GET', '/accounts')).body.accounts.length, 4, 'balances are not doubled');
  });

  test('Plaid refusing to repair a connection is itself a sign that permission was withdrawn', async () => {
    assert.equal((await row()).status, 'ok');
    fake.state.failing.linkTokenCreate = 'ITEM_NOT_FOUND';
    const refused = await h.call(ALICE, 'POST', '/connections/link-token', { connection_id: connection });
    assert.deepEqual([refused.status, refused.body.code], [424, 'relink_required']);
    assert.equal((await listed())[0].status, 'revoked');
    assert.deepEqual(await events('bank_permission_revoked'), [connection]);
    const fresh = await link();
    assert.deepEqual((await listed()).map((c: any) => [c.id, c.status]), [[fresh, 'ok']]);
  });

  test('removing works whatever Plaid says about access that has already ended', async () => {
    for (const code of ['ITEM_NOT_FOUND', 'USER_PERMISSION_REVOKED']) {
      await revoke();
      fake.state.failing.itemRemove = code;
      assert.equal((await h.call(ALICE, 'DELETE', `/connections/${(await row()).id}`)).status, 204, code);
      assert.equal((await h.admin.query('SELECT 1 FROM accounts')).rowCount, 0);
      fake.state.failing.itemRemove = undefined;
      await link();
    }
  });

  test('it is erased after 30 days without an answer, once access has ended at Plaid', async () => {
    await revoke();
    await h.admin.query("UPDATE connections SET revoked_at = now() - interval '29 days 23 hours'");
    await cleanup();
    assert.ok(await row());
    await h.admin.query("UPDATE connections SET revoked_at = now() - interval '30 days 1 minute'");
    fake.state.failing.itemRemove = 'INTERNAL_SERVER_ERROR';
    await cleanup();
    assert.ok(await row(), 'tried again the next day');
    fake.state.failing.itemRemove = undefined;
    await cleanup();
    assert.equal(await row(), undefined);
    assert.equal(fake.calls.itemRemove!.at(-1).access_token, 'access-secret');
    assert.deepEqual(await events('bank_removed'), [connection]);
  });

  test('an old connection that is not withdrawn is left alone', async () => {
    await h.admin.query("UPDATE connections SET status = 'login_required', revoked_at = now() - interval '90 days'");
    await cleanup();
    assert.ok(await row());
  });

  test('one withdrawn account goes, and stays gone while Plaid still lists it', async () => {
    fake.state.transactions.push(txn('sav-1', 5, day(-2), { account_id: 'sav-2222' }));
    const names = async () => (await h.call(ALICE, 'GET', '/accounts')).body.accounts.map((a: any) => a.subtype).sort();
    const revokeAccount = () => fake.webhook(h, { webhook_type: 'ITEM', webhook_code: 'USER_ACCOUNT_REVOKED', item_id: 'item-1', account_id: 'sav-2222' });
    const refetch = async () => {
      await h.admin.query('UPDATE connections SET refreshed_at = NULL, last_attempt_at = NULL');
      await h.call(ALICE, 'POST', '/visits');
      await drain();
    };
    await refetch();
    assert.equal((await names()).length, 4);

    assert.equal(await revokeAccount(), 200);
    assert.equal(await revokeAccount(), 200);
    assert.deepEqual(await names(), ['checking', 'credit card', 'student']);
    assert.equal((await h.admin.query("SELECT 1 FROM transactions WHERE plaid_transaction_id = 'sav-1'")).rowCount, 0);
    fake.ranges();
    await refetch();
    assert.deepEqual(await names(), ['checking', 'credit card', 'student']);
    assert.ok(fake.ranges().every(([, , ids]) => !ids.includes('sav-2222')));
    assert.equal((await row()).status, 'ok');

    // Withdrawn while a fetch that includes it is running.
    await h.call(ALICE, 'POST', `/connections/${connection}/reconnected`);
    let sent = false;
    fake.state.before = async (name) => {
      if (name !== 'recurring' || sent) return;
      sent = true;
      await revokeAccount();
    };
    await h.admin.query('UPDATE connections SET fetch_at = now()');
    await drain();
    assert.ok(sent);
    assert.deepEqual(await names(), ['checking', 'credit card', 'student']);

    await h.call(ALICE, 'POST', `/connections/${connection}/reconnected`);
    await h.admin.query('UPDATE connections SET fetch_at = now()');
    await drain();
    assert.equal((await names()).length, 4, 'shared again by the user');
  });
});
