import type { ErrorRequestHandler } from 'express';
import pg from 'pg';
import { z } from 'zod';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** For refusals a client handles itself, e.g. `terms_required`. */
    readonly code?: string,
  ) {
    super(message);
  }
}

export const notFound = () => new HttpError(404, 'not found');

/**
 * An error as it may be logged. Postgres quotes the offending value in some
 * messages, and that can be a balance or a name, so its errors are named by
 * code, table and constraint only.
 */
export function describeError(err: unknown): string {
  if (err instanceof pg.DatabaseError) {
    return ['database error', err.code, err.table, err.constraint].filter(Boolean).join(' ');
  }
  return err instanceof Error ? err.message : 'unknown error';
}

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof z.ZodError) {
    const details = err.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    res.status(400).json({ error: 'invalid request', details });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  // Postgres unique violation
  if (err?.code === '23505') {
    res.status(409).json({ error: 'already exists' });
    return;
  }
  // body-parser errors (bad JSON, too large) carry their own 4xx status
  if (typeof err?.status === 'number' && err.status < 500) {
    res.status(err.status).json({ error: 'invalid request body' });
    return;
  }
  console.error(`${req.method} ${req.path} failed:`, describeError(err));
  res.status(500).json({ error: 'internal error' });
};
