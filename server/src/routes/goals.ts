import { Router } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { withUser, type Db } from '../db.js';
import { notFound } from '../errors.js';
import { addMonths, project } from '../money/projection.js';
import { cents, currency, date, id, setClause } from '../validation.js';

const fields = {
  name: z.string().trim().min(1).max(100),
  kind: z.enum(['savings', 'debt_payoff', 'purchase', 'emergency_fund', 'custom']),
  target_cents: cents.min(1),
  starting_cents: cents,
  target_date: date.nullable(),
  priority: z.int().min(0).max(100),
  status: z.enum(['active', 'completed', 'archived']),
};

const create = z.strictObject({
  ...fields,
  starting_cents: fields.starting_cents.default(0),
  target_date: fields.target_date.default(null),
  priority: fields.priority.default(0),
  status: fields.status.default('active'),
  currency: currency.default('USD'),
});

const update = z.strictObject(fields).partial();

const contribution = z.strictObject({
  amount_cents: z.int().min(-1_000_000_000_000).max(1_000_000_000_000).refine((n) => n !== 0, 'must not be zero'),
  occurred_on: date.optional(),
});

const GOAL_QUERY = `
  SELECT g.id, g.name, g.kind, g.target_cents, g.starting_cents, g.target_date, g.priority,
         g.status, g.currency, g.created_at, g.updated_at,
         (g.starting_cents + COALESCE(
            (SELECT SUM(amount_cents) FROM goal_contributions WHERE goal_id = g.id), 0
         ))::bigint AS saved_cents
    FROM goals g`;

async function findGoal(client: pg.PoolClient, goalId: string) {
  const { rows } = await client.query(`${GOAL_QUERY} WHERE g.id = $1`, [goalId]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

export function goalRoutes(db: Db): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const { rows } = await withUser(db, req.userId, (c) =>
      c.query(`${GOAL_QUERY} ORDER BY g.priority DESC, g.created_at`),
    );
    res.json({ goals: rows });
  });

  router.post('/', async (req, res) => {
    const g = create.parse(req.body);
    const goal = await withUser(db, req.userId, async (c) => {
      const { rows } = await c.query(
        `INSERT INTO goals
           (user_id, name, kind, target_cents, starting_cents, target_date, priority, status, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [req.userId, g.name, g.kind, g.target_cents, g.starting_cents, g.target_date, g.priority, g.status, g.currency],
      );
      return findGoal(c, rows[0].id);
    });
    res.status(201).json(goal);
  });

  router.get('/:id', async (req, res) => {
    const goalId = id.parse(req.params.id);
    res.json(await withUser(db, req.userId, (c) => findGoal(c, goalId)));
  });

  router.patch('/:id', async (req, res) => {
    const goalId = id.parse(req.params.id);
    const set = setClause(update.parse(req.body), 2);
    const goal = await withUser(db, req.userId, async (c) => {
      await c.query(`UPDATE goals SET ${set.sql} WHERE id = $1`, [goalId, ...set.values]);
      return findGoal(c, goalId);
    });
    res.json(goal);
  });

  router.delete('/:id', async (req, res) => {
    const goalId = id.parse(req.params.id);
    const { rowCount } = await withUser(db, req.userId, (c) =>
      c.query('DELETE FROM goals WHERE id = $1', [goalId]),
    );
    if (!rowCount) throw notFound();
    res.status(204).end();
  });

  router.get('/:id/contributions', async (req, res) => {
    const goalId = id.parse(req.params.id);
    const rows = await withUser(db, req.userId, async (c) => {
      await findGoal(c, goalId);
      const result = await c.query(
        `SELECT id, amount_cents, occurred_on, created_at FROM goal_contributions
          WHERE goal_id = $1 ORDER BY occurred_on DESC, created_at DESC`,
        [goalId],
      );
      return result.rows;
    });
    res.json({ contributions: rows });
  });

  router.post('/:id/contributions', async (req, res) => {
    const goalId = id.parse(req.params.id);
    const body = contribution.parse(req.body);
    const row = await withUser(db, req.userId, async (c) => {
      await findGoal(c, goalId);
      const { rows } = await c.query(
        `INSERT INTO goal_contributions (goal_id, user_id, amount_cents, occurred_on)
         VALUES ($1, $2, $3, COALESCE($4::date, (now() AT TIME ZONE 'UTC')::date))
         RETURNING id, amount_cents, occurred_on, created_at`,
        [goalId, req.userId, body.amount_cents, body.occurred_on ?? null],
      );
      return rows[0];
    });
    res.status(201).json(row);
  });

  router.delete('/:id/contributions/:contributionId', async (req, res) => {
    const goalId = id.parse(req.params.id);
    const contributionId = id.parse(req.params.contributionId);
    const { rowCount } = await withUser(db, req.userId, (c) =>
      c.query('DELETE FROM goal_contributions WHERE id = $1 AND goal_id = $2', [contributionId, goalId]),
    );
    if (!rowCount) throw notFound();
    res.status(204).end();
  });

  // Computed here so web and iOS agree (integration guide §6.4).
  router.get('/:id/projection', async (req, res) => {
    const goalId = id.parse(req.params.id);
    const today = new Date();
    const since = addMonths(today, -3).toISOString().slice(0, 10);
    const projection = await withUser(db, req.userId, async (c) => {
      const goal = await findGoal(c, goalId);
      const { rows } = await c.query(
        `SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total FROM goal_contributions
          WHERE goal_id = $1 AND occurred_on > $2 AND occurred_on <= $3`,
        [goalId, since, today.toISOString().slice(0, 10)],
      );
      return project({
        targetCents: goal.target_cents,
        savedCents: goal.saved_cents,
        targetDate: goal.target_date,
        recentCents: rows[0].total,
        today,
      });
    });
    res.json(projection);
  });

  return router;
}
