import { z } from 'zod';

export const id = z.uuid();
/** Money is integer cents. The cap keeps sums exact in JavaScript. */
export const cents = z.int().min(0).max(1_000_000_000_000);
export const currency = z.string().regex(/^[A-Z]{3}$/);
export const date = z.iso.date();

/** Builds `SET a = $n, b = $n+1` from validated fields; keys come from the zod schema only. */
export function setClause(fields: Record<string, unknown>, firstParam: number) {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  return {
    sql: [...entries.map(([k], i) => `${k} = $${firstParam + i}`), 'updated_at = now()'].join(', '),
    values: entries.map(([, v]) => v),
  };
}

/**
 * The caller's calendar day (`?today=`), so due dates follow their time zone.
 * Only a day either side of UTC is possible; anything else is ignored.
 */
export function today(req: { query: Record<string, unknown> }): string {
  const utc = new Date().toISOString().slice(0, 10);
  const asked = date.safeParse(req.query.today);
  if (!asked.success) return utc;
  const apart = Math.abs(Date.parse(asked.data) - Date.parse(utc));
  return apart <= 86_400_000 ? asked.data : utc;
}
