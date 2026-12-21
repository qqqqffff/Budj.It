import type { ErrorRequestHandler } from 'express';
import { z } from 'zod';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const notFound = () => new HttpError(404, 'not found');

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof z.ZodError) {
    const details = err.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    res.status(400).json({ error: 'invalid request', details });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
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
  // Log code and message only: driver errors can carry row values in `detail`.
  console.error(`${req.method} ${req.path} failed:`, err?.code ?? '', err?.message);
  res.status(500).json({ error: 'internal error' });
};
