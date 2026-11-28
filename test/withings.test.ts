import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, freshStore, mockWhoop, setEnv } from "./helpers";

setEnv();
process.env.WITHINGS_CLIENT_ID = "withings-client";
process.env.WITHINGS_CLIENT_SECRET = "withings-secret";
delete process.env.FITTOOLS_API_TOKEN;
delete process.env.ALLOW_WITHINGS_ACCOUNT_CHANGE;

const mcpRoute = await import("../app/api/mcp/route");
const register = await import("../app/oauth/register/route");
const authorize = await import("../app/oauth/authorize/route");
const token = await import("../app/oauth/token/route");
const connect = await import("../app/withings/connect/route");
const callback = await import("../app/withings/callback/route");
const { WithingsMemoryStore, setWithingsStore } = await import("../lib/withings/store");
const { resetWithingsTokenCache } = await import("../lib/withings/auth");

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const TZ = "Europe/London";
const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);

async function accessToken(): Promise<string> {
  const reg = await register.POST(
    new Request(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT] }) }),
  );
  const client = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const u = new URL(`${BASE}/oauth/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", client.client_id);
  u.searchParams.set("redirect_uri", REDIRECT);
  u.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("resource", `${BASE}/api/mcp`);
  const html = await (await authorize.GET(new Request(u))).text();
  const form = new FormData();
  form.set("req", /name="req" value="([^"]+)"/.exec(html)![1].replace(/&amp;/g, "&"));
  form.set("password", process.env.OWNER_PASSWORD!);
  form.set("decision", "allow");
  const done = await authorize.POST(new Request(`${BASE}/oauth/authorize`, { method: "POST", body: form }));
  const code = new URL(done.headers.get("location")!).searchParams.get("code")!;
  const res = await token.POST(
    new Request(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT, resource: `${BASE}/api/mcp` }),
    }),
  );
  return ((await res.json()) as { access_token: string }).access_token;
}

let rpcId = 0;
async function mcp(method: string, params: unknown, bearer: string) {
  const res = await mcpRoute.POST(
    new Request(`${BASE}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
  );
  const text = await res.text();
  const line = text.trim().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "null");
  return JSON.parse(line);
}

async function call(name: string, args: Record<string, unknown>) {
  const json = await mcp("tools/call", { name, arguments: args }, await accessToken());
  let data: any = null;
  try {
    data = json.result?.content ? JSON.parse(json.result.content[0].text) : null;
  } catch {
    /* schema rejection is plain text */
  }
  return { result: json.result, error: json.error, data };
}

// ---------- Mock Withings ----------

interface WCall {
  path: string;
  params: Record<string, string>;
  auth: string | null;
}

const grp = (iso: string, measures: Array<[number, number, number]>) => ({ grpid: ts(iso), date: ts(iso), category: 1, measures: measures.map(([type, value, unit]) => ({ type, value, unit })) });

const MEASURES = [
  grp("2026-11-26T07:10:00Z", [[1, 80250, -3], [6, 18400, -3], [76, 62100, -3], [170, 6, 0], [999, 5, 0], [174, 100, -2]]),
  grp("2026-11-25T08:00:00Z", [[10, 121, 0], [9, 78, 0], [11, 58, 0]]),
  grp("2026-11-20T07:05:00Z", [[1, 81000, -3], [6, 18900, -3]]),
  // 00:30 on 1 July in London is 23:30 on 30 June UTC: the local date must win.
  grp("2026-06-30T23:30:00Z", [[1, 83000, -3]]),
];

