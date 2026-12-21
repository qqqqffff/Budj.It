export interface ProjectionInput {
  targetCents: number;
  savedCents: number;
  targetDate: string | null;
  /** Net contributions over the trailing three months. */
  recentCents: number;
  today: Date;
}

export interface Projection {
  remaining_cents: number;
  months_left: number | null;
  monthly_required_cents: number | null;
  monthly_average_cents: number;
  projected_completion_date: string | null;
  status: 'complete' | 'no_target_date' | 'overdue' | 'ahead' | 'on_track' | 'behind';
}

/** Adds months in UTC, clamping to the last day (Jan 31 + 1 month = Feb 28/29). */
export function addMonths(from: Date, months: number): Date {
  const y = from.getUTCFullYear();
  const m = from.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(from.getUTCDate(), lastDay)));
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export function project(input: ProjectionInput): Projection {
  const { targetCents, savedCents, targetDate, recentCents, today } = input;
  const remaining = Math.max(targetCents - savedCents, 0);
  const average = Math.round(recentCents / 3);
  const base = {
    remaining_cents: remaining,
    months_left: null,
    monthly_required_cents: null,
    monthly_average_cents: average,
    projected_completion_date: null,
  };
  if (remaining === 0) return { ...base, status: 'complete' };

  // Anything further than a century out is not a useful estimate.
  const monthsNeeded = average > 0 ? Math.ceil(remaining / average) : Infinity;
  const projected = monthsNeeded <= 1200 ? isoDay(addMonths(today, monthsNeeded)) : null;
  const result = { ...base, projected_completion_date: projected };

  if (!targetDate) return { ...result, status: 'no_target_date' };
  if (targetDate < isoDay(today)) return { ...result, status: 'overdue' };

  let months = 1;
  while (isoDay(addMonths(today, months)) < targetDate) months++;
  const required = Math.ceil(remaining / months);
  const status = average > required * 1.1 ? 'ahead' : average >= required ? 'on_track' : 'behind';
  return { ...result, months_left: months, monthly_required_cents: required, status };
}
