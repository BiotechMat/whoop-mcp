import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, freshStore, mockWhoop, setEnv } from "./helpers";

setEnv();
const FIT_TOKEN = "fit-owner-token-0123456789abcdefghijklmnop";
process.env.FITTOOLS_API_TOKEN = FIT_TOKEN;
process.env.FITTOOLS_API_URL = "https://fit.example.com/";
delete process.env.FITTOOLS_TIME_ZONE;

const mcpRoute = await import("../app/api/mcp/route");
const register = await import("../app/oauth/register/route");
const authorize = await import("../app/oauth/authorize/route");
const token = await import("../app/oauth/token/route");

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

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
  const page = await (await authorize.GET(new Request(u))).text();
  const form = new FormData();
  form.set("req", /name="req" value="([^"]+)"/.exec(page)![1].replace(/&amp;/g, "&"));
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

interface FitCall {
  path: string;
  query: Record<string, string>;
  auth: string | null;
}
let fitCalls: FitCall[] = [];
let fitReply: (call: FitCall) => Response = () => Response.json({ ok: true });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-26T15:00:00Z"));
  freshStore({});
  mockWhoop();
  fitCalls = [];
  fitReply = () => Response.json({ ok: true });
  // Layer tools.fit over the WHOOP mock: anything else still goes to it.
  const whoopFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "fit.example.com") return whoopFetch(input, init);
    const call = { path: url.pathname, query: Object.fromEntries(url.searchParams), auth: new Headers(init?.headers).get("authorization") };
    fitCalls.push(call);
    return fitReply(call);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.FITTOOLS_TIME_ZONE;
});

async function call(name: string, args: Record<string, unknown>) {
  const json = await mcp("tools/call", { name, arguments: args }, await accessToken());
  let data: any = null;
  try {
    data = json.result?.content ? JSON.parse(json.result.content[0].text) : null;
  } catch {
    // A schema rejection comes back as plain text, not JSON.
  }
  return { result: json.result, error: json.error, data };
}

describe("tools.fit tools", () => {
  it("are listed beside the WHOOP tools, all read-only, when a token is configured", async () => {
    const at = await accessToken();
    const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, at);
    expect(init.result.instructions).toMatch(/fittools_workouts/);
    const { result } = await mcp("tools/list", {}, at);
    const names = result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual([
      "fittools_data",
      "fittools_food_diary",
      "fittools_routines",
      "fittools_workouts",
      "whoop_cycles",
      "whoop_recovery",
      "whoop_sleep",
      "whoop_summary",
      "whoop_today",
      "whoop_trends",
      "whoop_workouts",
    ]);
    for (const t of result.tools) expect(t.annotations.readOnlyHint).toBe(true);
  });

  it("fittools_workouts forwards its arguments with the owner token and returns the body untouched", async () => {
    fitReply = () => Response.json({ count: 1, workouts: [{ id: "w1", date: "2026-11-25", volume_kg: 5400 }], continue_with: null });
    const { data } = await call("fittools_workouts", { days: 14, exercise: "bench", limit: 5 });
    expect(data).toEqual({ count: 1, workouts: [{ id: "w1", date: "2026-11-25", volume_kg: 5400 }], continue_with: null });
    expect(fitCalls).toEqual([{ path: "/api/owner/workouts", query: { days: "14", exercise: "bench", limit: "5" }, auth: `Bearer ${FIT_TOKEN}` }]);
  });

  it("fittools_routines asks for the routines view", async () => {
    await call("fittools_routines", {});
    expect(fitCalls[0]).toMatchObject({ path: "/api/owner/workouts", query: { view: "routines" } });
  });

  it("fittools_food_diary only sends entries=false when totals are asked for", async () => {
    await call("fittools_food_diary", { start_date: "2026-11-01", end_date: "2026-11-26" });
    expect(fitCalls[0]).toMatchObject({ path: "/api/owner/food-diary", query: { start_date: "2026-11-01", end_date: "2026-11-26" } });
    await call("fittools_food_diary", { days: 90, include_entries: false });
    expect(fitCalls[1].query).toEqual({ days: "90", entries: "false" });
  });

  it("fittools_data lists documents, or reads one by namespace", async () => {
    await call("fittools_data", {});
    expect(fitCalls[0]).toMatchObject({ path: "/api/owner/data", query: {} });
    await call("fittools_data", { namespace: "dashboard" });
    expect(fitCalls[1].query).toEqual({ namespace: "dashboard" });
  });

  it("passes a configured time zone through", async () => {
    process.env.FITTOOLS_TIME_ZONE = "America/New_York";
    await call("fittools_workouts", {});
    expect(fitCalls[0].query).toEqual({ tz: "America/New_York" });
  });

  it("rejects malformed arguments before calling tools.fit", async () => {
    const bad = await call("fittools_workouts", { start_date: "yesterday" });
    expect(bad.error ?? bad.result?.isError).toBeTruthy();
    const badNs = await call("fittools_data", { namespace: "../../etc/passwd" });
    expect(badNs.error ?? badNs.result?.isError).toBeTruthy();
    expect(fitCalls).toHaveLength(0);
  });

  it("explains a rejected token without leaking it", async () => {
    fitReply = () => Response.json({ error: "unauthorised" }, { status: 401 });
    const { result } = await call("fittools_workouts", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/OWNER_API_TOKEN/);
    expect(result.content[0].text).not.toContain(FIT_TOKEN);
  });

  it("explains an owner API that is switched off, and surfaces a bad-request message", async () => {
    fitReply = () => Response.json({ error: "not-found" }, { status: 404 });
    const off = await call("fittools_data", {});
    expect(off.result.isError).toBe(true);
    expect(off.result.content[0].text).toMatch(/OWNER_API_EMAIL/);

    fitReply = () => Response.json({ error: "bad-request", message: "start_date (2026-12-01) is after end_date (2026-11-26)" }, { status: 400 });
    const bad = await call("fittools_food_diary", { start_date: "2026-12-01", end_date: "2026-11-26" });
    expect(bad.data).toEqual({ error: "start_date (2026-12-01) is after end_date (2026-11-26)" });
  });

  it("retries once on a server error", async () => {
    let n = 0;
    fitReply = () => (++n === 1 ? new Response("boom", { status: 502 }) : Response.json({ count: 0, workouts: [] }));
    const { data } = await call("fittools_workouts", {});
    expect(data).toEqual({ count: 0, workouts: [] });
    expect(fitCalls).toHaveLength(2);
  });
});
