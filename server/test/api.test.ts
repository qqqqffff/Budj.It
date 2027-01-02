import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { project } from '../src/money/projection.js';
import { ALICE, BOB, type Harness, skip, startHarness } from './harness.js';

test('projection compares recent saving with what the target date needs', () => {
  const today = new Date('2026-01-31T12:00:00Z');
  const base = { targetCents: 120_000, savedCents: 0, targetDate: '2026-12-31', today };
  const behind = project({ ...base, recentCents: 3_000 });
  assert.equal(behind.months_left, 11);
  assert.equal(behind.monthly_required_cents, 10_910);
  assert.equal(behind.status, 'behind');
  assert.equal(project({ ...base, recentCents: 60_000 }).status, 'ahead');
  assert.equal(project({ ...base, recentCents: 0 }).projected_completion_date, null);
  assert.equal(project({ ...base, targetDate: '2025-01-01', recentCents: 0 }).status, 'overdue');
  assert.equal(project({ ...base, savedCents: 120_000, recentCents: 0 }).status, 'complete');
});

describe('budgets and goals', { skip }, () => {
  let h: Harness;
  const call = (...args: Parameters<Harness['call']>) => h.call(...args);
  before(async () => {
    h = await startHarness();
  });
  after(() => h.stop());

  const budget = { category: 'Food', month: 7, year: 2026, limit_cents: 100_000 };

  test('rejects bad credentials', async () => {
    assert.equal((await fetch(`${h.url}/budgets`)).status, 401);
    const status = async (token: string) => (await call(ALICE, 'GET', '/budgets', undefined, token)).status;
    assert.equal(await status('nonsense'), 401);
    assert.equal(await status(await h.sign(ALICE, {}, 'other-client')), 401);
    assert.equal(await status(await h.sign(ALICE, { typ: 'ID' })), 401);
    assert.equal(await status(await h.sign(ALICE, { realm_access: { roles: [] } })), 403);
  });

  test('health needs no token', async () => {
    assert.equal((await fetch(`${h.url}/health`)).status, 200);
  });

  test('budget CRUD, validation and isolation', async () => {
    const created = await call(ALICE, 'POST', '/budgets', budget);
    assert.equal(created.status, 201);
    assert.equal(created.body.limit_cents, 100_000);
    const path = `/budgets/${created.body.id}`;

    assert.equal((await call(ALICE, 'POST', '/budgets', budget)).status, 409);
    assert.equal((await call(ALICE, 'POST', '/budgets', { ...budget, limit_cents: 1.5 })).status, 400);
    assert.equal((await call(ALICE, 'POST', '/budgets', { ...budget, user_id: BOB })).status, 400);
    assert.equal((await call(ALICE, 'POST', '/budgets', '{bad')).status, 400);
    assert.equal((await call(ALICE, 'GET', '/budgets/not-a-uuid')).status, 400);

    assert.deepEqual((await call(BOB, 'GET', '/budgets')).body.budgets, []);
    assert.equal((await call(BOB, 'GET', path)).status, 404);
    assert.equal((await call(BOB, 'PATCH', path, { spent_cents: 1 })).status, 404);
    assert.equal((await call(BOB, 'DELETE', path)).status, 404);

    const patched = await call(ALICE, 'PATCH', path, { spent_cents: 2500 });
    assert.equal(patched.body.spent_cents, 2500);
    assert.equal((await call(ALICE, 'GET', '/budgets?month=7&year=2026')).body.budgets.length, 1);
    assert.equal((await call(ALICE, 'GET', '/budgets?month=8')).body.budgets.length, 0);
  });

  test('goals, contributions, projection and isolation', async () => {
    const goal = await call(ALICE, 'POST', '/goals', {
      name: 'Car', kind: 'purchase', target_cents: 50_000, starting_cents: 1_000, target_date: '2099-01-01',
    });
    assert.equal(goal.status, 201);
    assert.equal(goal.body.target_date, '2099-01-01');
    const path = `/goals/${goal.body.id}`;

    const added = await call(ALICE, 'POST', `${path}/contributions`, { amount_cents: 4_000 });
    assert.equal(added.status, 201);
    assert.equal((await call(ALICE, 'GET', path)).body.saved_cents, 5_000);
    assert.equal((await call(ALICE, 'GET', `${path}/projection`)).body.remaining_cents, 45_000);

    assert.equal((await call(BOB, 'GET', path)).status, 404);
    assert.equal((await call(BOB, 'POST', `${path}/contributions`, { amount_cents: 1 })).status, 404);
    assert.equal((await call(BOB, 'DELETE', `${path}/contributions/${added.body.id}`)).status, 404);
    assert.equal((await call(BOB, 'PATCH', path, { name: 'x' })).status, 404);

    // The database refuses cross-user contributions even if the route check were missed.
    const client = await h.db.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_user_id', $1, true), set_config('app.environment', 'sandbox', true)", [BOB]);
      await assert.rejects(
        client.query(
          `INSERT INTO goal_contributions (goal_id, user_id, amount_cents, occurred_on)
           VALUES ($1, $2, 1, now())`,
          [goal.body.id, BOB],
        ),
        { code: '23503' },
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    // With no user set, nothing is visible.
    assert.equal((await h.db.query('SELECT * FROM goals')).rowCount, 0);
  });

  test('export and delete only touch the caller', async () => {
    await call(BOB, 'POST', '/budgets', budget);
    assert.equal((await call(ALICE, 'GET', '/me/export')).body.goals.length, 1);
    assert.equal((await call(ALICE, 'DELETE', '/me')).status, 200);
    const after = (await call(ALICE, 'GET', '/me/export')).body;
    assert.ok(Object.values(after).every((rows) => (rows as unknown[]).length === 0));
    assert.equal((await call(BOB, 'GET', '/budgets')).body.budgets.length, 1);
  });
});
