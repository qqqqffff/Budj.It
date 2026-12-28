import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { windowStart } from '../src/plaid/refresh.js';
import { day, fakePlaid, txn } from './fake-plaid.js';
import { ALICE, BOB, type Harness, skip, startHarness } from './harness.js';

const CASH = ['chk-1111', 'sav-2222', 'crd-3333', 'stu-4444'];

test('the range asked for: 90 days, then 14, then as far back as was missed', () => {
  const today = '2026-12-23';
  const start = (transactions_through: string | null, pending_since: string | null = null) =>
    windowStart(today, { transactions_through, pending_since });
  assert.equal(windowStart(today, undefined), '2026-09-24');
  assert.equal(start(null), '2026-09-24');
  assert.equal(start('2026-12-22'), '2026-12-09');
  assert.equal(start('2026-12-16'), '2026-12-09', '7 days of overlap still fit in 14');
  assert.equal(start('2026-11-13'), '2026-11-06', 'away for 40 days: 7 days before the last fetch');
  assert.equal(start('2020-01-01'), '2025-12-23', 'never more than a year');
  assert.equal(start('2026-12-22', '2026-12-01'), '2026-12-01', 'a pending transaction is followed until it posts');
  assert.equal(start('2026-12-22', '2026-12-20'), '2026-12-09');
});

