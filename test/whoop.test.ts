import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { data, freshStore, mockWhoop, setEnv } from "./helpers";

setEnv();

const { getWhoopAccessToken, WhoopReauthRequired } = await import("../lib/whoop/auth");
const { whoop, whoopGet, WhoopApiError } = await import("../lib/whoop/client");
const { fetchWindow, paginateByDate, buildDays } = await import("../lib/whoop/data");
const { fmtRecovery, fmtSleep, fmtWorkout } = await import("../lib/whoop/format");
const { resolveRange, localDate } = await import("../lib/whoop/dates");

const nowSec = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-26T15:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("WHOOP token management", () => {
  it("uses the stored token while valid", async () => {
    freshStore({});
    const m = mockWhoop();
    expect(await getWhoopAccessToken()).toBe("whoop-at-1");
    expect(m.refreshCalls).toBe(0);
  });

  it("refreshes an expired token and persists the rotated refresh token", async () => {
    const store = freshStore({ expires_at: nowSec() - 10 });
    const m = mockWhoop();
    expect(await getWhoopAccessToken()).toBe("whoop-at-2");
    const saved = (await store.read())!.record;
    expect(saved.refresh_token).toBe("whoop-rt-2");
    expect(saved.access_token).toBe("whoop-at-2");
    expect(saved.refreshed_at).not.toBeNull();
    const refreshReq = m.log.find((l) => l.url.includes("/oauth2/token"))!;
    const p = new URLSearchParams(refreshReq.body);
    expect(p.get("grant_type")).toBe("refresh_token");
    expect(p.get("refresh_token")).toBe("whoop-rt-1");
    expect(p.get("scope")).toBe("offline");
    expect(p.get("client_id")).toBe("whoop-client");
  });

  it("rotates again on the next expiry (uses the newest refresh token)", async () => {
    const store = freshStore({ expires_at: nowSec() - 10 });
    const m = mockWhoop();
    await getWhoopAccessToken();
    vi.setSystemTime(new Date(Date.now() + 3700_000));
    expect(await getWhoopAccessToken()).toBe("whoop-at-3");
    expect((await store.read())!.record.refresh_token).toBe("whoop-rt-3");
    expect(m.refreshCalls).toBe(2);
  });

  it("falls back to HTTP Basic client authentication when WHOOP rejects body credentials", async () => {
    const store = freshStore({ expires_at: nowSec() - 10 });
    const m = mockWhoop({ basicOnly: true });
    expect(await getWhoopAccessToken()).toBe("whoop-at-2");
    expect((await store.read())!.record.refresh_token).toBe("whoop-rt-2");
    expect(m.log.filter((l) => l.url.includes("/oauth2/token"))).toHaveLength(2);
  });

  it("deduplicates concurrent refreshes", async () => {
    freshStore({ expires_at: nowSec() - 10 });
    const m = mockWhoop();
    const tokens = await Promise.all([getWhoopAccessToken(), getWhoopAccessToken(), getWhoopAccessToken()]);
    expect(new Set(tokens)).toEqual(new Set(["whoop-at-2"]));
    expect(m.refreshCalls).toBe(1);
  });

  it("recovers when another instance already rotated the refresh token", async () => {
    const store = freshStore({ expires_at: nowSec() - 10 });
    const m = mockWhoop();
    // Simulate another instance: WHOOP has moved on and the store holds the newer token.
    m.currentRefresh = "whoop-rt-other";
    m.validAccess.add("whoop-at-other");
    const { record, etag } = (await store.read())!;
    const origRefresh = record.refresh_token;
    // Next read (after the failed refresh) sees the new record.
    const origRead = store.read.bind(store);
    let calls = 0;
    store.read = async () => {
      calls++;
      if (calls === 1) return { record, etag };
      return { record: { ...record, access_token: "whoop-at-other", refresh_token: "whoop-rt-other", expires_at: nowSec() + 3600 }, etag: '"x"' };
    };
    expect(await getWhoopAccessToken()).toBe("whoop-at-other");
    expect(origRefresh).toBe("whoop-rt-1");
    store.read = origRead;
  });

  it("marks the credentials for re-authorisation when the refresh token is rejected", async () => {
    const store = freshStore({ expires_at: nowSec() - 10, refresh_token: "revoked" });
    mockWhoop();
    await expect(getWhoopAccessToken()).rejects.toBeInstanceOf(WhoopReauthRequired);
    expect((await store.read())!.record.needs_reauth).toBe(true);
    await expect(getWhoopAccessToken()).rejects.toThrow(/whoop\/connect/);
  });

  it("does not mark reauth on client misconfiguration (invalid_client)", async () => {
    const store = freshStore({ expires_at: nowSec() - 10 });
    mockWhoop();
    process.env.WHOOP_CLIENT_SECRET = "wrong";
    await expect(getWhoopAccessToken()).rejects.toThrow(/invalid_client/);
    process.env.WHOOP_CLIENT_SECRET = "whoop-secret";
    expect((await store.read())!.record.needs_reauth).toBeUndefined();
  });

  it("requires connection when nothing is stored", async () => {
    freshStore();
    mockWhoop();
    await expect(getWhoopAccessToken()).rejects.toThrow(/not been connected/);
  });
});

