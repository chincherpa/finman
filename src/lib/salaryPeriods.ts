/**
 * Salary periods: from one salary payment up to the day before the next one.
 * Pure functions – the DB access lives in queries.ts.
 */

/** Who pays the salary (matched case-insensitively against payee and raw recipient). Change on a job switch. */
export const SALARY_PAYER = "bertrandt";
/** Only bookings with this purpose start a period; travel-expense refunds from the same payer do not. */
export const SALARY_PURPOSE = /lohn\s*\/\s*gehalt/i;
/** A salary above this multiple of the median counts as a bonus month (Urlaubs-/Weihnachtsgeld). */
const BONUS_FACTOR = 1.3;

export interface SalaryPeriod {
  /** Salary booking day, YYYY-MM-DD (day 0). */
  start: string;
  /** Last day of the period, inclusive. */
  end: string;
  salaryCents: number;
  /** Number of days in the period (end - start + 1). */
  days: number;
  /** "Okt 26" – month of the salary payment. */
  label: string;
  /** Newest period: no next salary yet. */
  open: boolean;
  bonus: boolean;
}

export interface SalaryPeriodData extends SalaryPeriod {
  /** Running balance per day since the salary, in cents. */
  series: number[];
}

export function isSalary(t: { payee: string | null; rawName: string; purpose: string; amountCents: number }): boolean {
  if (t.amountCents <= 0) return false;
  const who = `${t.payee ?? ""} ${t.rawName}`.toLowerCase();
  return who.includes(SALARY_PAYER) && SALARY_PURPOSE.test(t.purpose);
}

const DAY = 86_400_000;
const utc = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));

export function addDays(date: string, n: number): string {
  return new Date(utc(date) + n * DAY).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((utc(to) - utc(from)) / DAY);
}

const MONTHS = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];

export function periodLabel(start: string): string {
  return `${MONTHS[+start.slice(5, 7) - 1]} ${start.slice(2, 4)}`;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Cuts salary bookings into periods, newest first. Several salary bookings on one day start a single period.
 * The newest period runs until `lastDate` (today, or the last imported booking).
 */
export function buildPeriods(salaries: Array<{ date: string; amountCents: number }>, lastDate: string): SalaryPeriod[] {
  const byDay = new Map<string, number>();
  for (const s of [...salaries].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!byDay.has(s.date)) byDay.set(s.date, s.amountCents);
  }
  const days = [...byDay.keys()];
  if (!days.length) return [];
  const limit = median([...byDay.values()]) * BONUS_FACTOR;

  return days.map((start, i) => {
    const next = days[i + 1];
    const end = next ? addDays(next, -1) : lastDate < start ? start : lastDate;
    const salaryCents = byDay.get(start)!;
    return {
      start, end, salaryCents, days: daysBetween(start, end) + 1, label: periodLabel(start),
      open: !next, bonus: salaryCents > limit,
    };
  }).reverse();
}

/** Running balance for each day of the period (index = days since salary), counting every booking. */
export function periodSeries(p: SalaryPeriod, daily: Map<string, number>): number[] {
  const out: number[] = [];
  let sum = 0;
  for (let d = 0; d < p.days; d++) {
    sum += daily.get(addDays(p.start, d)) ?? 0;
    out.push(sum);
  }
  return out;
}
