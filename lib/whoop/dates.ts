/** Date helpers. All "dates" are YYYY-MM-DD in the wearer's local time (from WHOOP's timezone_offset). */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export function isDate(s: string): boolean {
  return DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
}

export function offsetMinutes(offset: string | undefined | null): number {
  if (!offset || offset === "Z") return 0;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(offset);
  if (!m) return 0;
  const mins = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -mins : mins;
}

/** Local calendar date of an instant, given a WHOOP timezone_offset like "-05:00". */
export function localDate(iso: string, offset: string | undefined | null, shiftHours = 0): string {
  const t = Date.parse(iso) + offsetMinutes(offset) * 60_000 + shiftHours * 3_600_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** ISO instant rendered in the wearer's local offset, e.g. 2026-11-25T23:14-05:00 (minute precision). */
export function localIso(iso: string | null | undefined, offset: string | undefined | null): string | null {
  if (!iso) return null;
  const mins = offsetMinutes(offset);
  const t = new Date(Date.parse(iso) + mins * 60_000).toISOString().slice(0, 16);
  const sign = mins < 0 ? "-" : "+";
  const a = Math.abs(mins);
  const off = `${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
  return `${t}${off}`;
}

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetweenInclusive(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS) + 1;
}

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export interface DateRange {
  start_date: string;
  end_date: string;
  /** Internal: start was derived from `days`, so it moves with the end date when "today" is clamped. */
  floating?: boolean;
}

/**
 * Resolve user input into an inclusive local-date range.
 * Defaults: end_date = today; start_date = end_date - (days - 1).
 * "Today" is computed generously (UTC+14) so the newest local day is never cut off.
 */
export function resolveRange(input: { start_date?: string; end_date?: string; days?: number }, defaultDays: number, maxDays: number): DateRange {
  const today = new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10);
  let end = input.end_date ?? today;
  if (!isDate(end)) throw new Error(`end_date must be YYYY-MM-DD (got "${end}")`);
  if (end > today) end = today;
  let start = input.start_date ?? addDays(end, -((input.days ?? defaultDays) - 1));
  if (!isDate(start)) throw new Error(`start_date must be YYYY-MM-DD (got "${start}")`);
  if (start > end) throw new Error(`start_date (${start}) is after end_date (${end})`);
  if (daysBetweenInclusive(start, end) > maxDays) start = addDays(end, -(maxDays - 1));
  const floating = !input.start_date;
  return floating ? { start_date: start, end_date: end, floating } : { start_date: start, end_date: end };
}

/** WHOOP query window that safely covers the local-date range for any timezone and sleep that starts the evening before. */
export function queryWindow(r: DateRange): { start: string; end: string } {
  const start = new Date(Date.parse(`${r.start_date}T00:00:00Z`) - 2 * DAY_MS).toISOString();
  const endMs = Math.min(Date.parse(`${r.end_date}T00:00:00Z`) + 2 * DAY_MS, Date.now() + 60_000);
  return { start, end: new Date(endMs).toISOString() };
}
