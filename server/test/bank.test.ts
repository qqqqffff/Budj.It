import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sha256 } from '../src/crypto.js';
import type { Plaid } from '../src/plaid/client.js';
import { ALICE, BOB, type Harness, ORIGIN, skip, startHarness } from './harness.js';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const plaidError = (error_code: string) => Object.assign(new Error('Request failed'), { response: { data: { error_code } } });

/** A bank with checking, savings, a card and a student loan. */
function fakePlaid() {
  const calls: Record<string, any[]> = {};
  const state = { checking: 1000, fail: undefined as string | undefined, item: 0, webhookKey: undefined as any };
  const acct = (account_id: string, type: string, subtype: string, current: number, over = {}) => ({
    account_id, name: `${subtype} acct`, official_name: null, mask: account_id.slice(-4), type, subtype,
    balances: { current, available: null, limit: null, iso_currency_code: 'USD', ...over },
  });
  const accounts = () => [
    acct('chk-1111', 'depository', 'checking', state.checking),
    acct('sav-2222', 'depository', 'savings', 5000),
    acct('crd-3333', 'credit', 'credit card', 400, { limit: 2000 }),
    acct('stu-4444', 'loan', 'student', 12_000),
  ];
  const txn = (transaction_id: string, amount: number, date: string, primary: string, account_id = 'chk-1111') => ({
    transaction_id, account_id, amount, date, name: transaction_id, merchant_name: null, pending: false,
    iso_currency_code: 'USD', personal_finance_category: { primary, detailed: primary },
  });
  const pages: any[] = [
    { added: [txn('coffee', 4.5, day(0), 'FOOD_AND_DRINK'), txn('old', 20, day(-60), 'FOOD_AND_DRINK')], modified: [], removed: [], next_cursor: 'c1', has_more: true },
    { added: [txn('loanpay', 150, day(-20), 'LOAN_PAYMENTS')], modified: [], removed: [], next_cursor: 'c2', has_more: false },
  ];
  const on = (name: string, fn: (req: any) => any) => async (req: any) => {
    (calls[name] ??= []).push(req);
    if (state.fail && name !== 'itemRemove') throw plaidError(state.fail);
    return { data: await fn(req) };
  };
  const plaid = {
    linkTokenCreate: on('linkTokenCreate', () => ({ link_token: 'link-1' })),
    itemPublicTokenExchange: on('exchange', () => ({ access_token: 'access-secret', item_id: `item-${++state.item}` })),
    itemRemove: on('itemRemove', () => ({})),
    accountsGet: on('accountsGet', () => ({
      accounts: accounts(),
      item: { institution_id: 'ins_1', institution_name: 'First Bank', products: ['transactions', 'liabilities'], billed_products: [] },
    })),
    accountsBalanceGet: on('balance', (r) => ({ accounts: accounts().filter((a) => r.options.account_ids.includes(a.account_id)) })),
    liabilitiesGet: on('liabilities', (r) => {
      const only = (id: string) => !r.options || r.options.account_ids.includes(id);
      return { liabilities: {
        credit: only('crd-3333') ? [{
          account_id: 'crd-3333', is_overdue: false, next_payment_due_date: day(5), minimum_payment_amount: 35,
          last_payment_amount: null, last_payment_date: null, last_statement_balance: 380, last_statement_issue_date: day(-10),
          aprs: [{ apr_type: 'purchase_apr', apr_percentage: 24, balance_subject_to_apr: 380, interest_charge_amount: 7.6 }],
        }] : null,
        student: only('stu-4444') ? [{
          account_id: 'stu-4444', interest_rate_percentage: 6, next_payment_due_date: day(10), minimum_payment_amount: 150,
          last_payment_amount: 150, last_payment_date: day(-21), outstanding_interest_amount: 42.5,
          ytd_interest_paid: 600, ytd_principal_paid: 900, origination_principal_amount: 15_000,
          loan_status: { type: 'repayment' }, repayment_plan: { type: 'standard', description: null },
        }] : null,
        mortgage: null,
      } };
    }),
    transactionsSync: on('sync', (r) => {
      const page = pages[r.cursor === undefined ? 0 : r.cursor === 'c1' ? 1 : 99];
      return { ...(page ?? { added: [], modified: [], removed: [], next_cursor: r.cursor, has_more: false }), transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE' };
    }),
    transactionsRefresh: on('txnRefresh', () => ({})),
    transactionsRecurringGet: on('recurring', () => {
      const s = (stream_id: string, amount: number, category: string, date: string, ids: string[]) => ({
        stream_id, account_id: 'chk-1111', description: stream_id, merchant_name: null, is_active: true, frequency: 'MONTHLY',
        last_amount: { amount }, average_amount: { amount }, last_date: day(-20), predicted_next_date: date,
        transaction_ids: ids, personal_finance_category: { primary: category, detailed: category },
      });
      return { inflow_streams: [s('payroll', -2000, 'INCOME', day(3), [])], outflow_streams: [s('servicer', 150, 'LOAN_PAYMENTS', day(10), ['loanpay'])] };
    }),
    webhookVerificationKeyGet: on('webhookKey', () => ({ key: state.webhookKey })),
  };
  return { plaid: plaid as unknown as Plaid, calls, state };
}

describe('banking', { skip }, () => {
  let h: Harness;
  const fake = fakePlaid();
  const accountId = async (name: string) =>
    (await h.call(ALICE, 'GET', '/accounts')).body.accounts.find((a: any) => a.name === name).id;

  before(async () => {
    h = await startHarness(fake.plaid);
  });
  after(() => h.stop());

  test('each kind of link asks Plaid for the right products', async () => {
    assert.equal((await h.call(ALICE, 'POST', '/connections/link-token', { kind: 'loan' })).body.link_token, 'link-1');
    const request = fake.calls.linkTokenCreate!.at(-1);
    assert.deepEqual(request.products, ['liabilities']);
    assert.equal(request.transactions, undefined);
    assert.equal(request.user.client_user_id, ALICE);
    assert.equal((await h.call(ALICE, 'POST', '/connections/link-token', { kind: 'nope' })).status, 400);
  });

  test('linking stores a sealed token and loads everything', async () => {
    assert.equal((await h.call(ALICE, 'POST', '/connections', { public_token: 'p' })).status, 201);
    await h.worker.stop();
    await h.worker.drain();
    const { rows } = await h.admin.query('SELECT access_token_enc, sync_cursor, status FROM connections');
    assert.ok(!rows[0].access_token_enc.includes('access-secret'));
    assert.equal(rows[0].sync_cursor, 'c2');
    assert.equal(rows[0].status, 'ok');
    assert.equal((await h.admin.query('SELECT * FROM transactions')).rowCount, 3);
  });

  test('linking the same bank again is refused and released at Plaid', async () => {
    const res = await h.call(ALICE, 'POST', '/connections', { public_token: 'p' });
    assert.equal(res.status, 409);
    assert.equal(fake.calls.itemRemove!.length, 1);
  });

  test('overview groups balances and lists the next two weeks with accounts', async () => {
    const { body } = await h.call(ALICE, 'GET', '/overview');
    const totals = Object.fromEntries(body.categories.map((c: any) => [c.key, c.total_cents]));
    assert.deepEqual(totals, { checking: 100_000, savings: 500_000, brokerage: 0, installment: 1_200_000, credit: 40_000 });
    assert.equal(body.net_worth_cents, 600_000 - 1_240_000);
    const checking = await accountId('checking acct');
    assert.deepEqual(body.upcoming.items.map((i: any) => [i.date, i.kind, i.amount_cents, i.account_id]), [
      [day(3), 'income', 200_000, checking],
      [day(5), 'card_payment', 3_500, null],
      [day(10), 'loan_payment', 15_000, checking],
    ]);
  });

  test('account detail breaks down loans, cards and the month so far', async () => {
    const student = (await h.call(ALICE, 'GET', `/accounts/${await accountId('student acct')}`)).body;
    assert.deepEqual(student.liability.next_payment_split, { payment_cents: 15_000, interest_cents: 4_250, principal_cents: 10_750 });
    assert.equal(student.liability.ytd_principal_cents, 90_000);
    const card = (await h.call(ALICE, 'GET', `/accounts/${await accountId('credit card acct')}`)).body;
    assert.equal(card.liability.interest_rate, 24);
    assert.equal(card.liability.aprs[0].interest_cents, 760);
    const checking = (await h.call(ALICE, 'GET', `/accounts/${await accountId('checking acct')}`)).body;
    assert.ok(checking.month.transactions.some((t: any) => t.name === 'coffee'));
    assert.ok(checking.month.transactions.every((t: any) => t.date.slice(0, 7) === day(0).slice(0, 7)));
    assert.deepEqual(checking.deltas.day, { change_cents: -450, estimated: true });
    const payoff = (await h.call(ALICE, 'GET', `/accounts/${await accountId('credit card acct')}/payoff?payment_cents=10000`)).body;
    assert.ok(payoff.proposed.months < payoff.current.months);
  });

  test('balance change prefers saved daily balances', async () => {
    const id = await accountId('checking acct');
    await h.admin.query('INSERT INTO balance_snapshots VALUES ($1, $2, $3, 90000)', [id, ALICE, day(-1)]);
    const { body } = await h.call(ALICE, 'GET', `/accounts/${id}`);
    assert.deepEqual(body.deltas.day, { change_cents: 10_000, estimated: false });
  });

  test('data is cached for a day, then refreshed once', async () => {
    const before = fake.calls.sync!.length;
    await h.worker.drain();
    assert.equal(fake.calls.sync!.length, before, 'not due yet');
    await h.admin.query("UPDATE connections SET next_refresh_at = now() - interval '1 second'");
    await Promise.all([h.worker.drain(), h.worker.drain()]);
    assert.equal(fake.calls.sync!.length, before + 1);
    assert.equal(fake.calls.sync!.at(-1).cursor, 'c2', 'continues from the saved cursor');
  });

  test('manual refresh covers one account and has a 5 minute server-side cooldown', async () => {
    const id = await accountId('checking acct');
    fake.state.checking = 1234.56;
    const both = await Promise.all([1, 2].map(() => h.call(ALICE, 'POST', `/accounts/${id}/refresh`)));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
    const ok = both.find((r) => r.status === 200)!;
    assert.equal(ok.body.account.current_cents, 123_456);
    assert.ok(ok.body.refresh.cooldown_seconds > 290);
    const refused = both.find((r) => r.status === 429)!;
    assert.ok(Number(refused.headers.get('retry-after')) > 290);
    assert.deepEqual(fake.calls.balance!.at(-1).options.account_ids, ['chk-1111']);

    // Another account at the same bank has its own cooldown.
    assert.equal((await h.call(ALICE, 'POST', `/accounts/${await accountId('savings acct')}/refresh`)).status, 200);
    await h.admin.query("UPDATE accounts SET manual_refreshed_at = now() - interval '5 minutes 1 second' WHERE id = $1", [id]);
    assert.equal((await h.call(ALICE, 'POST', `/accounts/${id}/refresh`)).status, 200);
    // Nothing was closed by refreshing a single account.
    assert.equal((await h.call(ALICE, 'GET', '/accounts')).body.accounts.length, 4);
  });

  test("another user's bank data is invisible", async () => {
    const id = await accountId('checking acct');
    assert.deepEqual((await h.call(BOB, 'GET', '/accounts')).body.accounts, []);
    assert.equal((await h.call(BOB, 'GET', `/accounts/${id}`)).status, 404);
    assert.equal((await h.call(BOB, 'POST', `/accounts/${id}/refresh`)).status, 404);
    const connection = (await h.call(ALICE, 'GET', '/connections')).body.connections[0].id;
    assert.equal((await h.call(BOB, 'DELETE', `/connections/${connection}`)).status, 404);
    assert.equal((await h.call(BOB, 'POST', '/connections/link-token', { connection_id: connection })).status, 404);
    assert.equal((await h.call(BOB, 'POST', `/connections/${connection}/reconnected`)).status, 404);
  });

  test('a bank needing a new sign-in is flagged, not retried, then repaired', async () => {
    fake.state.fail = 'ITEM_LOGIN_REQUIRED';
    await h.admin.query('UPDATE connections SET next_refresh_at = now()');
    await h.worker.drain();
    const get = async () => (await h.call(ALICE, 'GET', '/connections')).body.connections[0];
    assert.equal((await get()).status, 'login_required');
    assert.equal((await h.call(ALICE, 'GET', '/overview')).body.categories[0].total_cents, 123_456, 'saved data stays');
    await h.admin.query('UPDATE connections SET next_refresh_at = now()');
    const calls = fake.calls.accountsGet!.length;
    await h.worker.drain();
    assert.equal(fake.calls.accountsGet!.length, calls);

    fake.state.fail = undefined;
    assert.equal((await h.call(ALICE, 'POST', `/connections/${(await get()).id}/reconnected`)).status, 204);
    await h.worker.stop();
    await h.worker.drain();
    assert.equal((await get()).status, 'ok');
  });

  test('webhooks must be signed by Plaid, recent and unmodified', async () => {
    const pair = await generateKeyPair('ES256');
    fake.state.webhookKey = { ...(await exportJWK(pair.publicKey)), alg: 'ES256', kid: 'k1' };
    const body = JSON.stringify({ webhook_type: 'ITEM', webhook_code: 'PENDING_DISCONNECT', item_id: 'item-1' });
    const sign = (payload: string, iat = Math.floor(Date.now() / 1000)) =>
      new SignJWT({ request_body_sha256: sha256(payload).toString('hex') })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuedAt(iat).sign(pair.privateKey);
    const send = async (jwt: string) => (await fetch(`${h.url}/webhooks/plaid`, {
      method: 'POST', body, headers: { 'plaid-verification': jwt, 'content-type': 'application/json' },
    })).status;
    assert.equal(await send(''), 401);
    assert.equal(await send(await sign('something else')), 401);
    assert.equal(await send(await sign(body, Math.floor(Date.now() / 1000) - 600)), 401);
    assert.equal(await send(await sign(body)), 200);
    assert.equal((await h.call(ALICE, 'GET', '/connections')).body.connections[0].status, 'pending_disconnect');
  });

  test('removing a bank revokes it at Plaid and deletes its data', async () => {
    const id = (await h.call(ALICE, 'GET', '/connections')).body.connections[0].id;
    const removed = fake.calls.itemRemove!.length;
    assert.equal((await h.call(ALICE, 'DELETE', `/connections/${id}`)).status, 204);
    assert.equal(fake.calls.itemRemove!.length, removed + 1);
    for (const table of ['accounts', 'transactions', 'liabilities', 'recurring_streams', 'balance_snapshots']) {
      assert.equal((await h.admin.query(`SELECT * FROM ${table}`)).rowCount, 0, table);
    }
  });
});

describe('web sessions', { skip }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(() => h.stop());

  const post = (path: string, body: unknown, headers = {}) =>
    fetch(h.url + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers } });
  const signIn = async () => (await post('/auth/login', { username: 'alice', password: 'right' })).headers.get('set-cookie')!;

  test('password sign-in sets a host-only strict cookie that works until sign-out', async () => {
    assert.equal((await post('/auth/login', { username: 'alice', password: 'wrong' })).status, 401);
    const header = await signIn();
    assert.match(header, /^__Host-budjit=.+; Path=\/; .*HttpOnly; Secure; SameSite=Strict/);
    const cookie = header.split(';')[0]!;
    assert.equal((await fetch(`${h.url}/overview`, { headers: { cookie } })).status, 200);
    assert.equal((await post('/goals', {}, { cookie, origin: 'https://apollo-sfs.com' })).status, 403, 'cross-origin write');
    assert.equal((await post('/auth/logout', {}, { cookie })).status, 204);
    assert.equal((await fetch(`${h.url}/overview`, { headers: { cookie } })).status, 401);
  });

  test('parallel requests spend a one-time refresh token once', async () => {
    const cookie = (await signIn()).split(';')[0]!;
    await h.admin.query('UPDATE sessions SET access_expires_at = now()');
    h.issued.count = 0;
    const statuses = await Promise.all([1, 2, 3, 4].map(async () => (await fetch(`${h.url}/overview`, { headers: { cookie } })).status));
    assert.deepEqual(statuses, [200, 200, 200, 200]);
    assert.equal(h.issued.count, 1);
  });

  test('losing the role ends access; a user without it never gets a session', async () => {
    const cookie = (await signIn()).split(';')[0]!;
    h.issued.roles = [];
    await h.admin.query('UPDATE sessions SET access_expires_at = now()');
    assert.equal((await fetch(`${h.url}/overview`, { headers: { cookie } })).status, 403);
    const res = await post('/auth/login', { username: 'alice', password: 'right' });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('set-cookie'), null);
    h.issued.roles = ['admin'];
  });

  test('without Apollo, the website signs in with its own form', async () => {
    assert.deepEqual(await (await fetch(`${h.url}/auth/options`)).json(), { apollo: false });
    const start = (next: string) => fetch(`${h.url}/auth/start?next=${encodeURIComponent(next)}`, { redirect: 'manual' });
    assert.equal((await start('/')).headers.get('location'), '/login');
    assert.equal((await start('/accounts')).headers.get('location'), '/login?next=%2Faccounts');
    assert.equal((await start('//evil.com')).headers.get('location'), '/login');
  });

  test('social sign-in checks state', async () => {
    const start = await fetch(`${h.url}/auth/social/google`, { redirect: 'manual' });
    const flow = start.headers.get('set-cookie')!.split(';')[0]!;
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    const back = (s: string | null) => fetch(`${h.url}/auth/callback?code=x&state=${s}`, { redirect: 'manual', headers: { cookie: flow } });
    assert.equal((await back('forged')).headers.get('location'), '/login?error=social');
    const ok = await back(state);
    assert.equal(ok.headers.get('location'), '/');
    assert.match(ok.headers.get('set-cookie')!, /__Host-budjit=/);
  });
});
