import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { dailyCleanup } from '../src/maintenance.js';
import { fakePlaid } from './fake-plaid.js';
import { ALICE, BOB, type Harness, skip, startHarness } from './harness.js';

describe('security events for bank data', { skip }, () => {
  let h: Harness;
  const fake = fakePlaid();
  const lines: string[] = [];
  const { log, error, warn } = console;
  before(async () => {
    h = await startHarness(fake.plaid);
    for (const name of ['log', 'error', 'warn'] as const) console[name] = (...args: unknown[]) => void lines.push(args.join(' '));
    await h.acceptTerms(ALICE);
  });
  after(async () => {
    Object.assign(console, { log, error, warn });
    await h.stop();
  });

  test('each is recorded once, with ids only', async () => {
    const link = async () => {
      const { id } = (await h.call(ALICE, 'POST', '/connections', { public_token: 'public-secret' })).body;
      await h.worker.stop();
      await h.worker.drain();
      return id as string;
    };
    const first = await link();
    fake.state.fail = 'ITEM_LOGIN_REQUIRED';
    assert.equal((await h.call(ALICE, 'POST', `/connections/${first}/refresh`)).status, 409); // logs a failure
    fake.state.fail = undefined;
    await h.call(ALICE, 'POST', `/connections/${first}/reconnected`);
    await h.worker.stop();
    await fake.webhook(h, { webhook_type: 'ITEM', webhook_code: 'USER_PERMISSION_REVOKED', item_id: 'item-1' });
    await h.call(ALICE, 'DELETE', `/connections/${first}`);
    assert.equal((await h.call(BOB, 'DELETE', `/connections/${first}`)).status, 404); // changes nothing, records nothing
    const second = await link();
    const exported = JSON.stringify((await h.call(ALICE, 'GET', '/me/export')).body);
    assert.ok(exported.includes('First Bank'));
    const { rows: [c] } = await h.admin.query("SELECT encode(access_token_enc, 'hex') AS sealed FROM connections");
    for (const secret of ['access-secret', 'access_token', c.sealed, 'item-2']) assert.ok(!exported.includes(secret), secret);
    await h.call(ALICE, 'DELETE', '/me');
    await h.call(BOB, 'POST', '/visits');
    await h.admin.query("UPDATE visits SET last_visit_at = now() - interval '366 days'");
    await dailyCleanup({ db: h.db, tokenKeys: h.config.tokenKeys, plaids: { sandbox: fake.plaid } });

    const { rows } = await h.admin.query(
      "SELECT event, user_id, connection_id, host(ip) AS ip FROM security_events WHERE event <> 'terms_accepted' ORDER BY id");
    const by = (event: string, connection_id: string | null, ip: string | null = '127.0.0.1', user_id = ALICE) => ({ event, user_id, connection_id, ip });
    assert.deepEqual(rows, [
      by('bank_linked', first), by('bank_reconnected', first),
      by('bank_permission_revoked', first, null), // the webhook's address is Plaid's
      by('bank_removed', first), by('bank_linked', second), by('data_exported', null),
      by('bank_removed', second), by('data_erased', null), by('inactive_erased', null, null, BOB),
    ]);
    const printed = lines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).filter((e) => e.security_event !== 'terms_accepted');
    assert.deepEqual(printed.map((e) => [e.security_event, e.connection_id ?? null]), rows.map((r) => [r.event, r.connection_id]));

    // Without the row number, which is only a count.
    const table = JSON.stringify((await h.admin.query("SELECT to_jsonb(e) - 'id' AS e FROM security_events e")).rows);
    const private_ = ['First Bank', 'ins_1', 'access-secret', 'public-secret', 'link-1', 'item-1', 'item-2', 'chk-1111',
      'checking', 'savings', 'coffee', '100000', '1000', '5000', '12000', 'alice'];
    for (const word of private_) {
      // Amounts are looked for as whole numbers: ids and times are full of digits.
      const pattern = new RegExp(/^\d+$/.test(word) ? `(?<![\\w-.:])${word}(?![\\w-.:])` : word);
      assert.ok(!pattern.test(table), `${word} in the table`);
      // Every line, not only the events.
      assert.deepEqual(lines.filter((l) => pattern.test(l)), [], `${word} in the log`);
    }
  });

  test('searches, exports and erasures are limited per user', async () => {
    const until429 = async (method: string, path: string, user: string) => {
      for (let n = 0; ; n++) if ((await h.call(user, method, path)).status === 429 || n > 50) return n;
    };
    const user = (n: number) => `55555555-5555-4555-8555-00000000000${n}`;
    assert.equal(await until429('GET', '/connections/institutions?q=first', user(1)), 30);
    assert.equal(fake.calls.institutions!.length, 30);
    assert.equal(await until429('GET', '/me/export', user(1)), 5);
    assert.equal(await until429('DELETE', '/me', user(1)), 5);
    assert.equal((await h.call(user(2), 'GET', '/connections/institutions?q=first')).status, 200, 'others are not affected');
    assert.equal((await h.call(user(2), 'GET', '/me/export')).status, 200);
  });
});
