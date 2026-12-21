import { Router } from 'express';
import { z } from 'zod';
import { withUser, type Db } from '../db.js';
import { notFound } from '../errors.js';
import { cents, currency, id, setClause } from '../validation.js';

// Mirrors the BudgetCategory enum in Budj.It/BudgetMaker/BudgetPanel.swift.
export const CATEGORIES = [
  'Housing', 'Car', 'Food', 'Utilities', 'Loans', 'Credit', 'Saving',
  'Investments', 'Transportation', 'Entertainment', 'Subscriptions', 'Shopping', 'Other',
] as const;

const month = z.int().min(1).max(12);
const year = z.int().min(2000).max(2200);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/);

const create = z.strictObject({
  category: z.enum(CATEGORIES),
  month,
  year,
  limit_cents: cents,
  spent_cents: cents.default(0),
  color: color.default('#808080'),
  currency: currency.default('USD'),
});

const update = z.strictObject({
  limit_cents: cents.optional(),
  spent_cents: cents.optional(),
  color: color.optional(),
});

const filter = z.object({
  month: z.coerce.number().pipe(month).optional(),
  year: z.coerce.number().pipe(year).optional(),
});

const COLUMNS = 'id, category, month, year, limit_cents, spent_cents, color, currency, created_at, updated_at';

export function budgetRoutes(db: Db): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const q = filter.parse(req.query);
    const { rows } = await withUser(db, req.userId, (c) =>
      c.query(
        `SELECT ${COLUMNS} FROM budgets
          WHERE ($1::int IS NULL OR month = $1) AND ($2::int IS NULL OR year = $2)
          ORDER BY year DESC, month DESC, category`,
        [q.month ?? null, q.year ?? null],
      ),
    );
    res.json({ budgets: rows });
  });

  router.post('/', async (req, res) => {
    const b = create.parse(req.body);
    const { rows } = await withUser(db, req.userId, (c) =>
      c.query(
        `INSERT INTO budgets (user_id, category, month, year, limit_cents, spent_cents, color, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLUMNS}`,
        [req.userId, b.category, b.month, b.year, b.limit_cents, b.spent_cents, b.color, b.currency],
      ),
    );
    res.status(201).json(rows[0]);
  });

  router.get('/:id', async (req, res) => {
    const budgetId = id.parse(req.params.id);
    const { rows } = await withUser(db, req.userId, (c) =>
      c.query(`SELECT ${COLUMNS} FROM budgets WHERE id = $1`, [budgetId]),
    );
    if (!rows[0]) throw notFound();
    res.json(rows[0]);
  });

  router.patch('/:id', async (req, res) => {
    const budgetId = id.parse(req.params.id);
    const set = setClause(update.parse(req.body), 2);
    const { rows } = await withUser(db, req.userId, (c) =>
      c.query(`UPDATE budgets SET ${set.sql} WHERE id = $1 RETURNING ${COLUMNS}`, [
        budgetId,
        ...set.values,
      ]),
    );
    if (!rows[0]) throw notFound();
    res.json(rows[0]);
  });

  router.delete('/:id', async (req, res) => {
    const budgetId = id.parse(req.params.id);
    const { rowCount } = await withUser(db, req.userId, (c) =>
      c.query('DELETE FROM budgets WHERE id = $1', [budgetId]),
    );
    if (!rowCount) throw notFound();
    res.status(204).end();
  });

  return router;
}