describe("WHOOP API client", () => {
  it("sends the bearer token and parses JSON", async () => {
    freshStore({});
    const m = mockWhoop();
    const p = await whoop.profile();
    expect(p?.user_id).toBe(42);
    expect(m.log[0].auth).toBe("Bearer whoop-at-1");
    expect(m.log[0].url).toBe("https://api.prod.whoop.com/developer/v2/user/profile/basic");
  });

  it("forces a refresh after a 401 and retries", async () => {
    freshStore({});
    const m = mockWhoop({ validAccess: new Set(["something-else"]) });
    const p = await whoop.profile();
    expect(p?.first_name).toBe("Test");
    expect(m.refreshCalls).toBe(1);
  });

  it("retries once on 429 and surfaces persistent errors", async () => {
    freshStore({});
    mockWhoop({ failNext: [{ status: 429, headers: { "x-ratelimit-reset": "0" } }] });
    expect((await whoop.body())?.max_heart_rate).toBe(190);

    freshStore({});
    mockWhoop({ failNext: [{ status: 500 }, { status: 500 }] });
    await expect(whoopGet("/v2/user/measurement/body")).rejects.toBeInstanceOf(WhoopApiError);
  });

  it("returns null for 404", async () => {
    freshStore({});
    mockWhoop();
    expect(await whoopGet("/v2/does-not-exist")).toBeNull();
  });

  it("follows pagination across pages and honours maxRecords", async () => {
    freshStore({});
    const m = mockWhoop({ pageSize: 1 });
    const all = await whoop.sleeps({});
    expect(all.records.map((s) => s.id)).toEqual(["s3", "nap2", "s2", "s1"]);
    expect(all.nextToken).toBeNull();
    expect(m.log.filter((l) => l.url.includes("/activity/sleep")).length).toBe(4);
    const capped = await whoop.sleeps({ maxRecords: 2 });
    expect(capped.records).toHaveLength(2);
    expect(capped.nextToken).toBe("2");
  });
});

