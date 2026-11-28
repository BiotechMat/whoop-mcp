import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { WhoopReauthRequired } from "./whoop/auth";
import { whoop, WhoopApiError } from "./whoop/client";
import { buildDays, fetchWindow, paginateByDate, type DayRow } from "./whoop/data";
import { addDays, daysBetweenInclusive, resolveRange } from "./whoop/dates";
import { fmtCycle, fmtRecovery, fmtSleep, fmtWorkout, r1, r2, sleepDate, stats } from "./whoop/format";
import type { Sleep } from "./whoop/types";

const UNITS =
  "Units in key suffixes: _pct %, _ms milliseconds, _bpm beats/min (resp_rate_bpm = breaths/min), _h hours, _min minutes, _kcal kilocalories, _c °C, _km, _m. strain is WHOOP 0–21. null = not available from WHOOP (not yet scored, unscorable, or not measured). Times are local to the wearer. 'date' = WHOOP day, labelled by the local date you woke up.";

const dateArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

const rangeArgs = {
  start_date: dateArg.optional().describe("First local date (YYYY-MM-DD), inclusive. Defaults to end_date minus `days`."),
  end_date: dateArg.optional().describe("Last local date (YYYY-MM-DD), inclusive. Defaults to today."),
  days: z.number().int().min(1).max(365).optional().describe("Number of days ending at end_date when start_date is omitted. Default 7."),
  limit: z.number().int().min(5).max(200).optional().describe("Max records to return (default 50). If more exist, `continue_with` gives the range for the next, older page."),
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function fail(err: unknown) {
  let message: string;
  if (err instanceof WhoopReauthRequired) message = err.message;
  else if (err instanceof WhoopApiError) message = err.message;
  else if (err instanceof Error) message = err.message;
  else message = String(err);
  console.error("[whoop-mcp] tool error:", message);
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }] };
}

function safe<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return json(await fn(args));
    } catch (err) {
      return fail(err);
    }
  };
}

function metricStats(rows: DayRow[], start: string) {
  const series = (k: keyof DayRow) => rows.map((r) => ({ day: daysBetweenInclusive(start, r.date) - 1, v: r[k] as number | null }));
  return {
    recovery_pct: stats(series("recovery_pct")),
    hrv_rmssd_ms: stats(series("hrv_rmssd_ms")),
    resting_hr_bpm: stats(series("resting_hr_bpm")),
    day_strain: stats(series("day_strain")),
    sleep_h: stats(series("sleep_h"), 2),
    sleep_performance_pct: stats(series("sleep_performance_pct")),
    sleep_efficiency_pct: stats(series("sleep_efficiency_pct")),
    sleep_consistency_pct: stats(series("sleep_consistency_pct")),
    deep_sws_h: stats(series("deep_sws_h"), 2),
    rem_h: stats(series("rem_h"), 2),
    resp_rate_bpm: stats(series("resp_rate_bpm")),
    spo2_pct: stats(series("spo2_pct")),
    skin_temp_c: stats(series("skin_temp_c"), 2),
    energy_kcal: stats(series("energy_kcal"), 0),
  };
}

function compactStats(rows: DayRow[]) {
  const mean = (k: keyof DayRow, d = 1) => {
    const v = rows.map((r) => r[k] as number | null).filter((x): x is number => x != null);
    return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10 ** d) / 10 ** d : null;
  };
  return {
    days_with_recovery: rows.filter((r) => r.recovery_pct != null).length,
    recovery_pct: mean("recovery_pct"),
    hrv_rmssd_ms: mean("hrv_rmssd_ms"),
    resting_hr_bpm: mean("resting_hr_bpm"),
    day_strain: mean("day_strain"),
    sleep_h: mean("sleep_h", 2),
    sleep_performance_pct: mean("sleep_performance_pct"),
    sleep_efficiency_pct: mean("sleep_efficiency_pct"),
    resp_rate_bpm: mean("resp_rate_bpm"),
    workouts: rows.reduce((a, r) => a + r.workouts, 0),
    workout_min: r1(rows.reduce((a, r) => a + (r.workout_min ?? 0), 0)),
  };
}

