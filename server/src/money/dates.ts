import { addMonths } from './projection.js';

export { addMonths };
export const isoDay = (d: Date): string => d.toISOString().slice(0, 10);
export const parseDay = (day: string): Date => new Date(`${day}T00:00:00Z`);
export const addDays = (day: string, days: number): string =>
  isoDay(new Date(parseDay(day).getTime() + days * 86_400_000));
export const daysBetween = (a: string, b: string): number =>
  Math.round((parseDay(b).getTime() - parseDay(a).getTime()) / 86_400_000);
