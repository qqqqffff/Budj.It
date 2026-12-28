import { rateLimit } from 'express-rate-limit';

/** Per signed-in user, for requests that cost money or a lot of work. */
export const perUser = (limit: number, windowMs: number) =>
  rateLimit({
    windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false,
    keyGenerator: (req) => req.userId,
    message: { error: 'too many requests; please try again later' },
  });