describe("formatting and dates", () => {
  it("formats recovery with units and nulls for missing values", () => {
    const r = fmtRecovery({ ...data.recoveries[0], score_state: "PENDING_SCORE", score: undefined }, "2026-11-26");
    expect(r).toMatchObject({ state: "PENDING_SCORE", recovery_pct: null, hrv_rmssd_ms: null, spo2_pct: null });
    expect(fmtRecovery(data.recoveries[2], "x")).toMatchObject({ hrv_rmssd_ms: 55.6, skin_temp_c: 33.71, recovery_pct: 66 });
  });

  it("formats sleep and workouts", () => {
    const s = fmtSleep(data.sleeps[0], { detail: true });
    expect(s).toMatchObject({ date: "2026-11-26", asleep_h: 7.25, deep_sws_h: 1.81, need_h: 8.17, start: "2026-11-25T23:00-05:00" });
    const w = fmtWorkout(data.workouts[0]);
    expect(w).toMatchObject({ duration_min: 45, energy_kcal: 500, distance_km: 10, hr_zones_min: [0, 5, 20, 20, 10, 5] });
  });

  it("computes local dates from timezone offsets", () => {
    expect(localDate("2026-11-26T03:00:00Z", "-05:00")).toBe("2026-11-25");
    expect(localDate("2026-11-26T03:00:00Z", "+09:00")).toBe("2026-11-26");
  });

  it("resolves date ranges", () => {
    expect(resolveRange({ days: 7 }, 7, 365)).toEqual({ start_date: "2026-11-21", end_date: "2026-11-27", floating: true });
    expect(resolveRange({ start_date: "2026-11-01", end_date: "2026-11-10" }, 7, 365)).toEqual({ start_date: "2026-11-01", end_date: "2026-11-10" });
    expect(() => resolveRange({ start_date: "2026-11-10", end_date: "2026-11-01" }, 7, 365)).toThrow(/after/);
    expect(() => resolveRange({ end_date: "26/11/2026" }, 7, 365)).toThrow(/YYYY-MM-DD/);
    expect(resolveRange({ start_date: "2020-01-01", end_date: "2026-11-26" }, 7, 30).start_date).toBe("2026-10-28");
  });
});

describe("date-range queries", () => {
  it("labels days by wake date and joins cycles/recoveries/sleeps/workouts", async () => {
    freshStore({});
    mockWhoop();
    const w = await fetchWindow({ start_date: "2026-11-24", end_date: "2026-11-26" }, ["cycles", "recoveries", "sleeps", "workouts"]);
    const rows = buildDays(w);
    expect(rows.map((r) => r.date)).toEqual(["2026-11-24", "2026-11-25", "2026-11-26"]);
    expect(rows[2]).toMatchObject({ recovery_pct: 81, hrv_rmssd_ms: 62.3, day_strain: 6.1, sleep_h: 7.25, workouts: 1, workout_min: 45 });
    expect(rows[1]).toMatchObject({ recovery_pct: 44, day_strain: 14.2, sleep_h: 6.5, nap_h: 0.4, workouts: 0 });
    expect(rows[0]).toMatchObject({ recovery_pct: 66, workouts: 1 });
  });

  it("keeps the requested number of days when the generous 'today' is clamped", async () => {
    freshStore({});
    mockWhoop();
    const w = await fetchWindow(resolveRange({ days: 7 }, 7, 365), ["sleeps"]);
    expect(w.range).toEqual({ start_date: "2026-11-20", end_date: "2026-11-26" });
  });

  it("excludes records outside the range", async () => {
    freshStore({});
    mockWhoop();
    const range = { start_date: "2026-11-25", end_date: "2026-11-25" };
    const w = await fetchWindow(range, ["recoveries"]);
    const page = paginateByDate(w.recoveries.map((r) => fmtRecovery(r, w.recoveryDate(r))), range, 50, false);
    expect(page.records.map((r) => r.recovery_pct)).toEqual([44]);
    expect(page.continue_with).toBeNull();
  });

  it("paginates by whole days with continue_with", () => {
    const items = [
      { date: "2026-11-26", v: 1 },
      { date: "2026-11-25", v: 2 },
      { date: "2026-11-25", v: 3 },
      { date: "2026-11-24", v: 4 },
    ];
    const range = { start_date: "2026-11-20", end_date: "2026-11-26" };
    const p = paginateByDate(items, range, 2, false);
    expect(p.records.map((r) => r.v)).toEqual([1]);
    expect(p.continue_with).toEqual({ start_date: "2026-11-20", end_date: "2026-11-25" });
    const p2 = paginateByDate(items, range, 10, true);
    expect(p2.records.map((r) => r.v)).toEqual([1, 2, 3]);
    expect(p2.continue_with).toEqual({ start_date: "2026-11-20", end_date: "2026-11-24" });
  });
});
