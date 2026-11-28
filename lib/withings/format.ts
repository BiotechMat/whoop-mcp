import { r1, r2 } from "../whoop/format";

/** Shaping of raw Withings records into compact rows with units in the key. */

export const WITHINGS_UNITS =
  "Units in key suffixes: _kg, _pct %, _mmhg, _bpm beats/min (resp_rate_bpm = breaths/min), _c °C, _m, _km, _m_s metres/second, _h hours, _min minutes, _kcal, _ms. null or an absent key = Withings has no value for it (the device does not measure it, or it was not recorded). Dates and times are local to the user.";

/** Withings measure type code -> output key. Codes and units are from the Measure - Getmeas reference. */
export const MEASURE_KEYS: Record<number, string> = {
  1: "weight_kg",
  4: "height_m",
  5: "fat_free_mass_kg",
  6: "fat_ratio_pct",
  8: "fat_mass_kg",
  9: "diastolic_mmhg",
  10: "systolic_mmhg",
  11: "heart_rate_bpm",
  12: "temperature_c",
  54: "spo2_pct",
  71: "body_temperature_c",
  73: "skin_temperature_c",
  76: "muscle_mass_kg",
  77: "hydration_kg",
  88: "bone_mass_kg",
  91: "pulse_wave_velocity_m_s",
  123: "vo2max_ml_min_kg",
  130: "afib_result",
  135: "ecg_qrs_interval",
  136: "ecg_pr_interval",
  137: "ecg_qt_interval",
  138: "ecg_qtc_interval",
  139: "afib_result_ppg",
  155: "vascular_age",
  168: "extracellular_water_kg",
  169: "intracellular_water_kg",
  170: "visceral_fat_index",
  196: "nerve_response_score",
  226: "basal_metabolic_rate",
  227: "metabolic_age",
  229: "electrochemical_skin_conductance",
};

/** Per-limb segment readings: several values share one type, so they cannot be one key. */
const SEGMENT_TYPES = new Set([173, 174, 175]);

export const METRIC_GROUPS: Record<string, string[]> = {
  body_composition: ["weight_kg", "fat_ratio_pct", "fat_mass_kg", "fat_free_mass_kg", "muscle_mass_kg", "bone_mass_kg", "hydration_kg", "visceral_fat_index", "extracellular_water_kg", "intracellular_water_kg", "basal_metabolic_rate", "metabolic_age", "height_m"],
  blood_pressure: ["systolic_mmhg", "diastolic_mmhg", "heart_rate_bpm"],
  heart: ["heart_rate_bpm", "pulse_wave_velocity_m_s", "vascular_age", "vo2max_ml_min_kg", "spo2_pct", "afib_result", "afib_result_ppg", "ecg_qrs_interval", "ecg_pr_interval", "ecg_qt_interval", "ecg_qtc_interval"],
  temperature: ["temperature_c", "body_temperature_c", "skin_temperature_c"],
};

export interface RawMeasure {
  value: number;
  type: number;
  unit: number;
}

export interface RawMeasureGroup {
  grpid?: number;
  date: number;
  category?: number;
  timezone?: string;
  measures?: RawMeasure[];
}

function validZone(tz: string | null | undefined): string {
  if (tz) {
    try {
      new Intl.DateTimeFormat("en-CA", { timeZone: tz });
      return tz;
    } catch {
      /* fall through */
    }
  }
  return "UTC";
}

/** Local date and minute-precision time of a unix timestamp in an IANA zone. */
export function localStamp(epochSec: number, tz: string | null | undefined): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: validZone(tz), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(epochSec * 1000));
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const date = `${g("year")}-${g("month")}-${g("day")}`;
  return { date, time: `${date}T${g("hour")}:${g("minute")}` };
}

/** Real value = value × 10^unit (e.g. value 80250, unit -3 = 80.25). */
export function measureValue(m: RawMeasure): number {
  const v = m.value * 10 ** m.unit;
  return Math.round(v * 1000) / 1000;
}

export function fmtMeasureGroup(g: RawMeasureGroup, fallbackTz: string | null) {
  const stamp = localStamp(g.date, g.timezone ?? fallbackTz);
  const row: Record<string, string | number | null> & { date: string } = { date: stamp.date, time: stamp.time };
  for (const m of g.measures ?? []) {
    if (SEGMENT_TYPES.has(m.type) || typeof m.value !== "number" || typeof m.unit !== "number") continue;
    row[MEASURE_KEYS[m.type] ?? `type_${m.type}`] = measureValue(m);
  }
  return row;
}

type Data = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const hoursOf = (sec: unknown) => (num(sec) == null ? null : r2(num(sec)! / 3600));
const minsOf = (sec: unknown) => (num(sec) == null ? null : r1(num(sec)! / 60));
const kmOf = (m: unknown) => (num(m) == null ? null : r2(num(m)! / 1000));
const whole = (v: unknown) => (num(v) == null ? null : Math.round(num(v)!));

export const ACTIVITY_FIELDS = ["steps", "distance", "elevation", "soft", "moderate", "intense", "active", "calories", "totalcalories", "hr_average", "hr_min", "hr_max", "hr_zone_0", "hr_zone_1", "hr_zone_2", "hr_zone_3"];

export function fmtActivity(a: Data & { date?: string }) {
  return {
    date: typeof a.date === "string" ? a.date : null,
    steps: whole(a.steps),
    distance_km: kmOf(a.distance),
    floors_climbed: whole(a.elevation),
    active_min: minsOf(a.active),
    light_activity_min: minsOf(a.soft),
    moderate_activity_min: minsOf(a.moderate),
    intense_activity_min: minsOf(a.intense),
    active_kcal: whole(a.calories),
    total_kcal: whole(a.totalcalories),
    avg_hr_bpm: whole(a.hr_average),
    min_hr_bpm: whole(a.hr_min),
    max_hr_bpm: whole(a.hr_max),
  };
}

