import { z } from 'zod';

/** Seconds a second-factor check stays good; also asked of Apollo's login page. */
export const MFA_MAX_AGE = 12 * 3600;

/**
<<<<<<< Updated upstream
 * Factors that count. Emailed codes do not: Apollo also resets passwords by email.
 * Apollo accepts a passkey only with a fingerprint, face or PIN.
=======
 * Factors that count: an authenticator app, or a passkey, which Apollo accepts only
 * with a fingerprint, face or PIN. Emailed codes do not: Apollo also resets passwords
 * by email. Codes by text message are planned; add them here once Apollo has them.
>>>>>>> Stashed changes
 */
const ACCEPTED_METHODS = ['totp', 'passkey'];

/** What Apollo says about the second factor (budjit_mfa_requirement.md). */
export interface MfaReport {
  enrolled: boolean;
  /** The factor used, whether or not it is one that counts. */
  method: string | null;
  verifiedAt: Date | null;
}

export type MfaState = 'off' | 'setup_required' | 'sign_in_required' | 'ok';

const report = z.object({
  enrolled: z.boolean(),
  method: z.string().nullish(),
  verified_at: z.iso.datetime({ offset: true }).nullish(),
});

/** Undefined for a report that is missing or cannot be read: never "satisfied". */
export function readMfa(value: unknown): MfaReport | undefined {
  const { success, data } = report.safeParse(value);
  if (!success) return undefined;
  return {
    enrolled: data.enrolled,
    method: data.method ?? null,
    verifiedAt: data.verified_at ? new Date(data.verified_at) : null,
  };
}

/** Worked out on every request, because a check grows old while a session lasts. */
export function mfaState(required: boolean, mfa: MfaReport | undefined): MfaState {
  if (!required) return 'off';
  if (mfa?.enrolled === false) return 'setup_required';
  if (!mfa?.method || !ACCEPTED_METHODS.includes(mfa.method) || !mfa.verifiedAt) return 'sign_in_required';
  const age = Date.now() - mfa.verifiedAt.getTime();
  // A time in the future proves nothing.
  return age >= 0 && age <= MFA_MAX_AGE * 1000 ? 'ok' : 'sign_in_required';
}
