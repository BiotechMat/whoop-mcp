import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { paginateByDate } from "../whoop/data";
import { addDays, resolveRange, type DateRange } from "../whoop/dates";
import { withingsAll } from "./client";
import {
  ACTIVITY_FIELDS,
  fmtActivity,
  fmtMeasureGroup,
  fmtSleepSummary,
  fmtWithingsWorkout,
  METRIC_GROUPS,
  SLEEP_FIELDS,
  WITHINGS_UNITS,
  WORKOUT_FIELDS,
  type RawMeasureGroup,
  type RawSeries,
} from "./format";

/**
 * Withings tools: scale and body composition, blood pressure, daily activity,
 * sleep and workouts from the owner's Withings devices. Registered only when
 * WITHINGS_CLIENT_ID and WITHINGS_CLIENT_SECRET are set.
 */

const dateArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

const rangeArgs = (defaultDays: number, maxDays: number) => ({
  start_date: dateArg.optional().describe("First local date (YYYY-MM-DD), inclusive. Defaults to end_date minus `days`."),
  end_date: dateArg.optional().describe("Last local date (YYYY-MM-DD), inclusive. Defaults to today."),
  days: z.number().int().min(1).max(maxDays).optional().describe(`Number of days ending at end_date when start_date is omitted. Default ${defaultDays}.`),
  limit: z.number().int().min(5).max(200).optional().describe("Max records to return (default 50). If more exist, `continue_with` gives the range for the next, older page."),
});

type RangeArgs = { start_date?: string; end_date?: string; days?: number; limit?: number };

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function safe<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return json(await fn(args));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[whoop-mcp] withings tool error:", message);
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }] };
    }
  };
}

const unix = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);

function result<T extends { date: string | null }>(items: T[], range: DateRange, limit: number | undefined, truncated: boolean) {
  const page = paginateByDate(items, range, limit ?? 50, truncated);
  return { range: { start_date: range.start_date, end_date: range.end_date }, units: WITHINGS_UNITS, count: page.records.length, records: page.records, continue_with: page.continue_with };
}

export const WITHINGS_INSTRUCTIONS =
  " Also read-only access to the owner's Withings data: withings_body for weight, body composition, blood pressure and other measurements; withings_activity for daily steps and calories; withings_sleep for sleep from a Withings device; withings_workouts for workouts recorded by Withings. For sleep and workouts WHOOP is usually the richer source; use Withings for weight, body composition and blood pressure.";

export function registerWithingsTools(server: McpServer) {
  server.registerTool(
    "withings_body",
    {
      title: "Withings: body measurements",
      description:
        "Measurements from Withings devices for a date range, one record per weigh-in or reading: weight, fat %, fat mass, muscle mass, bone mass, hydration, visceral fat, blood pressure (systolic/diastolic), heart rate, pulse wave velocity, vascular age, SpO2, temperature. Newest first. Which keys appear depends on the devices owned. Includes the weight change across the range.",
      inputSchema: z.object({
        ...rangeArgs(30, 730),
        metrics: z.enum(["all", "body_composition", "blood_pressure", "heart", "temperature"]).optional().describe("Only readings that include this kind of measurement. Default all."),
      }),
      annotations: READ_ONLY,
    },
    safe(async (a: RangeArgs & { metrics?: "all" | "body_composition" | "blood_pressure" | "heart" | "temperature" }) => {
      const range = resolveRange(a, 30, 730);
      // Query a day wider on each side; the local-date filter below does the exact cut.
      const { rows, truncated, timezone } = await withingsAll<RawMeasureGroup>(
        "/measure",
        { action: "getmeas", category: 1, startdate: unix(addDays(range.start_date, -1)), enddate: unix(addDays(range.end_date, 2)) },
        "measuregrps",
      );
      let items = rows.filter((g) => typeof g.date === "number").map((g) => fmtMeasureGroup(g, timezone));
      const want = a.metrics && a.metrics !== "all" ? METRIC_GROUPS[a.metrics] : null;
      if (want) {
        items = items
          .filter((r) => want.some((k) => r[k] != null))
          .map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k === "date" || k === "time" || want.includes(k))) as typeof r);
      }
      const out = result(items, range, a.limit, truncated);
      const weights = out.records.filter((r) => typeof r.weight_kg === "number");
      const newest = weights[0];
      const oldest = weights[weights.length - 1];
      return {
        ...out,
        weight_summary:
          newest && oldest && newest !== oldest
            ? { latest_kg: newest.weight_kg, latest_date: newest.date, earliest_kg: oldest.weight_kg, earliest_date: oldest.date, change_kg: Math.round(((newest.weight_kg as number) - (oldest.weight_kg as number)) * 100) / 100, readings: weights.length }
            : newest
              ? { latest_kg: newest.weight_kg, latest_date: newest.date, readings: 1 }
              : null,
      };
    }),
  );

  server.registerTool(
    "withings_activity",
    {
      title: "Withings: daily activity",
      description: "Daily activity totals from Withings for a date range: steps, distance, floors climbed, active minutes by intensity, active and total calories, heart rate. Newest first.",
      inputSchema: z.object(rangeArgs(7, 365)),
      annotations: READ_ONLY,
    },
    safe(async (a: RangeArgs) => {
      const range = resolveRange(a, 7, 365);
      const { rows, truncated } = await withingsAll<Record<string, unknown>>(
        "/v2/measure",
        { action: "getactivity", startdateymd: range.start_date, enddateymd: range.end_date, data_fields: ACTIVITY_FIELDS.join(",") },
        "activities",
      );
      return result(rows.map(fmtActivity), range, a.limit, truncated);
    }),
  );

  server.registerTool(
    "withings_sleep",
    {
      title: "Withings: sleep",
      description:
        "Sleep summaries from a Withings sleep tracker or watch for a date range: time in bed and asleep, light/deep/REM, efficiency, time to fall asleep, wake-ups, sleep score, heart rate, respiratory rate, snoring, breathing disturbances. Newest first. Each night is labelled by the date it ended.",
      inputSchema: z.object(rangeArgs(7, 365)),
      annotations: READ_ONLY,
    },
    safe(async (a: RangeArgs) => {
      const range = resolveRange(a, 7, 365);
      const { rows, truncated } = await withingsAll<RawSeries>(
        "/v2/sleep",
        { action: "getsummary", startdateymd: range.start_date, enddateymd: range.end_date, data_fields: SLEEP_FIELDS.join(",") },
        "series",
      );
      return result(rows.map(fmtSleepSummary), range, a.limit, truncated);
    }),
  );

  server.registerTool(
    "withings_workouts",
    {
      title: "Withings: workouts",
      description: "Workouts recorded by Withings devices or the Withings app for a date range: activity type, duration, calories, distance, steps, heart rate and time in heart-rate zones. Newest first.",
      inputSchema: z.object(rangeArgs(30, 365)),
      annotations: READ_ONLY,
    },
    safe(async (a: RangeArgs) => {
      const range = resolveRange(a, 30, 365);
      const { rows, truncated } = await withingsAll<RawSeries>(
        "/v2/measure",
        { action: "getworkouts", startdateymd: range.start_date, enddateymd: range.end_date, data_fields: WORKOUT_FIELDS.join(",") },
        "series",
      );
      return result(rows.map(fmtWithingsWorkout), range, a.limit, truncated);
    }),
  );
}
