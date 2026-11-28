import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fittoolsGet } from "./client";

/**
 * tools.fit tools: the owner's gym tracker (sets, reps, load) and food diary.
 * WHOOP says how hard a session was on the body; these say what the session
 * actually was. Registered only when FITTOOLS_API_TOKEN is set.
 */

const dateArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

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
      console.error("[whoop-mcp] fittools tool error:", message);
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }] };
    }
  };
}

export const FITTOOLS_INSTRUCTIONS =
  " Also read-only access to the owner's tools.fit data: fittools_workouts for logged strength training (exercises, sets, reps, kg; pass `exercise` for one lift's history and bests), fittools_routines for planned routines, fittools_food_diary for food and macros, fittools_data for other saved documents. WHOOP workouts and tools.fit workouts describe the same sessions from different sides: match them by date.";

export function registerFittoolsTools(server: McpServer) {
  server.registerTool(
    "fittools_workouts",
    {
      title: "tools.fit: gym workouts",
      description:
        "Strength training logged in the tools.fit gym tracker for a date range: each workout's exercises with every completed set (weight_kg, reps, RPE), total volume and estimated 1RM. Newest first. Pass `exercise` to follow one lift over time; the result then also includes its all-time bests.",
      inputSchema: z.object({
        start_date: dateArg.optional().describe("First local date (YYYY-MM-DD), inclusive. Defaults to end_date minus `days`."),
        end_date: dateArg.optional().describe("Last local date (YYYY-MM-DD), inclusive. Defaults to today."),
        days: z.number().int().min(1).max(730).optional().describe("Number of days ending at end_date when start_date is omitted. Default 30."),
        exercise: z.string().max(80).optional().describe("Only exercises whose name contains this text (case-insensitive), e.g. 'bench' or 'squat'."),
        limit: z.number().int().min(1).max(100).optional().describe("Max workouts to return (default 20). If more exist, `continue_with` gives the range for the next, older page."),
      }),
      annotations: READ_ONLY,
    },
    safe(async (a: { start_date?: string; end_date?: string; days?: number; exercise?: string; limit?: number }) => fittoolsGet("/api/owner/workouts", a)),
  );

  server.registerTool(
    "fittools_routines",
    {
      title: "tools.fit: gym routines",
      description: "Saved workout routines from the tools.fit gym tracker: planned exercises with target sets, reps and kg, and the weekdays each routine is scheduled for. This is the plan, not what was performed.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    safe(async () => fittoolsGet("/api/owner/workouts", { view: "routines" })),
  );

  server.registerTool(
    "fittools_food_diary",
    {
      title: "tools.fit: food diary",
      description:
        "Food diary from tools.fit for a date range: per-day totals (kcal, protein, fat, carbs, water) and each logged food with its meal and amount. Newest first. Days with nothing logged are omitted.",
      inputSchema: z.object({
        start_date: dateArg.optional().describe("First local date (YYYY-MM-DD), inclusive. Defaults to end_date minus `days`."),
        end_date: dateArg.optional().describe("Last local date (YYYY-MM-DD), inclusive. Defaults to today."),
        days: z.number().int().min(1).max(366).optional().describe("Number of days ending at end_date when start_date is omitted. Default 7."),
        include_entries: z.boolean().optional().describe("Include individual foods (default true). Set false for day totals only, which is better for long ranges."),
      }),
      annotations: READ_ONLY,
    },
    safe(async (a: { start_date?: string; end_date?: string; days?: number; include_entries?: boolean }) =>
      fittoolsGet("/api/owner/food-diary", { start_date: a.start_date, end_date: a.end_date, days: a.days, entries: a.include_entries === false ? false : undefined }),
    ),
  );

  server.registerTool(
    "fittools_data",
    {
      title: "tools.fit: other saved data",
      description:
        "Other documents saved to the owner's tools.fit account. Call with no arguments to list what exists and when each last changed, then with `namespace` to read one (for example 'dashboard' for body metrics and vitals, 'history' for saved calculator results, 'nutrition-targets', 'stack' for supplements). Blood test results are not available. Prefer fittools_workouts and fittools_food_diary for those two.",
      inputSchema: z.object({
        namespace: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,39}$/)
          .optional()
          .describe("Document to read, as named in the list. Omit to get the list."),
      }),
      annotations: READ_ONLY,
    },
    safe(async (a: { namespace?: string }) => fittoolsGet("/api/owner/data", { namespace: a.namespace })),
  );
}