describe('fetching bank data', { skip }, () => {
  let h: Harness;
  let fake: ReturnType<typeof fakePlaid>;
  let connection: string;
  const drain = async () => {
    await h.worker.stop(); // waits for whatever a request started
    await h.worker.drain();
  };
  const visit = async (user = ALICE) => {
    const res = await h.call(user, 'POST', '/visits');
    await drain();
    return res;
  };
  const set = (sql: string) => h.admin.query(`UPDATE connections SET ${sql}`);
  const fetches = () => fake.calls.accountsGet?.length ?? 0;
  const row = async () => (await h.admin.query('SELECT * FROM connections')).rows[0];
  const stored = async () => (await h.admin.query('SELECT plaid_transaction_id AS id FROM transactions ORDER BY 1')).rows.map((r) => r.id);
  const accountId = async (plaid: string) =>
    (await h.admin.query('SELECT id FROM accounts WHERE plaid_account_id = $1', [plaid])).rows[0].id;
  const link = async () => {
    connection = (await h.call(ALICE, 'POST', '/connections', { public_token: 'p' })).body.id;
    await drain();
  };
  /** As if the last successful fetch was some days ago. */
  const away = async (days: number) => {
    await set(`refreshed_at = now() - interval '${days} days', last_attempt_at = now() - interval '${days} days', accept_updates_until = NULL`);
    await h.admin.query('UPDATE accounts SET transactions_through = $1, manual_refreshed_at = NULL', [day(-days)]);
  };

  before(async () => {
    fake = fakePlaid();
    // One harness for all, with the fake's insides replaced for each test.
    h = await startHarness(new Proxy({} as any, { get: (_t, name) => (fake.plaid as any)[name] }));
    await h.acceptTerms(ALICE);
    await h.acceptTerms(BOB);
  });
  beforeEach(async () => {
    await h.worker.stop();
    fake = fakePlaid();
    await h.admin.query('TRUNCATE connections, visits CASCADE');
  });
  after(() => h.stop());

  describe('visits', () => {
    test('nothing is fetched without a visit, whatever the old daily schedule says', async () => {
      await link();
      await away(3);
      await set("next_refresh_at = now() - interval '2 days'");
      const before = fetches();
      await drain();
      assert.equal(fetches(), before);
      await visit(BOB);
      assert.equal(fetches(), before, "another user's visit does not count");

      assert.deepEqual((await visit()).body, { refreshing: 1 });
      assert.equal(fetches(), before + 1);
      assert.deepEqual((await visit()).body, { refreshing: 0 });
      assert.equal(fetches(), before + 1, 'once per 24 hours');
      await set("refreshed_at = now() - interval '23 hours', last_attempt_at = now() - interval '23 hours'");
      await visit();
      assert.equal(fetches(), before + 1);
      await set("refreshed_at = now() - interval '25 hours', last_attempt_at = now() - interval '25 hours'");
      await Promise.all([h.call(ALICE, 'POST', '/visits'), h.call(ALICE, 'POST', '/visits')]);
      await Promise.all([h.worker.drain(), h.worker.drain()]);
      assert.equal(fetches(), before + 2);
    });

    test('a failed fetch waits for a visit at least an hour later', async () => {
      await link();
      await away(2);
      fake.state.fail = 'INSTITUTION_DOWN';
      const before = fetches();
      await visit();
      assert.equal(fetches(), before + 1);
      assert.equal((await row()).status, 'error');
      assert.equal((await row()).fetch_at, null);
      await drain();
      assert.deepEqual((await visit()).body, { refreshing: 0 });
      assert.equal(fetches(), before + 1, 'neither in the background nor on every page load');
      await set("last_attempt_at = now() - interval '61 minutes'");
      fake.state.fail = undefined;
      await drain();
      assert.equal(fetches(), before + 1);
      await visit();
      assert.equal(fetches(), before + 2);
      assert.equal((await row()).status, 'ok');
    });

    test('lists say when a refresh is under way', async () => {
      await link();
      const flags = async () => [
        (await h.call(ALICE, 'GET', '/connections')).body.connections[0].refreshing,
        (await h.call(ALICE, 'GET', '/overview')).body.connections[0].refreshing,
        (await h.call(ALICE, 'GET', `/accounts/${await accountId('chk-1111')}`)).body.refresh.refreshing,
      ];
      assert.deepEqual(await flags(), [false, false, false]);
      await set("lease_until = now() + interval '1 minute'");
      assert.deepEqual(await flags(), [true, true, true]);
      const item = (await h.call(ALICE, 'GET', '/connections')).body.connections[0];
      assert.ok(!('next_refresh_at' in item));
      assert.equal(item.erase_after, null);
    });
  });

  describe('the first load', () => {
    test('banks are linked with a year of history, and 90 days are fetched', async () => {
      await h.call(ALICE, 'POST', '/connections/link-token', { kind: 'bank' });
      assert.deepEqual(fake.calls.linkTokenCreate!.at(-1).transactions, { days_requested: 365 });
      fake.state.transactions.push(txn('d90', 1, day(-90)), txn('d91', 1, day(-91)));
      fake.state.accounts.push({ ...fake.state.accounts[0]!, account_id: 'inv-5555', type: 'investment', subtype: 'ira' });
      await link();
      assert.deepEqual(fake.ranges(), [[day(-90), day(0), CASH]], 'not asked for investments, which have no transactions');
      assert.deepEqual(await stored(), ['coffee', 'd90', 'loanpay', 'old']);
      assert.equal((await row()).fetch_at, null, 'history is in: nothing more to wait for');
    });

    test('waits for Plaid to collect the history, and its webhook ends the wait', async () => {
      fake.state.history = 'none';
      await link();
      let c = (await h.call(ALICE, 'GET', '/connections')).body.connections[0];
      assert.equal(c.status, 'ok', 'not ready is not an error');
      assert.deepEqual(c.notices, []);
      assert.equal(c.refreshing, true);
      assert.equal(c.accounts.length, 4);
      const page = async () => (await h.call(ALICE, 'GET', `/accounts/${await accountId('chk-1111')}/transactions`)).body;
      assert.deepEqual(await page(), { transactions: [], stored_from: null, older_available: false });

      fake.state.history = 'initial';
      assert.equal(await fake.webhook(h, { webhook_type: 'TRANSACTIONS', webhook_code: 'INITIAL_UPDATE', item_id: 'item-1' }), 200);
      await drain();
      assert.deepEqual(await stored(), ['coffee', 'loanpay'], 'the last 30 days show early');
      assert.equal((await page()).stored_from, null, 'but do not pass for the full 90');
      assert.equal((await h.call(ALICE, 'POST', `/accounts/${await accountId('chk-1111')}/history`)).status, 409);

      fake.state.history = 'complete';
      assert.equal(await fake.webhook(h, { webhook_type: 'TRANSACTIONS', webhook_code: 'HISTORICAL_UPDATE', item_id: 'item-1' }), 200);
      await drain();
      assert.deepEqual(await stored(), ['coffee', 'loanpay', 'old']);
      assert.equal((await page()).stored_from, day(-90));
      assert.equal((await row()).fetch_at, null);
      assert.ok(fake.ranges().every(([start]) => start === day(-90)), 'every look covers all 90 days');
    });

    test('a webhook that arrives during a fetch is not lost', async () => {
      fake.state.history = 'initial';
      fake.state.transactions = [txn('coffee', 4.5, day(0)), txn('old', 20, day(-60))];
      let sent = false;
      fake.state.before = async (name) => {
        if (name !== 'recurring' || sent) return; // after the transactions were read
        sent = true;
        fake.state.history = 'complete';
        await fake.webhook(h, { webhook_type: 'TRANSACTIONS', webhook_code: 'HISTORICAL_UPDATE', item_id: 'item-1' });
      };
      await link();
      assert.deepEqual(await stored(), ['coffee', 'old']);
    });

    test('without a webhook it looks five more times, then stops', async () => {
      fake.state.history = 'none';
      await link();
      const waits = [];
      for (;;) {
        const { fetch_at } = await row();
        if (!fetch_at) break;
        waits.push(Math.round((fetch_at - Date.now()) / 60_000));
        const before = fetches();
        await drain();
        assert.equal(fetches(), before, 'not before its time');
        await set('fetch_at = now()');
        await drain();
        assert.equal(fetches(), before + 1);
      }
      assert.deepEqual(waits, [1, 2, 5, 15, 60]);
      fake.state.history = 'complete';
      await away(1.5);
      await h.admin.query('UPDATE accounts SET transactions_through = NULL');
      fake.ranges();
      await visit();
      assert.deepEqual(fake.ranges(), [[day(-90), day(0), CASH]], 'the next visit still gets the full 90 days');
      assert.deepEqual(await stored(), ['coffee', 'loanpay', 'old']);
    });

    test('an account added later gets 90 days while the others get 14', async () => {
      const added = fake.state.accounts.pop()!;
      await link();
      fake.state.accounts.push(added);
      fake.state.transactions.push(txn('tuition', 9, day(-80), { account_id: added.account_id }));
      fake.ranges();
      await set("refreshed_at = now() - interval '6 minutes'");
      assert.equal((await h.call(ALICE, 'POST', `/connections/${connection}/reconnected`)).status, 204);
      await drain();
      assert.deepEqual(fake.ranges(), [[day(-14), day(0), CASH.slice(0, 3)], [day(-90), day(0), ['stu-4444']]]);
      assert.ok((await stored()).includes('tuition'));
      assert.equal((await row()).fetch_at, null);
    });
  });

  describe('after that', () => {
    beforeEach(async () => {
      await link();
      fake.ranges();
    });

    test('14 days a day, or back to a week before the last fetch', async () => {
      await away(2);
      await visit();
      assert.deepEqual(fake.ranges(), [[day(-14), day(0), CASH]]);
      fake.state.transactions.push(txn('missed', 5, day(-30)));
      await away(40);
      await visit();
      assert.deepEqual(fake.ranges(), [[day(-47), day(0), CASH]]);
      assert.deepEqual(await stored(), ['coffee', 'loanpay', 'missed', 'old']);
    });

    test('days Plaid itself had not received yet are asked for again', async () => {
      // The bank was unreachable for Plaid for 40 days; a fetch then succeeds with old data.
      await away(40);
      fake.state.updated = new Date(Date.now() - 40 * 86_400_000).toISOString();
      await visit();
      fake.ranges();
      fake.state.updated = new Date().toISOString();
      fake.state.transactions.push(txn('late', 5, day(-30)));
      await set("refreshed_at = now() - interval '2 days', last_attempt_at = now() - interval '2 days'");
      await visit();
      assert.deepEqual(fake.ranges(), [[day(-47), day(0), CASH]]);
      assert.ok((await stored()).includes('late'));
    });

    test('the range is replaced: pending ones post under a new ID, the rest stays', async () => {
      const pending = (id: string, date: string) => txn(id, 10, date, { pending: true });
      const elsewhere = txn('savings', 1, day(-3), { account_id: 'sav-2222' });
      fake.state.transactions.push(pending('hold-1', day(-3)), pending('hold-2', day(-3)), elsewhere);
      await away(2);
      await visit();
      assert.deepEqual(await stored(), ['coffee', 'hold-1', 'hold-2', 'loanpay', 'old', 'savings']);
      const id = async () => (await h.admin.query("SELECT id FROM transactions WHERE plaid_transaction_id = 'savings'")).rows[0].id;
      const kept = await id();

      // hold-1 posts with a tip, hold-2 is dropped. Plaid also forgets something outside the range.
      fake.state.transactions = fake.state.transactions.filter((t) => !['hold-1', 'hold-2', 'old', 'savings'].includes(t.transaction_id));
      fake.state.transactions.push(txn('posted-1', 12, day(-1)));
      fake.ranges();
      const checking = await accountId('chk-1111');
      assert.equal((await h.call(ALICE, 'POST', `/accounts/${checking}/refresh`)).status, 200);
      assert.deepEqual(fake.ranges(), [[day(-14), day(0), ['chk-1111']]]);
      assert.deepEqual(await stored(), ['coffee', 'loanpay', 'old', 'posted-1', 'savings'], 'other accounts and older days untouched');
      assert.equal(await id(), kept);
      assert.equal((await h.admin.query("SELECT amount_cents FROM transactions WHERE plaid_transaction_id = 'posted-1'")).rows[0].amount_cents, 1200);

      await away(2);
      await visit();
      assert.deepEqual(await stored(), ['coffee', 'loanpay', 'old', 'posted-1']);
    });

    test('a transaction pending for weeks does not stay beside its posted version', async () => {
      fake.state.transactions.push(txn('hotel', 100, day(-13), { pending: true }));
      await away(2);
      await visit();
      await h.admin.query("UPDATE transactions SET date = $1 WHERE plaid_transaction_id = 'hotel'", [day(-20)]);
      fake.state.transactions = fake.state.transactions.filter((t) => t.transaction_id !== 'hotel');
      fake.state.transactions.push(txn('hotel-posted', 110, day(0)));
      fake.ranges();
      await away(2);
      await visit();
      assert.deepEqual(fake.ranges(), [[day(-20), day(0), ['chk-1111']], [day(-14), day(0), CASH.slice(1)]]);
      assert.deepEqual(await stored(), ['coffee', 'hotel-posted', 'loanpay', 'old']);
    });

    test('nothing is lost or deleted when the list shifts between pages', async () => {
      const many = Array.from({ length: 1100 }, (_, i) => txn(`m${String(i).padStart(4, '0')}`, 1, day(-1 - Math.floor(i / 100))));
      fake.state.transactions = [...many];
      const shift = (change: () => void) => {
        let done = false;
        fake.state.before = (name, r) => {
          if (name !== 'transactions' || r.options.offset !== 500 || done) return;
          done = true;
          change();
        };
      };
      // One leaves the page already read: the next would skip one, and the total drops.
      shift(() => fake.state.transactions.shift());
      await away(2);
      await visit();
      const left = many.slice(1).map((t) => t.transaction_id);
      assert.deepEqual(await stored(), [...left, 'loanpay', 'old'].sort());
      // One arrives and the oldest leaves: the total is the same, but one comes twice.
      shift(() => {
        fake.state.transactions.pop();
        fake.state.transactions.unshift(txn('new', 1, day(0)));
      });
      await away(2);
      await visit();
      assert.deepEqual(await stored(), [...left.slice(0, -1), 'loanpay', 'new', 'old'].sort());

      let shifts = 99;
      await away(2);
      const before = await stored();
      fake.state.before = (name, r) => {
        if (name === 'transactions' && r.options.offset === 500) fake.state.transactions.unshift(txn(`x${shifts--}`, 1, day(0)));
      };
      await visit();
      assert.equal((await row()).status, 'error');
      assert.deepEqual(await stored(), before, 'an unreadable list changes nothing');
    });

    test('webhooks fetch only just after linking, reconnecting or a refresh', async () => {
      await set('accept_updates_until = NULL');
      const send = async (webhook_code: string, type = 'TRANSACTIONS') => {
        const before = fetches();
        assert.equal(await fake.webhook(h, { webhook_type: type, webhook_code, item_id: 'item-1' }), 200);
        await drain();
        return fetches() - before;
      };
      const codes = ['INITIAL_UPDATE', 'HISTORICAL_UPDATE', 'DEFAULT_UPDATE', 'TRANSACTIONS_REMOVED'];
      for (const code of [...codes, 'SYNC_UPDATES_AVAILABLE']) assert.equal(await send(code), 0, code);
      assert.equal(await send('LOGIN_REPAIRED', 'ITEM'), 0);

      assert.equal((await h.call(ALICE, 'POST', `/connections/${connection}/refresh`)).status, 204);
      for (const code of codes) assert.equal(await send(code), 1, code);
      assert.equal(await send('SYNC_UPDATES_AVAILABLE'), 0);
      await set("accept_updates_until = accept_updates_until - interval '15 minutes'");
      assert.equal(await send('DEFAULT_UPDATE'), 0);
    });
  });

  describe('load older', () => {
    let checking: string;
    const older = (user = ALICE) => h.call(user, 'POST', `/accounts/${checking}/history`);
    beforeEach(async () => {
      fake.state.transactions.push(
        txn('d100', 1, day(-100)), txn('d200', 1, day(-200)), txn('d300', 1, day(-300)), txn('d365', 1, day(-365)),
        txn('d366', 1, day(-366)), txn('savings', 1, day(-100), { account_id: 'sav-2222' }));
      await link();
      fake.ranges();
      checking = await accountId('chk-1111');
    });

    test('goes back 90 days at a time for one account, up to a year', async () => {
      const get = (query = '') => h.call(ALICE, 'GET', `/accounts/${checking}/transactions${query}`);
      const first = (await get()).body;
      assert.equal(first.stored_from, day(-90));
      assert.equal(first.older_available, true);
      assert.deepEqual(first.transactions.map((t: any) => t.name), ['coffee', 'loanpay', 'old']);
      assert.deepEqual((await get(`?from=${day(-20)}`)).body.transactions.map((t: any) => t.name), ['coffee', 'loanpay']);
      assert.equal((await get('?from=yesterday')).status, 400);

      const steps = [];
      let last;
      do {
        last = await older();
        assert.equal(last.status, 200);
        steps.push(last.body.stored_from);
      } while (last.body.older_available);
      assert.deepEqual(steps, [day(-180), day(-270), day(-360), day(-365)]);
      const only = ['chk-1111'];
      assert.deepEqual(fake.ranges(), [
        [day(-180), day(-91), only], [day(-270), day(-181), only], [day(-360), day(-271), only], [day(-365), day(-361), only]]);
      assert.deepEqual(last.body.transactions.map((t: any) => t.name), ['coffee', 'loanpay', 'old', 'd100', 'd200', 'd300', 'd365']);

      assert.equal((await older()).status, 200);
      assert.deepEqual(fake.ranges(), [], 'nothing older than a year is asked for');
      assert.ok(!(await stored()).includes('savings'), 'other accounts stay at 90 days');
      assert.equal((await row()).lease_until, null);
    });

    test('shares the lease with refreshes', async () => {
      const both = await Promise.all([older(), older()]);
      assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
      await set("lease_until = now() + interval '1 minute'");
      assert.equal((await older()).status, 409);
      await set('lease_until = NULL');

      let during: Promise<number> | undefined;
      fake.state.before = async (name) => {
        if (name === 'transactions') during ??= h.call(ALICE, 'POST', `/accounts/${checking}/refresh`).then((r) => r.status);
        await during;
      };
      assert.equal((await older()).status, 200);
      assert.equal(await during, 409);
    });

    test('a failure keeps what is stored and says nothing about the bank', async () => {
      const before = await stored();
      fake.state.failing.transactions = 'INTERNAL_SERVER_ERROR';
      assert.equal((await older()).status, 424);
      fake.state.failing.transactions = 'PRODUCT_NOT_READY';
      assert.equal((await older()).status, 409);
      const c = await row();
      assert.deepEqual([c.status, c.lease_until], ['ok', null]);
      assert.deepEqual(await stored(), before);
      const page = (await h.call(ALICE, 'GET', `/accounts/${checking}/transactions`)).body;
      assert.equal(page.stored_from, day(-90));
      fake.state.failing.transactions = 'ITEM_LOGIN_REQUIRED';
      assert.equal((await older()).status, 409);
      assert.equal((await row()).status, 'login_required');
      assert.equal((await h.call(ALICE, 'GET', `/accounts/${checking}/transactions`)).body.older_available, false);
    });

    test('is private and limited', async () => {
      assert.equal((await older(BOB)).status, 404);
      assert.equal((await h.call(BOB, 'GET', `/accounts/${checking}/transactions`)).status, 404);
      const statuses = [];
      for (let i = 0; i < 40; i++) statuses.push((await older(BOB)).status);
      assert.equal(statuses.at(-1), 429);
    });
  });

  describe('refreshing a whole institution', () => {
    beforeEach(link);

    test('fetches every account live, and shares its cooldown with the accounts', async () => {
      const checking = await accountId('chk-1111');
      fake.state.checking = 42;
      const both = await Promise.all([1, 2].map(() => h.call(ALICE, 'POST', `/connections/${connection}/refresh`)));
      assert.deepEqual(both.map((r) => r.status).sort(), [204, 429]);
      assert.ok(Number(both.find((r) => r.status === 429)!.headers.get('retry-after')) > 290);
      assert.equal(fake.calls.balance!.length, 1);
      assert.equal(fake.calls.balance![0].options, undefined);
      assert.equal(fake.calls.txnRefresh!.length, 1);
      const detail = (await h.call(ALICE, 'GET', `/accounts/${checking}`)).body;
      assert.equal(detail.account.current_cents, 4200);
      assert.ok(detail.refresh.cooldown_seconds > 290);
      assert.equal((await h.call(ALICE, 'POST', `/accounts/${checking}/refresh`)).status, 429, 'an account cannot get around it');

      await set("manual_refreshed_at = now() - interval '301 seconds'");
      assert.equal((await h.call(ALICE, 'POST', `/accounts/${checking}/refresh`)).status, 200);
      const refused = await h.call(ALICE, 'POST', `/connections/${connection}/refresh`);
      assert.equal(refused.status, 429, 'nor the other way round');
      assert.ok((await h.call(ALICE, 'GET', '/connections')).body.connections[0].cooldown_seconds > 290);
      await h.admin.query("UPDATE accounts SET manual_refreshed_at = now() - interval '301 seconds'");
      assert.equal((await h.call(ALICE, 'POST', `/connections/${connection}/refresh`)).status, 204);
    });

    test('answers for a busy, failing, broken or foreign connection', async () => {
      const refresh = (user = ALICE) => h.call(user, 'POST', `/connections/${connection}/refresh`);
      const again = () => set("manual_refreshed_at = NULL");
      assert.equal((await refresh(BOB)).status, 404);
      await set("lease_until = now() + interval '1 minute'");
      assert.equal((await refresh()).status, 409);
      await set('lease_until = NULL');
      fake.state.fail = 'INSTITUTION_DOWN';
      assert.equal((await refresh()).status, 424);
      await again();
      fake.state.fail = 'ITEM_LOGIN_REQUIRED';
      assert.equal((await refresh()).status, 409);
      await again();
      const before = fetches();
      assert.equal((await refresh()).status, 409);
      assert.equal(fetches(), before);
    });
  });

  test('a bank removed while it is being fetched leaves nothing behind', async () => {
    fake.state.before = async (name) => {
      if (name === 'recurring') await h.call(ALICE, 'DELETE', `/connections/${connection}`);
    };
    connection = (await h.call(ALICE, 'POST', '/connections', { public_token: 'p' })).body.id;
    await drain();
    assert.equal((await h.admin.query('SELECT 1 FROM connections')).rowCount, 0);
    assert.equal((await h.admin.query('SELECT 1 FROM accounts')).rowCount, 0);
  });
});
