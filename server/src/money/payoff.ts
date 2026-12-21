/** Effect of paying a fixed amount every month, at a fixed rate with no new charges. */
export interface Payoff {
  payment_cents: number;
  /** Null when the payment never clears the balance (or takes over 50 years). */
  months: number | null;
  total_interest_cents: number | null;
  /** How the next payment splits. */
  interest_cents: number;
  principal_cents: number;
  /** Balance after each month, starting with today's. */
  balances: number[];
}

const MAX_MONTHS = 600;

export const monthlyInterest = (balanceCents: number, annualRate: number): number =>
  Math.round((balanceCents * annualRate) / 1200);

export function payoff(balanceCents: number, annualRate: number, paymentCents: number): Payoff {
  const first = monthlyInterest(balanceCents, annualRate);
  const interest = Math.min(first, paymentCents);
  const result: Payoff = {
    payment_cents: paymentCents, months: null, total_interest_cents: null,
    interest_cents: interest, principal_cents: Math.min(paymentCents - interest, balanceCents),
    balances: [balanceCents],
  };
  if (balanceCents <= 0) return { ...result, months: 0, total_interest_cents: 0 };
  if (paymentCents <= first) return result;

  let balance = balanceCents;
  let total = 0;
  for (let month = 1; month <= MAX_MONTHS; month++) {
    const charged = monthlyInterest(balance, annualRate);
    total += charged;
    balance = Math.max(balance + charged - paymentCents, 0);
    result.balances.push(balance);
    if (balance === 0) return { ...result, months: month, total_interest_cents: total };
  }
  return result;
}
