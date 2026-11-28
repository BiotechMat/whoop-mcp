import { localDate, localIso } from "./dates";
import type { Cycle, Recovery, Sleep, Workout } from "./types";

/**
 * Compact, unit-suffixed representations of WHOOP records.
 * Unit suffixes: _pct (%), _ms (milliseconds), _bpm (beats/min), _h (hours), _min (minutes),
 * _kcal (kilocalories, converted from WHOOP kilojoules), _c (°C), _km, _m.
 * null = not available from WHOOP (not scored yet, unscorable, or not measured by the device).
 */

export const r1 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
export const r2 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
export const hours = (ms: number | null | undefined) => (ms == null ? null : r2(ms / 3_600_000));
export const minutes = (ms: number | null | undefined) => (ms == null ? null : r1(ms / 60_000));
export const kcal = (kj: number | null | undefined) => (kj == null ? null : Math.round(kj / 4.184));

/** Fallback day label for a cycle: WHOOP cycles start when you fall asleep, so shift 6h so 23:00 Mon → Tue. */
export function cycleFallbackDate(c: Cycle): string {
  return localDate(c.start, c.timezone_offset, 6);
}

export function sleepDate(s: Sleep): string {
  return localDate(s.end, s.timezone_offset);
}

export function workoutDate(w: Workout): string {
  return localDate(w.start, w.timezone_offset);
}

export function asleepMs(s: Sleep): number | null {
  const st = s.score?.stage_summary;
  if (!st) return null;
  return st.total_light_sleep_time_milli + st.total_slow_wave_sleep_time_milli + st.total_rem_sleep_time_milli;
}

export function fmtCycle(c: Cycle, date: string) {
  return {
    date,
    id: c.id,
    start: localIso(c.start, c.timezone_offset),
    end: localIso(c.end ?? null, c.timezone_offset),
    ongoing: !c.end,
    state: c.score_state,
    strain: r1(c.score?.strain),
    energy_kcal: kcal(c.score?.kilojoule),
    avg_hr_bpm: c.score?.average_heart_rate ?? null,
    max_hr_bpm: c.score?.max_heart_rate ?? null,
    ...(c.step_count != null ? { steps: c.step_count } : {}),
  };
}

export function fmtRecovery(r: Recovery, date: string | null) {
  const s = r.score;
  return {
    date,
    cycle_id: r.cycle_id,
    state: r.score_state,
    recovery_pct: r1(s?.recovery_score),
    hrv_rmssd_ms: r1(s?.hrv_rmssd_milli),
    resting_hr_bpm: r1(s?.resting_heart_rate),
    spo2_pct: r1(s?.spo2_percentage),
    skin_temp_c: r2(s?.skin_temp_celsius),
    calibrating: s?.user_calibrating ?? null,
  };
}

export function fmtSleep(s: Sleep, opts: { detail?: boolean } = {}) {
  const sc = s.score;
  const st = sc?.stage_summary;
  const need = sc?.sleep_needed;
  const needMs = need ? need.baseline_milli + need.need_from_sleep_debt_milli + need.need_from_recent_strain_milli + need.need_from_recent_nap_milli : null;
  const base = {
    date: sleepDate(s),
    id: s.id,
    nap: s.nap,
    start: localIso(s.start, s.timezone_offset),
    end: localIso(s.end, s.timezone_offset),
    state: s.score_state,
    asleep_h: hours(asleepMs(s)),
    in_bed_h: hours(st?.total_in_bed_time_milli),
    awake_h: hours(st?.total_awake_time_milli),
    light_h: hours(st?.total_light_sleep_time_milli),
    deep_sws_h: hours(st?.total_slow_wave_sleep_time_milli),
    rem_h: hours(st?.total_rem_sleep_time_milli),
    performance_pct: r1(sc?.sleep_performance_percentage),
    efficiency_pct: r1(sc?.sleep_efficiency_percentage),
    consistency_pct: r1(sc?.sleep_consistency_percentage),
    resp_rate_bpm: r1(sc?.respiratory_rate),
    need_h: hours(needMs),
  };
  if (!opts.detail) return base;
  return {
    ...base,
    no_data_h: hours(st?.total_no_data_time_milli),
    sleep_cycles: st?.sleep_cycle_count ?? null,
    disturbances: st?.disturbance_count ?? null,
    need_breakdown_h: need
      ? {
          baseline: hours(need.baseline_milli),
          sleep_debt: hours(need.need_from_sleep_debt_milli),
          recent_strain: hours(need.need_from_recent_strain_milli),
          recent_nap: hours(need.need_from_recent_nap_milli),
        }
      : null,
  };
}

export function fmtWorkout(w: Workout, opts: { zones?: boolean } = { zones: true }) {
  const sc = w.score;
  const z = sc?.zone_durations;
  return {
    date: workoutDate(w),
    id: w.id,
    sport: w.sport_name,
    start: localIso(w.start, w.timezone_offset),
    end: localIso(w.end, w.timezone_offset),
    duration_min: minutes(Date.parse(w.end) - Date.parse(w.start)),
    state: w.score_state,
    strain: r1(sc?.strain),
    avg_hr_bpm: sc?.average_heart_rate ?? null,
    max_hr_bpm: sc?.max_heart_rate ?? null,
    energy_kcal: kcal(sc?.kilojoule),
    distance_km: sc?.distance_meter != null ? r2(sc.distance_meter / 1000) : null,
    altitude_gain_m: r1(sc?.altitude_gain_meter),
    hr_recorded_pct: r1(sc?.percent_recorded),
    ...(opts.zones
      ? {
          hr_zones_min: z
            ? [z.zone_zero_milli, z.zone_one_milli, z.zone_two_milli, z.zone_three_milli, z.zone_four_milli, z.zone_five_milli].map((ms) => minutes(ms))
            : null,
        }
      : {}),
  };
}

/** Basic stats for a series, ignoring nulls. slope_per_week: least-squares trend over the day index. */
export function stats(values: Array<{ day: number; v: number | null }>, digits = 1) {
  const pts = values.filter((p): p is { day: number; v: number } => p.v != null && Number.isFinite(p.v));
  const n = pts.length;
  if (n === 0) return { n: 0, mean: null, sd: null, min: null, max: null, slope_per_week: null };
  const round = (x: number) => Math.round(x * 10 ** digits) / 10 ** digits;
  const mean = pts.reduce((a, p) => a + p.v, 0) / n;
  const sd = n > 1 ? Math.sqrt(pts.reduce((a, p) => a + (p.v - mean) ** 2, 0) / (n - 1)) : null;
  let slope: number | null = null;
  if (n >= 3) {
    const mx = pts.reduce((a, p) => a + p.day, 0) / n;
    const sxx = pts.reduce((a, p) => a + (p.day - mx) ** 2, 0);
    if (sxx > 0) slope = (pts.reduce((a, p) => a + (p.day - mx) * (p.v - mean), 0) / sxx) * 7;
  }
  return {
    n,
    mean: round(mean),
    sd: sd == null ? null : round(sd),
    min: round(Math.min(...pts.map((p) => p.v))),
    max: round(Math.max(...pts.map((p) => p.v))),
    slope_per_week: slope == null ? null : round(slope),
  };
}