function mockWithings() {
  const calls: WCall[] = [];
  const state = {
    calls,
    validAccess: new Set(["w-at-1"]),
    currentRefresh: "w-rt-1",
    refreshCalls: 0,
    refreshStatus: 0,
    statusNext: [] as number[],
    pageSize: 100,
  };
  const whoopFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "wbsapi.withings.net") return whoopFetch(input, init);
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ path: url.pathname, params, auth });

    if (url.pathname === "/v2/oauth2") {
      if (params.action !== "requesttoken" || params.client_id !== "withings-client" || params.client_secret !== "withings-secret") return Response.json({ status: 503, error: "Invalid Params" });
      if (params.grant_type === "authorization_code") {
        if (params.code !== "good-code" || params.redirect_uri !== `${BASE}/withings/callback`) return Response.json({ status: 503, error: "Invalid Params: invalid code" });
        state.validAccess.add("w-at-initial");
        state.currentRefresh = "w-rt-initial";
        return Response.json({ status: 0, body: { userid: 363, access_token: "w-at-initial", refresh_token: "w-rt-initial", expires_in: 10800, scope: "user.info,user.metrics,user.activity", token_type: "Bearer" } });
      }
      state.refreshCalls++;
      if (state.refreshStatus) return Response.json({ status: state.refreshStatus, error: "refused" });
      if (params.refresh_token !== state.currentRefresh) return Response.json({ status: 401, error: "invalid refresh_token" });
      const n = state.refreshCalls + 1;
      state.currentRefresh = `w-rt-${n}`;
      state.validAccess = new Set([`w-at-${n}`]);
      return Response.json({ status: 0, body: { userid: "363", access_token: `w-at-${n}`, refresh_token: state.currentRefresh, expires_in: 10800, scope: "user.info,user.metrics,user.activity" } });
    }

    if (!state.validAccess.has((auth ?? "").replace(/^Bearer /, ""))) return Response.json({ status: 401, error: "invalid_token" });
    const forced = state.statusNext.shift();
    if (forced) return Response.json({ status: forced, error: "forced" });

    if (url.pathname === "/measure" && params.action === "getmeas") {
      const inRange = MEASURES.filter((g) => g.date >= Number(params.startdate) && g.date < Number(params.enddate));
      const offset = Number(params.offset ?? 0);
      const page = inRange.slice(offset, offset + state.pageSize);
      const more = offset + state.pageSize < inRange.length;
      return Response.json({ status: 0, body: { updatetime: 1, timezone: TZ, measuregrps: page, more: more ? 1 : 0, offset: more ? offset + state.pageSize : 0 } });
    }
    if (url.pathname === "/v2/measure" && params.action === "getactivity") {
      return Response.json({
        status: 0,
        body: {
          activities: [
            { date: "2026-11-25", timezone: TZ, steps: 11234, distance: 8421.5, elevation: 12, soft: 5400, moderate: 1800, intense: 600, active: 2400, calories: 512.4, totalcalories: 2710.9, hr_average: 71, hr_min: 48, hr_max: 162 },
            { date: "2026-11-26", timezone: TZ, steps: 4021, distance: 3010, calories: 180, totalcalories: 2105 },
          ],
          more: false,
          offset: 0,
        },
      });
    }
    if (url.pathname === "/v2/measure" && params.action === "getworkouts") {
      return Response.json({
        status: 0,
        body: {
          series: [
            { id: 9001, category: 16, timezone: TZ, startdate: ts("2026-11-25T18:00:00Z"), enddate: ts("2026-11-25T19:05:00Z"), date: "2026-11-25", data: { calories: 410, hr_average: 121, hr_max: 158, hr_zone_0: 1200, hr_zone_1: 1800, pause_duration: 300 } },
            { id: 9002, category: 4242, timezone: TZ, startdate: ts("2026-11-24T07:00:00Z"), enddate: ts("2026-11-24T07:30:00Z"), date: "2026-11-24", data: { distance: 5000, steps: 5200 } },
          ],
          more: false,
          offset: 0,
        },
      });
    }
    if (url.pathname === "/v2/sleep" && params.action === "getsummary") {
      return Response.json({
        status: 0,
        body: {
          series: [
            {
              id: 7001,
              timezone: TZ,
              startdate: ts("2026-11-25T23:10:00Z"),
              enddate: ts("2026-11-26T06:40:00Z"),
              date: "2026-11-26",
              data: { total_timeinbed: 27000, total_sleep_time: 24300, lightsleepduration: 12600, deepsleepduration: 6300, remsleepduration: 5400, wakeupduration: 1800, sleep_efficiency: 0.9, sleep_latency: 600, wakeupcount: 2, sleep_score: 84, hr_average: 52, rr_average: 14.6, snoring: 900 },
            },
          ],
          more: false,
          offset: 0,
        },
      });
    }
    return Response.json({ status: 2555, error: "Not implemented" });
  });
  return state;
}

