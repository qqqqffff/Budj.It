import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Plaid } from '../src/plaid/client.js';
import { TERMS, TERMS_SHA256 } from '../src/terms.js';
import { ALICE, BOB, type Harness, skip, startHarness } from './harness.js';

test('changing the terms needs a new version', () => {
  // Changed the wording? Set a new TERMS.version, then update both lines here.
  // Never keep the version: existing acceptances are for the old text.
  assert.equal(TERMS.version, '2027-01-01');
  assert.equal(TERMS_SHA256, '19e44fef91c010dc48d6f3009adc860ccb1b80f6cefb2d43df7e28c88579c872');
});

describe('accepting the terms before linking a bank', { skip }, () => {
  let h: Harness;
  const calls: string[] = [];
  const record = (name: string, data: unknown) => async () => {
    calls.push(name);
    return { data };
  };
  before(async () => {
    h = await startHarness({
      linkTokenCreate: record('linkTokenCreate', { link_token: 'link-1' }),
      itemPublicTokenExchange: record('exchange', { access_token: 'secret', item_id: 'item-t' }),
      accountsGet: record('accountsGet', { accounts: [], item: { institution_id: 'ins_1', institution_name: 'First Bank', products: [], billed_products: [] } }),
      itemRemove: record('itemRemove', {}),
    } as unknown as Plaid);
  });
  after(() => h.stop());

  const link = (user: string) => h.call(user, 'POST', '/connections/link-token', { kind: 'bank' });
  const exchange = (user: string) => h.call(user, 'POST', '/connections', { public_token: 'p' });

  test('the text is public; accepting it needs a signed-in user', async () => {
    const res = await fetch(`${h.url}/terms`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, TERMS);
    assert.deepEqual(body.documents.map((d: { title: string }) => d.title), ['Security program', 'Security review, December 2026']);
    assert.equal((await fetch(`${h.url}/terms/acceptance`)).status, 401);
    assert.equal((await fetch(`${h.url}/terms/acceptance`, { method: 'POST' })).status, 401);
  });

  test('neither step of linking reaches Plaid before acceptance', async () => {
    assert.deepEqual((await h.call(ALICE, 'GET', '/terms/acceptance')).body, { version: TERMS.version, accepted_at: null });
    for (const res of [await link(ALICE), await exchange(ALICE),
      await h.call(ALICE, 'POST', '/connections/link-token', { connection_id: ALICE, choose_accounts: true })]) {
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'terms_required');
    }
    assert.deepEqual(calls, []);
  });

  test('only the version that was shown can be accepted', async () => {
    const stale = await h.call(ALICE, 'POST', '/terms/acceptance', { version: '2020-01-01' });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'terms_changed');
    assert.equal((await h.call(ALICE, 'POST', '/terms/acceptance', {})).status, 400);
    assert.equal((await link(ALICE)).status, 403);
  });

  test('acceptance is recorded once, for that user only, and opens linking', async () => {
    const first = await h.acceptTerms(ALICE);
    assert.equal(first.status, 200);
    assert.ok(Date.parse(first.body.accepted_at));
    assert.equal((await h.acceptTerms(ALICE)).body.accepted_at, first.body.accepted_at, 'the first date stays');
    const { rows } = await h.admin.query('SELECT user_id, version, content_sha256 FROM terms_acceptances');
    assert.deepEqual(rows, [{ user_id: ALICE, version: TERMS.version, content_sha256: TERMS_SHA256 }]);
    assert.equal((await link(ALICE)).status, 200);
    assert.equal((await exchange(ALICE)).status, 201);
    assert.equal((await link(BOB)).status, 403);
  });

  test('a new version asks again, but data stays readable and removable', async () => {
    await h.admin.query("UPDATE terms_acceptances SET version = '2020-01-01'");
    assert.equal((await link(ALICE)).body.code, 'terms_required');
    const { connections } = (await h.call(ALICE, 'GET', '/connections')).body;
    assert.equal(connections.length, 1);
    assert.equal((await h.call(ALICE, 'DELETE', `/connections/${connections[0].id}`)).status, 204);
  });

  test('the API cannot rewrite a record; export shows it and erasing removes it', async () => {
    await assert.rejects(h.db.query('UPDATE terms_acceptances SET accepted_at = now()'), { code: '42501' });
    assert.equal((await h.call(ALICE, 'GET', '/me/export')).body.terms_acceptances.length, 1);
    assert.equal((await h.call(ALICE, 'DELETE', '/me')).status, 200);
    assert.equal((await h.admin.query('SELECT * FROM terms_acceptances')).rowCount, 0);
  });
});