export function registerTools(server: McpServer) {
  server.registerTool(
    "whoop_today",
    {
      title: "WHOOP: today",
      description:
        "Latest available WHOOP snapshot: current cycle strain, today's recovery (score, HRV, resting HR, SpO2, skin temp), last night's sleep, and today's workouts.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    safe(async () => {
      const [cycles, recoveries, sleeps] = await Promise.all([
        whoop.cycles({ maxRecords: 1 }),
        whoop.recoveries({ maxRecords: 1 }),
        whoop.sleeps({ maxRecords: 5 }),
      ]);
      const cycle = cycles.records[0] ?? null;
      const recovery = recoveries.records[0] ?? null;
      const mainSleep = sleeps.records.find((s) => !s.nap) ?? null;
      const day = mainSleep ? sleepDate(mainSleep) : null;
      const naps = sleeps.records.filter((s) => s.nap && cycle && Date.parse(s.start) >= Date.parse(cycle.start));
      const workouts = cycle ? (await whoop.workouts({ start: cycle.start, maxRecords: 25 })).records : [];
      return {
        as_of: new Date().toISOString(),
        units: UNITS,
        current_cycle: cycle ? fmtCycle(cycle, day ?? "") : null,
        recovery: recovery ? { ...fmtRecovery(recovery, day), for_current_cycle: !!cycle && recovery.cycle_id === cycle.id } : null,
        last_sleep: mainSleep ? fmtSleep(mainSleep, { detail: true }) : null,
        naps_this_cycle: naps.map((s) => fmtSleep(s)),
        workouts_this_cycle: workouts.map((w) => fmtWorkout(w)),
        notes: [
          ...(cycle?.score_state !== "SCORED" && cycle ? ["Current cycle not scored yet."] : []),
          ...(recovery && recovery.score_state !== "SCORED" ? [`Recovery state: ${recovery.score_state}.`] : []),
          ...(cycle && !cycle.end ? ["Current cycle is ongoing; strain will keep rising during the day."] : []),
        ],
      };
    }),
  );

  server.registerTool(
    "whoop_recovery",
    {
      title: "WHOOP: recovery",
      description: "Daily recovery records for a date range: recovery score, HRV (RMSSD), resting heart rate, SpO2, skin temperature, calibration flag. Newest first.",
      inputSchema: z.object(rangeArgs),
      annotations: READ_ONLY,
    },
    safe(async (a: { start_date?: string; end_date?: string; days?: number; limit?: number }) => {
      const range = resolveRange(a, 7, 365);
      const w = await fetchWindow(range, ["recoveries"]);
      const items = w.recoveries.map((r) => fmtRecovery(r, w.recoveryDate(r)));
      const page = paginateByDate(items, w.range, a.limit ?? 50, w.truncated.recoveries);
      return { range: w.range, units: UNITS, count: page.records.length, records: page.records, continue_with: page.continue_with };
    }),
  );

  server.registerTool(
    "whoop_sleep",
    {
      title: "WHOOP: sleep",
      description:
        "Sleep records for a date range: time asleep, in bed, awake, light/deep (SWS)/REM stages, sleep need, performance, efficiency, consistency, respiratory rate, disturbances. Newest first.",
      inputSchema: z.object({
        ...rangeArgs,
        include_naps: z.boolean().optional().describe("Include naps (default true)."),
      }),
      annotations: READ_ONLY,
    },
    safe(async (a: { start_date?: string; end_date?: string; days?: number; limit?: number; include_naps?: boolean }) => {
      const range = resolveRange(a, 7, 365);
      const w = await fetchWindow(range, ["sleeps"]);
      const items = w.sleeps.filter((s: Sleep) => a.include_naps !== false || !s.nap).map((s) => fmtSleep(s, { detail: true }));
      const page = paginateByDate(items, w.range, a.limit ?? 50, w.truncated.sleeps);
      return { range: w.range, units: UNITS, count: page.records.length, records: page.records, continue_with: page.continue_with };
    }),
  );

  server.registerTool(
    "whoop_workouts",
    {
      title: "WHOOP: workouts",
      description:
        "Workouts for a date range: sport, duration, strain, average/max heart rate, calories, distance, altitude gain, time in HR zones 0–5 (minutes). Newest first.",
      inputSchema: z.object({
        ...rangeArgs,
        sport: z.string().optional().describe("Only workouts whose sport name contains this text (case-insensitive), e.g. 'running'."),
      }),
      annotations: READ_ONLY,
    },
    safe(async (a: { start_date?: string; end_date?: string; days?: number; limit?: number; sport?: string }) => {
      const range = resolveRange(a, 7, 365);
      const w = await fetchWindow(range, ["workouts"]);
      const needle = a.sport?.toLowerCase();
      const items = w.workouts.filter((x) => !needle || x.sport_name.toLowerCase().includes(needle)).map((x) => fmtWorkout(x));
      const page = paginateByDate(items, w.range, a.limit ?? 50, w.truncated.workouts);
      return { range: w.range, units: UNITS, count: page.records.length, records: page.records, continue_with: page.continue_with };
    }),
  );

  server.registerTool(
    "whoop_cycles",
    {
      title: "WHOOP: physiological cycles",
      description: "WHOOP physiological cycles (days) for a date range: day strain, energy expenditure, average and max heart rate, start/end. Newest first.",
      inputSchema: z.object(rangeArgs),
      annotations: READ_ONLY,
    },
    safe(async (a: { start_date?: string; end_date?: string; days?: number; limit?: number }) => {
      const range = resolveRange(a, 7, 365);
      const w = await fetchWindow(range, ["cycles"]);
      const items = w.cycles.map((c) => fmtCycle(c, w.cycleDate(c)));
      const page = paginateByDate(items, w.range, a.limit ?? 50, w.truncated.cycles);
      return { range: w.range, units: UNITS, count: page.records.length, records: page.records, continue_with: page.continue_with };
    }),
  );

  server.registerTool(
    "whoop_trends",
    {
      title: "WHOOP: trends",
      description:
        "Historical trends over a period (7–365 days): mean/sd/min/max/n and linear slope per week for recovery, HRV, resting HR, strain, sleep metrics, respiratory rate, SpO2, skin temp; plus weekly or daily rows. Handles WHOOP pagination internally.",
      inputSchema: z.object({
        period_days: z
          .union([z.literal(7), z.literal(14), z.literal(30), z.literal(60), z.literal(90), z.literal(180), z.literal(365)])
          .optional()
          .describe("Period length ending at end_date. Default 30. Ignored if start_date is given."),
        start_date: dateArg.optional(),
        end_date: dateArg.optional().describe("Defaults to today."),
        granularity: z.enum(["none", "weekly", "daily"]).optional().describe("Rows to include besides the period stats. Default: daily for ≤14 days, else weekly."),
      }),
      annotations: READ_ONLY,
    },
    safe(async (a: { period_days?: number; start_date?: string; end_date?: string; granularity?: "none" | "weekly" | "daily" }) => {
      const range = resolveRange({ start_date: a.start_date, end_date: a.end_date, days: a.period_days ?? 30 }, 30, 365);
      const w = await fetchWindow(range, ["cycles", "recoveries", "sleeps", "workouts"]);
      const rows = buildDays(w);
      const n = rows.length;
      const gran = a.granularity ?? (n <= 14 ? "daily" : "weekly");
      let series: unknown = undefined;
      if (gran === "daily") {
        series = rows.map((r) => ({
          date: r.date,
          recovery_pct: r.recovery_pct,
          hrv_rmssd_ms: r.hrv_rmssd_ms,
          resting_hr_bpm: r.resting_hr_bpm,
          day_strain: r.day_strain,
          sleep_h: r.sleep_h,
          sleep_performance_pct: r.sleep_performance_pct,
          resp_rate_bpm: r.resp_rate_bpm,
          workouts: r.workouts,
        }));
      } else if (gran === "weekly") {
        const weeks: unknown[] = [];
        // Weeks are aligned to end_date (last bucket ends on end_date).
        for (let endIdx = n - 1; endIdx >= 0; endIdx -= 7) {
          const chunk = rows.slice(Math.max(0, endIdx - 6), endIdx + 1);
          weeks.unshift({ week_start: chunk[0].date, week_end: chunk[chunk.length - 1].date, ...compactStats(chunk) });
        }
        series = weeks;
      }
      const sportCounts = new Map<string, { count: number; min: number; strain: number[] }>();
      for (const wo of w.workouts) {
        const f = fmtWorkout(wo, { zones: false });
        if (f.date < w.range.start_date || f.date > w.range.end_date) continue;
        const e = sportCounts.get(f.sport) ?? { count: 0, min: 0, strain: [] };
        e.count++;
        e.min += f.duration_min ?? 0;
        if (f.strain != null) e.strain.push(f.strain);
        sportCounts.set(f.sport, e);
      }
      const truncated = Object.entries(w.truncated).filter(([, v]) => v).map(([k]) => k);
      return {
        range: w.range,
        days: n,
        units: UNITS + " slope_per_week = linear trend in the metric's unit per 7 days.",
        stats: metricStats(rows, w.range.start_date),
        workouts_by_sport: [...sportCounts.entries()]
          .sort((x, y) => y[1].count - x[1].count)
          .map(([sport, e]) => ({
            sport,
            count: e.count,
            total_min: r1(e.min),
            mean_strain: e.strain.length ? r1(e.strain.reduce((p, q) => p + q, 0) / e.strain.length) : null,
          })),
        ...(series ? { [gran === "daily" ? "daily" : "weekly"]: series } : {}),
        ...(truncated.length ? { warning: `Record cap reached for ${truncated.join(", ")}; oldest days may be incomplete.` } : {}),
      };
    }),
  );

  server.registerTool(
    "whoop_summary",
    {
      title: "WHOOP: summary",
      description:
        "Data for summarising recent patterns: daily rows for the recent window (default 7 days) and averages compared with the preceding baseline window (default 28 days), workouts by sport, body measurements, and sleep debt.",
      inputSchema: z.object({
        days: z.number().int().min(3).max(30).optional().describe("Recent window length in days (default 7)."),
        baseline_days: z.number().int().min(7).max(90).optional().describe("Baseline window immediately before the recent window (default 28)."),
        end_date: dateArg.optional().describe("Last day of the recent window (default today)."),
      }),
      annotations: READ_ONLY,
    },
    safe(async (a: { days?: number; baseline_days?: number; end_date?: string }) => {
      const recentDays = a.days ?? 7;
      const baseDays = a.baseline_days ?? 28;
      const recent = resolveRange({ end_date: a.end_date, days: recentDays }, recentDays, 30);
      const baseline = { start_date: addDays(recent.start_date, -baseDays), end_date: addDays(recent.start_date, -1) };
      const full = { start_date: baseline.start_date, end_date: recent.end_date, floating: true };
      const [w, body] = await Promise.all([fetchWindow(full, ["cycles", "recoveries", "sleeps", "workouts"]), whoop.body().catch(() => null)]);
      // If "today" was clamped, fetchWindow shifted the whole window; keep both sub-windows aligned.
      const shift = daysBetweenInclusive(w.range.end_date, recent.end_date) - 1;
      if (shift > 0) {
        recent.start_date = addDays(recent.start_date, -shift);
        baseline.start_date = addDays(baseline.start_date, -shift);
        baseline.end_date = addDays(baseline.end_date, -shift);
      }
      const rows = buildDays(w);
      const recentRows = rows.filter((r) => r.date >= recent.start_date);
      const baseRows = rows.filter((r) => r.date <= baseline.end_date);
      const rs = compactStats(recentRows);
      const bs = compactStats(baseRows);
      const delta: Record<string, number | null> = {};
      for (const k of Object.keys(rs) as Array<keyof typeof rs>) {
        const x = rs[k];
        const y = bs[k];
        if (k === "days_with_recovery" || k === "workouts" || k === "workout_min") continue;
        delta[k] = x != null && y != null ? r2((x as number) - (y as number)) : null;
      }
      const recentWorkouts = w.workouts.map((x) => fmtWorkout(x, { zones: false })).filter((x) => x.date >= recent.start_date && x.date <= w.range.end_date);
      const latestSleep = w.sleeps.find((s) => !s.nap && s.score);
      const need = latestSleep?.score?.sleep_needed;
      return {
        recent: { start_date: recent.start_date, end_date: w.range.end_date },
        baseline,
        units: UNITS,
        body: body ? { height_m: r2(body.height_meter), weight_kg: r1(body.weight_kilogram), max_hr_bpm: body.max_heart_rate } : null,
        recent_avg: rs,
        baseline_avg: bs,
        recent_minus_baseline: delta,
        current_sleep_debt_h: need ? r2(need.need_from_sleep_debt_milli / 3_600_000) : null,
        daily: recentRows.map(({ spo2_pct, skin_temp_c, energy_kcal, avg_hr_bpm, sleep_consistency_pct, ...rest }) => ({ ...rest, spo2_pct, skin_temp_c })),
        recent_workouts: recentWorkouts.map((x) => ({ date: x.date, sport: x.sport, duration_min: x.duration_min, strain: x.strain, avg_hr_bpm: x.avg_hr_bpm, energy_kcal: x.energy_kcal })),
      };
    }),
  );
}