export const SLEEP_FIELDS = [
  "total_timeinbed", "total_sleep_time", "asleepduration", "lightsleepduration", "remsleepduration", "deepsleepduration", "sleep_efficiency", "sleep_latency", "wakeup_latency", "wakeupduration", "wakeupcount", "waso",
  "nb_rem_episodes", "out_of_bed_count", "hr_average", "hr_min", "hr_max", "rr_average", "rr_min", "rr_max", "snoring", "snoringepisodecount", "sleep_score", "breathing_disturbances_intensity", "apnea_hypopnea_index",
  "rmssd_start_avg", "rmssd_end_avg",
];

export interface RawSeries {
  id?: number;
  date?: string;
  timezone?: string;
  startdate?: number;
  enddate?: number;
  category?: number;
  data?: Data;
}

export function fmtSleepSummary(s: RawSeries) {
  const d = s.data ?? {};
  const eff = num(d.sleep_efficiency);
  return {
    date: typeof s.date === "string" ? s.date : s.enddate ? localStamp(s.enddate, s.timezone).date : null,
    start: s.startdate ? localStamp(s.startdate, s.timezone).time : null,
    end: s.enddate ? localStamp(s.enddate, s.timezone).time : null,
    in_bed_h: hoursOf(d.total_timeinbed),
    asleep_h: hoursOf(d.total_sleep_time ?? d.asleepduration),
    light_h: hoursOf(d.lightsleepduration),
    deep_h: hoursOf(d.deepsleepduration),
    rem_h: hoursOf(d.remsleepduration),
    awake_h: hoursOf(d.wakeupduration),
    // Documented as a ratio of sleep time over time in bed.
    sleep_efficiency_pct: eff == null ? null : r1(eff <= 1 ? eff * 100 : eff),
    time_to_fall_asleep_min: minsOf(d.sleep_latency),
    wakeups: whole(d.wakeupcount),
    out_of_bed_count: whole(d.out_of_bed_count),
    sleep_score: whole(d.sleep_score),
    avg_hr_bpm: whole(d.hr_average),
    min_hr_bpm: whole(d.hr_min),
    max_hr_bpm: whole(d.hr_max),
    resp_rate_bpm: r1(num(d.rr_average)),
    hrv_rmssd_start_ms: r1(num(d.rmssd_start_avg)),
    hrv_rmssd_end_ms: r1(num(d.rmssd_end_avg)),
    snoring_min: minsOf(d.snoring),
    snoring_episodes: whole(d.snoringepisodecount),
    breathing_disturbances_intensity: num(d.breathing_disturbances_intensity),
    apnea_hypopnea_index: num(d.apnea_hypopnea_index),
  };
}

export const WORKOUT_FIELDS = ["calories", "intensity", "manual_distance", "manual_calories", "hr_average", "hr_min", "hr_max", "hr_zone_0", "hr_zone_1", "hr_zone_2", "hr_zone_3", "pause_duration", "spo2_average", "steps", "distance", "elevation", "pool_laps", "strokes", "pool_length"];

/** Long-standing Withings workout category codes. Anything else is reported by its code alone. */
const WORKOUT_CATEGORIES: Record<number, string> = {
  1: "walk", 2: "run", 3: "hiking", 4: "skating", 5: "bmx", 6: "cycling", 7: "swimming", 8: "surfing", 9: "kitesurfing", 10: "windsurfing", 11: "bodyboard", 12: "tennis", 13: "table tennis", 14: "squash",
  15: "badminton", 16: "weights", 17: "calisthenics", 18: "elliptical", 19: "pilates", 20: "basketball", 21: "soccer", 22: "football", 23: "rugby", 24: "volleyball", 25: "water polo", 26: "horse riding",
  27: "golf", 28: "yoga", 29: "dancing", 30: "boxing", 31: "fencing", 32: "wrestling", 33: "martial arts", 34: "skiing", 35: "snowboarding", 36: "other", 187: "rowing", 188: "zumba", 191: "baseball",
  192: "handball", 193: "hockey", 194: "ice hockey", 195: "climbing", 196: "ice skating", 272: "multi-sport", 306: "indoor walk", 307: "indoor run", 308: "indoor cycling",
};

export function fmtWithingsWorkout(s: RawSeries) {
  const d = s.data ?? {};
  const dur = s.startdate && s.enddate ? s.enddate - s.startdate - (num(d.pause_duration) ?? 0) : null;
  return {
    id: s.id ?? null,
    date: typeof s.date === "string" ? s.date : s.startdate ? localStamp(s.startdate, s.timezone).date : null,
    start: s.startdate ? localStamp(s.startdate, s.timezone).time : null,
    end: s.enddate ? localStamp(s.enddate, s.timezone).time : null,
    activity: s.category != null ? (WORKOUT_CATEGORIES[s.category] ?? `category ${s.category}`) : null,
    category_code: s.category ?? null,
    duration_min: dur == null ? null : r1(dur / 60),
    active_kcal: whole(d.calories ?? d.manual_calories),
    distance_km: kmOf(d.distance ?? d.manual_distance),
    steps: whole(d.steps),
    avg_hr_bpm: whole(d.hr_average),
    min_hr_bpm: whole(d.hr_min),
    max_hr_bpm: whole(d.hr_max),
    hr_zone_min: { light: minsOf(d.hr_zone_0), moderate: minsOf(d.hr_zone_1), intense: minsOf(d.hr_zone_2), maximal: minsOf(d.hr_zone_3) },
    spo2_avg_pct: r1(num(d.spo2_average)),
  };
}
