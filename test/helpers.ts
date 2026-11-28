import { vi } from "vitest";
import { MemoryStore, setStore, type WhoopTokenRecord } from "../lib/store";
import { resetTokenCache } from "../lib/whoop/auth";
import type { Cycle, Recovery, Sleep, Workout } from "../lib/whoop/types";

export const BASE = "https://whoop-test.example.com";

export function setEnv() {
  process.env.PUBLIC_BASE_URL = BASE;
  process.env.APP_SECRET = "test-app-secret-0123456789abcdefghijklmnop";
  process.env.OWNER_PASSWORD = "correct horse battery staple";
  process.env.WHOOP_CLIENT_ID = "whoop-client";
  process.env.WHOOP_CLIENT_SECRET = "whoop-secret";
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.VERCEL;
}

export function freshStore(record?: Partial<WhoopTokenRecord>) {
  const store = new MemoryStore();
  setStore(store);
  resetTokenCache();
  if (record) {
    void store.write({
      access_token: "whoop-at-1",
      refresh_token: "whoop-rt-1",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      scope: "offline read:recovery",
      whoop_user_id: 42,
      connected_at: "2026-11-01T00:00:00Z",
      refreshed_at: null,
      ...record,
    });
  }
  return store;
}

// ---------- Mock WHOOP data (3 days ending 2026-11-26, UTC-05:00) ----------

const TZ = "-05:00";
const iso = (s: string) => new Date(s).toISOString();

export function mkSleep(id: string, cycleId: number, startLocal: string, endLocal: string, opts: Partial<Sleep> & { asleepH?: number } = {}): Sleep {
  const asleepMs = (opts.asleepH ?? 7) * 3_600_000;
  return {
    id,
    cycle_id: cycleId,
    user_id: 42,
    created_at: iso(endLocal + TZ),
    updated_at: iso(endLocal + TZ),
    start: iso(startLocal + TZ),
    end: iso(endLocal + TZ),
    timezone_offset: TZ,
    nap: false,
    score_state: "SCORED",
    score: {
      stage_summary: {
        total_in_bed_time_milli: asleepMs + 1_800_000,
        total_awake_time_milli: 1_800_000,
        total_no_data_time_milli: 0,
        total_light_sleep_time_milli: asleepMs * 0.5,
        total_slow_wave_sleep_time_milli: asleepMs * 0.25,
        total_rem_sleep_time_milli: asleepMs * 0.25,
        sleep_cycle_count: 4,
        disturbance_count: 7,
      },
      sleep_needed: { baseline_milli: 27_000_000, need_from_sleep_debt_milli: 1_800_000, need_from_recent_strain_milli: 600_000, need_from_recent_nap_milli: 0 },
      respiratory_rate: 15.2,
      sleep_performance_percentage: 88,
      sleep_consistency_percentage: 75,
      sleep_efficiency_percentage: 93.4,
    },
    ...opts,
  };
}

export function mkCycle(id: number, startLocal: string, endLocal: string | null, strain = 10.5): Cycle {
  return {
    id,
    user_id: 42,
    created_at: iso(startLocal + TZ),
    updated_at: iso(startLocal + TZ),
    start: iso(startLocal + TZ),
    end: endLocal ? iso(endLocal + TZ) : null,
    timezone_offset: TZ,
    score_state: "SCORED",
    score: { strain, kilojoule: 8368, average_heart_rate: 65, max_heart_rate: 160 },
  };
}

export function mkRecovery(cycleId: number, sleepId: string, score = 70, hrv = 55.55): Recovery {
  return {
    cycle_id: cycleId,
    sleep_id: sleepId,
    user_id: 42,
    created_at: "2026-11-26T12:00:00Z",
    updated_at: "2026-11-26T12:00:00Z",
    score_state: "SCORED",
    score: { user_calibrating: false, recovery_score: score, resting_heart_rate: 52, hrv_rmssd_milli: hrv, spo2_percentage: 96.5, skin_temp_celsius: 33.71 },
  };
}

export function mkWorkout(id: string, startLocal: string, endLocal: string, sport = "running"): Workout {
  return {
    id,
    user_id: 42,
    created_at: iso(endLocal + TZ),
    updated_at: iso(endLocal + TZ),
    start: iso(startLocal + TZ),
    end: iso(endLocal + TZ),
    timezone_offset: TZ,
    sport_name: sport,
    score_state: "SCORED",
    score: {
      strain: 12.34,
      average_heart_rate: 150,
      max_heart_rate: 182,
      kilojoule: 2092,
      percent_recorded: 100,
      distance_meter: 10_000,
      altitude_gain_meter: 55.5,
      zone_durations: { zone_zero_milli: 0, zone_one_milli: 300_000, zone_two_milli: 1_200_000, zone_three_milli: 1_200_000, zone_four_milli: 600_000, zone_five_milli: 300_000 },
    },
  };
}

