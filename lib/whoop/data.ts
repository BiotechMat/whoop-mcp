import { whoop } from "./client";
import { addDays, daysBetweenInclusive, queryWindow, todayUtc, type DateRange } from "./dates";
import { asleepMs, cycleFallbackDate, hours, kcal, minutes, r1, r2, sleepDate, workoutDate } from "./format";
import type { Cycle, Recovery, Sleep, Workout } from "./types";

/**
 * Fetches WHOOP records covering a local-date range and labels each with its WHOOP "day":
 * the local date you woke up (sleep end). Cycles and recoveries inherit the day of the
 * main sleep that starts/precedes them; workouts use their local start date.
 */

export interface Window {
  range: DateRange;
  cycles: Cycle[];
  recoveries: Recovery[];
  sleeps: Sleep[];
  workouts: Workout[];
  /** true when WHOOP had more records than we fetched (oldest day may be incomplete). */
  truncated: { cycles: boolean; recoveries: boolean; sleeps: boolean; workouts: boolean };
  cycleDate: (c: Cycle) => string;
  recoveryDate: (r: Recovery) => string | null;
}

type Kind = "cycles" | "recoveries" | "sleeps" | "workouts";

export async function fetchWindow(range: DateRange, kinds: Kind[], maxPerKind?: number): Promise<Window> {
  const { start, end } = queryWindow(range);
  const days = daysBetweenInclusive(range.start_date, range.end_date) + 4;
  const cap = (perDay: number) => Math.min(maxPerKind ?? 2000, Math.ceil(days * perDay) + 10);
  const want = new Set<Kind>(kinds);
  // Cycle and recovery dates are derived from sleeps.
  if (want.has("cycles") || want.has("recoveries")) want.add("sleeps");

  const empty = { records: [] as never[], nextToken: null };
  const [cycles, recoveries, sleeps, workouts] = await Promise.all([
    want.has("cycles") ? whoop.cycles({ start, end, maxRecords: cap(1.2) }) : empty,
    want.has("recoveries") ? whoop.recoveries({ start, end, maxRecords: cap(1.2) }) : empty,
    want.has("sleeps") ? whoop.sleeps({ start, end, maxRecords: cap(2.5) }) : empty,
    want.has("workouts") ? whoop.workouts({ start, end, maxRecords: cap(4) }) : empty,
  ]);

  const mainSleepByCycle = new Map<number, Sleep>();
  const sleepById = new Map<string, Sleep>();
  for (const s of sleeps.records as Sleep[]) {
    sleepById.set(s.id, s);
    if (s.nap) continue;
    const prev = mainSleepByCycle.get(s.cycle_id);
    if (!prev || (asleepMs(s) ?? 0) > (asleepMs(prev) ?? 0)) mainSleepByCycle.set(s.cycle_id, s);
  }
  const cycleDate = (c: Cycle) => {
    const s = mainSleepByCycle.get(c.id);
    return s ? sleepDate(s) : cycleFallbackDate(c);
  };
  const cycleById = new Map<number, Cycle>((cycles.records as Cycle[]).map((c) => [c.id, c]));
  const recoveryDate = (r: Recovery) => {
    const s = sleepById.get(r.sleep_id);
    if (s) return sleepDate(s);
    const c = cycleById.get(r.cycle_id);
    if (c) return cycleDate(c);
    return null;
  };

  // resolveRange defaults "today" generously (UTC+14). If nothing is dated after the UTC
  // date, clamp the range so callers don't see an empty future day.
  let finalRange = range;
  const utc = todayUtc();
  if (range.end_date > utc && range.start_date <= utc) {
    const dates = [
      ...(sleeps.records as Sleep[]).map(sleepDate),
      ...(workouts.records as Workout[]).map(workoutDate),
      ...(cycles.records as Cycle[]).map(cycleDate),
    ];
    if (!dates.some((d) => d > utc)) {
      const shift = daysBetweenInclusive(utc, range.end_date) - 1;
      // The query window is padded by 2 days before start, so shifting start back 1 day stays covered.
      finalRange = { start_date: range.floating ? addDays(range.start_date, -shift) : range.start_date, end_date: utc };
    }
  }
  finalRange = { start_date: finalRange.start_date, end_date: finalRange.end_date };

  return {
    range: finalRange,
    cycles: cycles.records as Cycle[],
    recoveries: recoveries.records as Recovery[],
    sleeps: sleeps.records as Sleep[],
    workouts: workouts.records as Workout[],
    truncated: {
      cycles: !!cycles.nextToken,
      recoveries: !!recoveries.nextToken,
      sleeps: !!sleeps.nextToken,
      workouts: !!workouts.nextToken,
    },
    cycleDate,
    recoveryDate,
  };
}

/**
 * Filter dated items to the range, newest first, and apply a record limit.
 * When cut short, whole days are kept and `continue_with` tells the caller how to fetch the next (older) page.
 */