let w: ReturnType<typeof mockWithings>;
let wstore: InstanceType<typeof WithingsMemoryStore>;

async function seed(record: Record<string, unknown> = {}) {
  await wstore.write({
    access_token: "w-at-1",
    refresh_token: "w-rt-1",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    scope: "user.info,user.metrics,user.activity",
    withings_user_id: "363",
    connected_at: "2026-11-01T00:00:00Z",
    refreshed_at: null,
    ...record,
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-26T15:00:00Z"));
  freshStore({});
  mockWhoop();
  w = mockWithings();
  wstore = new WithingsMemoryStore();
  setWithingsStore(wstore);
  resetWithingsTokenCache();
  await seed();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.ALLOW_WITHINGS_ACCOUNT_CHANGE;
});

describe("Withings connect + callback", () => {
  async function start() {
    const form = new FormData();
    form.set("password", process.env.OWNER_PASSWORD!);
    const res = await connect.POST(new Request(`${BASE}/withings/connect`, { method: "POST", body: form }));
    const loc = new URL(res.headers.get("location")!);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    return { res, loc, cookie };
  }

  it("requires the owner passphrase before redirecting to Withings", async () => {
    const form = new FormData();
    form.set("password", "nope");
    const res = await connect.POST(new Request(`${BASE}/withings/connect`, { method: "POST", body: form }));
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
  });

  it("redirects with comma-separated scopes and state, then stores tokens on callback", async () => {
    const { res, loc, cookie } = await start();
    expect(res.status).toBe(303);
    expect(loc.origin + loc.pathname).toBe("https://account.withings.com/oauth2_user/authorize2");
    expect(loc.searchParams.get("scope")).toBe("user.info,user.metrics,user.activity");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${BASE}/withings/callback`);
    expect(loc.searchParams.get("response_type")).toBe("code");
    expect(res.headers.get("set-cookie")).toMatch(/HttpOnly/);

    setWithingsStore((wstore = new WithingsMemoryStore()));
    const done = await callback.GET(new Request(`${BASE}/withings/callback?code=good-code&state=${loc.searchParams.get("state")}`, { headers: { cookie } }));
    expect(done.status).toBe(200);
    expect(await done.text()).toMatch(/Withings connected/);
    const saved = await wstore.read();
    expect(saved?.record).toMatchObject({ access_token: "w-at-initial", refresh_token: "w-rt-initial", withings_user_id: "363" });
    // The client secret goes to Withings only, never into the stored record or the page.
    expect(JSON.stringify(saved)).not.toContain("withings-secret");
  });

  it("rejects a callback with a missing or forged state", async () => {
    const { cookie } = await start();
    const forged = await callback.GET(new Request(`${BASE}/withings/callback?code=good-code&state=forged`, { headers: { cookie } }));
    expect(forged.status).toBe(400);
    const noCookie = await callback.GET(new Request(`${BASE}/withings/callback?code=good-code&state=x`));
    expect(noCookie.status).toBe(400);
    expect(w.calls.filter((c) => c.path === "/v2/oauth2")).toHaveLength(0);
  });

  it("refuses to bind a different Withings account", async () => {
    await seed({ withings_user_id: "999" });
    const { loc, cookie } = await start();
    const res = await callback.GET(new Request(`${BASE}/withings/callback?code=good-code&state=${loc.searchParams.get("state")}`, { headers: { cookie } }));
    expect(res.status).toBe(403);
    expect((await wstore.read())?.record.withings_user_id).toBe("999");
  });

  it("surfaces a rejected code and answers a bare reachability check", async () => {
    const { loc, cookie } = await start();
    const bad = await callback.GET(new Request(`${BASE}/withings/callback?code=expired&state=${loc.searchParams.get("state")}`, { headers: { cookie } }));
    expect(bad.status).toBe(502);
    expect((await callback.GET(new Request(`${BASE}/withings/callback`))).status).toBe(200);
    expect(callback.HEAD().status).toBe(200);
  });
});

describe("Withings tools", () => {
  it("are listed, read-only, when Withings is configured", async () => {
    const at = await accessToken();
    const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, at);
    expect(init.result.instructions).toMatch(/withings_body/);
    const { result } = await mcp("tools/list", {}, at);
    const names = result.tools.map((t: { name: string }) => t.name).filter((n: string) => n.startsWith("withings_")).sort();
    expect(names).toEqual(["withings_activity", "withings_body", "withings_sleep", "withings_workouts"]);
    for (const t of result.tools) expect(t.annotations.readOnlyHint).toBe(true);
  });

  it("withings_body scales values, labels by local date and summarises weight", async () => {
    const { data } = await call("withings_body", { start_date: "2026-11-01", end_date: "2026-11-26" });
    expect(data.records.map((r: { date: string }) => r.date)).toEqual(["2026-11-26", "2026-11-25", "2026-11-20"]);
    expect(data.records[0]).toEqual({ date: "2026-11-26", time: "2026-11-26T07:10", weight_kg: 80.25, fat_ratio_pct: 18.4, muscle_mass_kg: 62.1, visceral_fat_index: 6, type_999: 5 });
    expect(data.records[1]).toMatchObject({ systolic_mmhg: 121, diastolic_mmhg: 78, heart_rate_bpm: 58 });
    expect(data.weight_summary).toEqual({ latest_kg: 80.25, latest_date: "2026-11-26", earliest_kg: 81, earliest_date: "2026-11-20", change_kg: -0.75, readings: 2 });
    const sent = w.calls.find((c) => c.path === "/measure")!;
    expect(sent.params).toMatchObject({ action: "getmeas", category: "1" });
    expect(sent.auth).toBe("Bearer w-at-1");
  });

  it("withings_body puts a late-evening UTC reading on the right local day", async () => {
    const { data } = await call("withings_body", { start_date: "2026-07-01", end_date: "2026-07-01" });
    expect(data.records).toEqual([{ date: "2026-07-01", time: "2026-07-01T00:30", weight_kg: 83 }]);
    const none = await call("withings_body", { start_date: "2026-06-30", end_date: "2026-06-30" });
    expect(none.data.records).toEqual([]);
  });

  it("withings_body filters by kind of measurement and follows pagination", async () => {
    w.pageSize = 1;
    const { data } = await call("withings_body", { start_date: "2026-11-01", end_date: "2026-11-26", metrics: "blood_pressure" });
    expect(data.records).toEqual([{ date: "2026-11-25", time: "2026-11-25T08:00", systolic_mmhg: 121, diastolic_mmhg: 78, heart_rate_bpm: 58 }]);
    expect(data.weight_summary).toBeNull();
    expect(w.calls.filter((c) => c.path === "/measure").map((c) => c.params.offset)).toEqual([undefined, "1", "2"]);
  });

  it("withings_activity converts units and leaves unmeasured values null", async () => {
    const { data } = await call("withings_activity", { start_date: "2026-11-25", end_date: "2026-11-26" });
    expect(data.records.map((r: { date: string }) => r.date)).toEqual(["2026-11-26", "2026-11-25"]);
    expect(data.records[1]).toEqual({
      date: "2026-11-25", steps: 11234, distance_km: 8.42, floors_climbed: 12, active_min: 40, light_activity_min: 90, moderate_activity_min: 30, intense_activity_min: 10,
      active_kcal: 512, total_kcal: 2711, avg_hr_bpm: 71, min_hr_bpm: 48, max_hr_bpm: 162,
    });
    expect(data.records[0]).toMatchObject({ steps: 4021, avg_hr_bpm: null, floors_climbed: null });
    expect(w.calls.find((c) => c.params.action === "getactivity")!.params).toMatchObject({ startdateymd: "2026-11-25", enddateymd: "2026-11-26" });
  });

  it("withings_sleep reports stages in hours and efficiency as a percentage", async () => {
    const { data } = await call("withings_sleep", { days: 3 });
    expect(data.records).toHaveLength(1);
    expect(data.records[0]).toMatchObject({
      date: "2026-11-26", start: "2026-11-25T23:10", end: "2026-11-26T06:40", in_bed_h: 7.5, asleep_h: 6.75, light_h: 3.5, deep_h: 1.75, rem_h: 1.5, awake_h: 0.5,
      sleep_efficiency_pct: 90, time_to_fall_asleep_min: 10, wakeups: 2, sleep_score: 84, avg_hr_bpm: 52, resp_rate_bpm: 14.6, snoring_min: 15, apnea_hypopnea_index: null,
    });
  });

  it("withings_workouts names known activities, keeps unknown codes and nets out pauses", async () => {
    const { data } = await call("withings_workouts", { days: 7 });
    expect(data.records[0]).toMatchObject({ id: 9001, date: "2026-11-25", activity: "weights", category_code: 16, duration_min: 60, active_kcal: 410, avg_hr_bpm: 121, hr_zone_min: { light: 20, moderate: 30, intense: null, maximal: null } });
    expect(data.records[1]).toMatchObject({ activity: "category 4242", category_code: 4242, distance_km: 5, steps: 5200, duration_min: 30 });
  });

  it("refreshes an expired token, saves the rotated refresh token and retries a rejected one once", async () => {
    await seed({ expires_at: Math.floor(Date.now() / 1000) - 10 });
    const first = await call("withings_activity", {});
    expect(first.result.isError).toBeFalsy();
    expect((await wstore.read())?.record).toMatchObject({ access_token: "w-at-2", refresh_token: "w-rt-2" });
    expect(w.refreshCalls).toBe(1);

    // Withings invalidates the token early: one forced refresh, then success.
    w.validAccess = new Set();
    const second = await call("withings_activity", {});
    expect(second.result.isError).toBeFalsy();
    expect(w.refreshCalls).toBe(2);
    expect((await wstore.read())?.record.refresh_token).toBe("w-rt-3");
  });

  it("asks the owner to reconnect when the refresh token is dead, and keeps it on a transient failure", async () => {
    await seed({ expires_at: 0 });
    w.refreshStatus = 522;
    const transient = await call("withings_body", {});
    expect(transient.result.isError).toBe(true);
    expect((await wstore.read())?.record.needs_reauth).toBeUndefined();

    w.refreshStatus = 401;
    resetWithingsTokenCache();
    const dead = await call("withings_body", {});
    expect(dead.result.content[0].text).toMatch(/withings\/connect/);
    expect((await wstore.read())?.record.needs_reauth).toBe(true);
    // No further calls to Withings until the owner reconnects.
    const before = w.calls.length;
    await call("withings_body", {});
    expect(w.calls.length).toBe(before);
  });

  it("says so when Withings has never been connected, and explains API refusals", async () => {
    setWithingsStore(new WithingsMemoryStore());
    resetWithingsTokenCache();
    const none = await call("withings_sleep", {});
    expect(none.result.isError).toBe(true);
    expect(none.result.content[0].text).toMatch(/not been connected/);

    setWithingsStore(wstore);
    resetWithingsTokenCache();
    w.statusNext = [277];
    const refused = await call("withings_sleep", {});
    expect(refused.result.content[0].text).toMatch(/status 277.*not authorised/);
    expect(refused.result.content[0].text).not.toContain("w-at-1");
  });

  it("rejects malformed dates before calling Withings", async () => {
    const bad = await call("withings_body", { start_date: "last week" });
    expect(bad.error ?? bad.result?.isError).toBeTruthy();
    expect(w.calls).toHaveLength(0);
  });
});
