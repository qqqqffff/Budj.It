import { z } from 'zod';
import type { SignedIn, TestingAccess } from './auth.js';
import type { HandoffConfig } from './config.js';
import { HttpError } from './errors.js';
import { readMfa } from './mfa.js';

/** Apollo refused the code: unknown, expired, already used, or a wrong secret. */
export class HandoffRejected extends Error {}

export interface Handoff {
  /** Spends a one-time code from Apollo's login page and returns who signed in. */
  redeem(code: string): Promise<SignedIn>;
}

const reply = z.object({
  user_id: z.uuid(),
  username: z.string().min(1).max(254),
  roles: z.array(z.string()),
  // Read apart from the rest: a bad value means "no proof", not a failed sign-in.
  mfa: z.unknown().optional(),
  testing: z.unknown().optional(),
});

const testing = z.object({ until: z.iso.datetime({ offset: true }).nullable() });
/** Undefined for anything that cannot be read, which gives no access. */
function readTesting(value: unknown): TestingAccess | undefined {
  const { success, data } = testing.safeParse(value);
  return success ? { until: data.until ? new Date(data.until) : null } : undefined;
}

export function createHandoff(config: HandoffConfig): Handoff {
  return {
    async redeem(code) {
      let res: Response;
      try {
        res = await fetch(config.redeemUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-handoff-secret': config.secret },
          body: JSON.stringify({ code, audience: 'budjit' }),
          signal: AbortSignal.timeout(8000),
        });
      } catch (err) {
        console.error('apollo handoff unreachable:', (err as Error).message);
        throw new HttpError(503, 'sign-in is temporarily unavailable');
      }
      // Never log the code or the secret: status only.
      if (res.status === 401 || res.status === 400) throw new HandoffRejected(`apollo refused the code (${res.status})`);
      if (!res.ok) {
        // 404 means Apollo has no secret for this audience: a deployment problem.
        console.error(`apollo handoff redeem failed: ${res.status}`);
        throw new HttpError(503, 'sign-in is temporarily unavailable');
      }
      const body = reply.safeParse(await res.json().catch(() => null));
      if (!body.success) {
        console.error('apollo handoff redeem returned an unexpected body');
        throw new HttpError(503, 'sign-in is temporarily unavailable');
      }
      const { user_id, username, roles, mfa, testing } = body.data;
      return { userId: user_id, username, roles, mfa: readMfa(mfa), testing: readTesting(testing) };
    },
  };
}