export function paginateByDate<T extends { date: string | null }>(
  items: T[],
  range: DateRange,
  limit: number,
  sourceTruncated: boolean,
): { records: T[]; continue_with: { start_date: string; end_date: string } | null } {
  let inRange = items
    .filter((i) => i.date != null && i.date >= range.start_date && i.date <= range.end_date)
    .sort((a, b) => (a.date! < b.date! ? 1 : a.date! > b.date! ? -1 : 0));

  let cutDate: string | null = null;
  if (sourceTruncated && inRange.length > 0) {
    // The oldest fetched day may be partial: drop it and resume from it.
    cutDate = inRange[inRange.length - 1].date!;
  }
  if (inRange.length > limit) {
    const d = inRange[limit].date!;
    cutDate = cutDate && cutDate > d ? cutDate : d;
  }
  if (cutDate) {
    const kept = inRange.filter((i) => i.date! > cutDate!);
    // Never return an empty page because a single day exceeds the limit.
    inRange = kept.length > 0 ? kept : inRange.slice(0, limit);
    const resumeEnd = kept.length > 0 ? cutDate : addDays(cutDate, -1);
    return {
      records: inRange,
      continue_with: resumeEnd >= range.start_date ? { start_date: range.start_date, end_date: resumeEnd } : null,
    };
  }
  return { records: inRange, continue_with: null };
}

export interface DayRow {
  date: string;
  recovery_pct: number | null;
  hrv_rmssd_ms: number | null;
  resting_hr_bpm: number | null;
  spo2_pct: number | null;
  skin_temp_c: number | null;
  day_strain: number | null;
  energy_kcal: number | null;
  avg_hr_bpm: number | null;
  sleep_h: number | null;
  sleep_need_h: number | null;
  sleep_performance_pct: number | null;
  sleep_efficiency_pct: number | null;
  sleep_consistency_pct: number | null;
  deep_sws_h: number | null;
  rem_h: number | null;
  resp_rate_bpm: number | null;
  nap_h: number | null;
  workouts: number;
  workout_min: number | null;
  workout_strain_max: number | null;
}

/** One row per local day in the range (oldest first), joining cycle, recovery, sleep and workouts. */
export function buildDays(w: Window): DayRow[] {
  const days = new Map<string, DayRow>();
  const n = daysBetweenInclusive(w.range.start_date, w.range.end_date);
  for (let i = 0; i < n; i++) {
    const date = addDays(w.range.start_date, i);
    days.set(date, {
      date,
      recovery_pct: null,
      hrv_rmssd_ms: null,
      resting_hr_bpm: null,
      spo2_pct: null,
      skin_temp_c: null,
      day_strain: null,
      energy_kcal: null,
      avg_hr_bpm: null,
      sleep_h: null,
      sleep_need_h: null,
      sleep_performance_pct: null,
      sleep_efficiency_pct: null,
      sleep_consistency_pct: null,
      deep_sws_h: null,
      rem_h: null,
      resp_rate_bpm: null,
      nap_h: null,
      workouts: 0,
      workout_min: null,
      workout_strain_max: null,
    });
  }

  for (const c of w.cycles) {
    const d = days.get(w.cycleDate(c));
    if (!d || !c.score) continue;
    d.day_strain = r1(c.score.strain);
    d.energy_kcal = kcal(c.score.kilojoule);
    d.avg_hr_bpm = c.score.average_heart_rate;
  }
  for (const r of w.recoveries) {
    const date = w.recoveryDate(r);
    const d = date ? days.get(date) : undefined;
    if (!d || !r.score) continue;
    d.recovery_pct = r1(r.score.recovery_score);
    d.hrv_rmssd_ms = r1(r.score.hrv_rmssd_milli);
    d.resting_hr_bpm = r1(r.score.resting_heart_rate);
    d.spo2_pct = r1(r.score.spo2_percentage);
    d.skin_temp_c = r2(r.score.skin_temp_celsius);
  }
  const mainSleepMs = new Map<string, number>();
  for (const s of w.sleeps) {
    const d = days.get(sleepDate(s));
    if (!d || !s.score) continue;
    const ms = asleepMs(s) ?? 0;
    if (s.nap) {
      d.nap_h = r2((d.nap_h ?? 0) + ms / 3_600_000);
      continue;
    }
    if ((mainSleepMs.get(d.date) ?? -1) >= ms) continue; // keep the longest main sleep
    mainSleepMs.set(d.date, ms);
    const sc = s.score;
    const need = sc.sleep_needed;
    d.sleep_h = hours(ms);
    d.sleep_need_h = hours(need.baseline_milli + need.need_from_sleep_debt_milli + need.need_from_recent_strain_milli + need.need_from_recent_nap_milli);
    d.sleep_performance_pct = r1(sc.sleep_performance_percentage);
    d.sleep_efficiency_pct = r1(sc.sleep_efficiency_percentage);
    d.sleep_consistency_pct = r1(sc.sleep_consistency_percentage);
    d.deep_sws_h = hours(sc.stage_summary.total_slow_wave_sleep_time_milli);
    d.rem_h = hours(sc.stage_summary.total_rem_sleep_time_milli);
    d.resp_rate_bpm = r1(sc.respiratory_rate);
  }
  for (const wo of w.workouts) {
    const d = days.get(workoutDate(wo));
    if (!d) continue;
    d.workouts += 1;
    d.workout_min = r1((d.workout_min ?? 0) + (minutes(Date.parse(wo.end) - Date.parse(wo.start)) ?? 0));
    const s = r1(wo.score?.strain);
    if (s != null) d.workout_strain_max = Math.max(d.workout_strain_max ?? 0, s);
  }
  return [...days.values()];
}