export const data = {
  cycles: [mkCycle(103, "2026-11-25T23:00:00", null, 6.1), mkCycle(102, "2026-11-24T22:30:00", "2026-11-25T23:00:00", 14.2), mkCycle(101, "2026-11-23T23:15:00", "2026-11-24T22:30:00", 9.8)],
  sleeps: [
    mkSleep("s3", 103, "2026-11-25T23:00:00", "2026-11-26T06:45:00", { asleepH: 7.25 }),
    { ...mkSleep("nap2", 102, "2026-11-25T14:00:00", "2026-11-25T14:30:00", { asleepH: 0.4 }), nap: true },
    mkSleep("s2", 102, "2026-11-24T22:30:00", "2026-11-25T06:00:00", { asleepH: 6.5 }),
    mkSleep("s1", 101, "2026-11-23T23:15:00", "2026-11-24T07:00:00", { asleepH: 7.5 }),
  ] as Sleep[],
  recoveries: [mkRecovery(103, "s3", 81, 62.3), mkRecovery(102, "s2", 44, 41.2), mkRecovery(101, "s1", 66, 55.55)],
  workouts: [mkWorkout("w2", "2026-11-26T07:30:00", "2026-11-26T08:15:00"), mkWorkout("w1", "2026-11-24T18:00:00", "2026-11-24T19:00:00", "weightlifting")],
};

export interface FetchLog {
  url: string;
  method: string;
  body?: string;
  auth?: string | null;
}

/**
 * Mock WHOOP: collections honour start/end/limit/nextToken (sorted newest first),
 * token endpoint rotates refresh tokens and rejects reused ones.
 */
export function mockWhoop(opts: { basicOnly?: boolean; pageSize?: number; validAccess?: Set<string>; failNext?: Array<{ status: number; body?: string; headers?: Record<string, string> }> } = {}) {
  const log: FetchLog[] = [];
  let rtCounter = 1;
  let currentRefresh = "whoop-rt-1";
  const validAccess = opts.validAccess ?? new Set(["whoop-at-1"]);
  const failNext = opts.failNext ?? [];
  const state = {
    log,
    refreshCalls: 0,
    get currentRefresh() {
      return currentRefresh;
    },
    set currentRefresh(v: string) {
      currentRefresh = v;
    },
    validAccess,
  };

  const collection = <T>(items: T[], startKey: (t: T) => string, url: URL) => {
    const start = url.searchParams.get("start");
    const end = url.searchParams.get("end");
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 10), opts.pageSize ?? 25);
    const offset = Number(url.searchParams.get("nextToken") ?? 0);
    const filtered = items.filter((i) => (!start || startKey(i) >= start) && (!end || startKey(i) < end));
    const page = filtered.slice(offset, offset + limit);
    const next = offset + limit < filtered.length ? String(offset + limit) : null;
    return Response.json({ records: page, next_token: next });
  };

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = init?.body ? String(init.body) : undefined;
    log.push({ url: url.toString(), method, body, auth: headers.get("authorization") });

    if (url.pathname === "/oauth/oauth2/token") {
      const p = new URLSearchParams(body);
      const basic = headers.get("authorization")?.startsWith("Basic ") ? Buffer.from(headers.get("authorization")!.slice(6), "base64").toString() : null;
      const secretOk = opts.basicOnly ? basic === "whoop-client:whoop-secret" && !p.get("client_secret") : p.get("client_secret") === "whoop-secret" || basic === "whoop-client:whoop-secret";
      if (!secretOk) return Response.json({ error: "invalid_client" }, { status: 401 });
      if (p.get("grant_type") === "authorization_code") {
        if (p.get("code") !== "good-code") return Response.json({ error: "invalid_grant" }, { status: 400 });
        validAccess.add("whoop-at-initial");
        currentRefresh = "whoop-rt-initial";
        return Response.json({ access_token: "whoop-at-initial", refresh_token: "whoop-rt-initial", expires_in: 3600, scope: "offline read:recovery read:cycles read:workout read:sleep read:profile read:body_measurement", token_type: "bearer" });
      }
      if (p.get("grant_type") === "refresh_token") {
        state.refreshCalls++;
        if (p.get("refresh_token") !== currentRefresh) return Response.json({ error: "invalid_grant", error_description: "token reused" }, { status: 400 });
        rtCounter++;
        currentRefresh = `whoop-rt-${rtCounter}`;
        validAccess.clear();
        validAccess.add(`whoop-at-${rtCounter}`);
        return Response.json({ access_token: `whoop-at-${rtCounter}`, refresh_token: currentRefresh, expires_in: 3600, scope: "offline", token_type: "bearer" });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }

    if (url.hostname === "api.prod.whoop.com" && url.pathname.startsWith("/developer/")) {
      const token = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (!validAccess.has(token)) return new Response("unauthorized", { status: 401 });
      const f = failNext.shift();
      if (f) return new Response(f.body ?? "error", { status: f.status, headers: f.headers });
      const path = url.pathname.replace("/developer", "");
      switch (path) {
        case "/v2/user/profile/basic":
          return Response.json({ user_id: 42, email: "owner@example.com", first_name: "Test", last_name: "Owner" });
        case "/v2/user/measurement/body":
          return Response.json({ height_meter: 1.8288, weight_kilogram: 80.25, max_heart_rate: 190 });
        case "/v2/cycle":
          return collection(data.cycles, (c) => c.start, url);
        case "/v2/recovery":
          return collection(data.recoveries, (r) => data.cycles.find((c) => c.id === r.cycle_id)!.start, url);
        case "/v2/activity/sleep":
          return collection(data.sleeps, (s) => s.start, url);
        case "/v2/activity/workout":
          return collection(data.workouts, (w) => w.start, url);
      }
      return new Response("not found", { status: 404 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return state;
}
