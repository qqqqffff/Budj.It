const formatters = new Map<string, Intl.NumberFormat>();

export function money(cents: number | null | undefined, currency = 'USD', options: { whole?: boolean } = {}): string {
  if (cents == null) return '—';
  const digits = options.whole ? 0 : 2;
  const key = `${currency}${digits}`;
  let format = formatters.get(key);
  if (!format) {
    format = new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits });
    formatters.set(key, format);
  }
  return format.format(cents / 100).replace('-', '−');
}

export const signed = (cents: number, currency?: string): string => (cents > 0 ? '+' : '') + money(cents, currency);

export const percent = (rate: number): string => `${rate.toFixed(2).replace(/\.?0+$/, '')}%`;

/** 'YYYY-MM-DD' without shifting it through a time zone. */
export function day(date: string, options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });
}

export const fullDay = (date: string): string => day(date, { month: 'short', day: 'numeric', year: 'numeric' });

/** A moment, as the date it falls on where the viewer is. */
export const dateOf = (iso: string): string => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export function ago(iso: string | null): string {
  if (!iso) return 'not yet';
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} hr ago`;
  // Relative only within a week; then a full date (app_design_guidelines.md §5).
  const days = Math.floor(minutes / (24 * 60));
  if (days < 7) return days === 1 ? 'yesterday' : `${days} days ago`;
  return dateOf(iso);
}

/** 'FOOD_AND_DRINK' or 'purchase_apr' as words. */
export function words(code: string): string {
  const text = code.toLowerCase().replaceAll('_', ' ').replace(/\bapr\b/, 'APR');
  return text[0]!.toUpperCase() + text.slice(1);
}

export function months(count: number): string {
  const years = Math.floor(count / 12);
  const rest = count % 12;
  const parts = [];
  if (years) parts.push(`${years} yr`);
  if (rest || !years) parts.push(`${rest} mo`);
  return parts.join(' ');
}

export const accountLabel = (a: { name: string; mask: string | null }): string => (a.mask ? `${a.name} ••${a.mask}` : a.name);
