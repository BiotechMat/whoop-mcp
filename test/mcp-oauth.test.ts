import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, freshStore, mockWhoop, setEnv } from "./helpers";

setEnv();

const mcpRoute = await import("../app/api/mcp/route");
const prm = await import("../app/.well-known/oauth-protected-resource/[[...path]]/route");
const asm = await import("../app/.well-known/oauth-authorization-server/[[...path]]/route");
const register = await import("../app/oauth/register/route");
const authorize = await import("../app/oauth/authorize/route");
const token = await import("../app/oauth/token/route");
const connect = await import("../app/whoop/connect/route");
const callback = await import("../app/whoop/callback/route");
const { getStore } = await import("../lib/store");

const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function registerClient(redirect = CHATGPT_REDIRECT, method?: string) {
  const res = await register.POST(
    new Request(`${BASE}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [redirect], ...(method ? { token_endpoint_auth_method: method } : {}) }),
    }),
  );
  return { res, body: (await res.json()) as Record<string, string> };
}

function authorizeUrl(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const u = new URL(`${BASE}/oauth/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", CHATGPT_REDIRECT);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", "xyz-state");
  u.searchParams.set("resource", `${BASE}/api/mcp`);
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  return u.toString();
}

async function consent(html: string, password: string, decision = "allow") {
  const req = /name="req" value="([^"]+)"/.exec(html)![1];
  const form = new FormData();
  form.set("req", req.replace(/&amp;/g, "&"));
  form.set("password", password);
  form.set("decision", decision);
  return authorize.POST(new Request(`${BASE}/oauth/authorize`, { method: "POST", body: form }));
}

async function tokenReq(params: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await token.POST(
    new Request(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(params) }),
  );
  return { res, body: (await res.json()) as Record<string, string> };
}

async function fullFlow() {
  const { body: client } = await registerClient();
  const { verifier, challenge } = pkce();
  const page = await authorize.GET(new Request(authorizeUrl(client.client_id, challenge)));
  const res = await consent(await page.text(), process.env.OWNER_PASSWORD!);
  const loc = new URL(res.headers.get("location")!);
  const { body } = await tokenReq({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, code_verifier: verifier, client_id: client.client_id, redirect_uri: CHATGPT_REDIRECT, resource: `${BASE}/api/mcp` });
  return { client, tokens: body };
}

let rpcId = 0;
async function mcp(method: string, params: unknown, accessToken?: string) {
  const res = await mcpRoute.POST(
    new Request(`${BASE}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
  );
  const text = await res.text();
  let json: any = null;
  if (text.trim().startsWith("{")) json = JSON.parse(text);
  else {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    if (line) json = JSON.parse(line.slice(5));
  }
  return { res, json, text };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-26T15:00:00Z"));
  freshStore({});
  mockWhoop();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("discovery metadata", () => {
  it("serves protected resource metadata pointing at this authorization server", async () => {
    const body = await prm.GET().json();
    expect(body).toMatchObject({ resource: `${BASE}/api/mcp`, authorization_servers: [BASE] });
  });

  it("serves RFC 8414 metadata with S256 PKCE, DCR and CIMD", async () => {
    const body = await asm.GET().json();
    expect(body).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe("MCP authentication enforcement", () => {
  it("rejects unauthenticated requests with 401 and a resource_metadata challenge", async () => {
    const { res } = await mcp("tools/list", {});
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/api/mcp"`);
  });

  it("rejects forged, expired and wrong-audience tokens", async () => {
    expect((await mcp("tools/list", {}, "wat_garbage")).res.status).toBe(401);
    const { tokens } = await fullFlow();
    // Wrong audience: same secret, different deployment URL.
    process.env.PUBLIC_BASE_URL = "https://other.example.com";
    const { verifyAccessToken } = await import("../lib/oauth");
    expect(verifyAccessToken(new Request(BASE), tokens.access_token)).toBeUndefined();
    process.env.PUBLIC_BASE_URL = BASE;
    expect(verifyAccessToken(new Request(BASE), tokens.access_token)).toBeDefined();
    vi.setSystemTime(Date.now() + 3601_000);
    expect(verifyAccessToken(new Request(BASE), tokens.access_token)).toBeUndefined();
  });

  it("accepts the optional personal token only when configured and exact", async () => {
    const { verifyAccessToken } = await import("../lib/oauth");
    const pat = "wpat_" + "a".repeat(40);
    expect(verifyAccessToken(new Request(BASE), pat)).toBeUndefined();
    process.env.MCP_PERSONAL_TOKEN = pat;
    expect(verifyAccessToken(new Request(BASE), pat)?.clientId).toBe("personal-token");
    expect(verifyAccessToken(new Request(BASE), pat + "x")).toBeUndefined();
    expect((await mcp("tools/list", {}, pat)).res.status).toBe(200);
    delete process.env.MCP_PERSONAL_TOKEN;
  });

  it("never accepts a WHOOP token or refresh token as an MCP access token", async () => {
    const { tokens } = await fullFlow();
    expect((await mcp("tools/list", {}, "whoop-at-1")).res.status).toBe(401);
    expect((await mcp("tools/list", {}, tokens.refresh_token)).res.status).toBe(401);
  });
});

describe("OAuth authorization server", () => {
  it("rejects registration with non-allowlisted redirect URIs", async () => {
    const { res, body } = await registerClient("https://evil.example.com/cb");
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_redirect_uri");
  });

  it("accepts Claude and loopback redirect URIs", async () => {
    expect((await registerClient("https://claude.ai/api/mcp/auth_callback")).res.status).toBe(201);
    expect((await registerClient("http://localhost:6274/oauth/callback")).res.status).toBe(201);
  });

  it("accepts loopback redirects on a different port (native apps, RFC 8252)", async () => {
    const { redirectUriMatches } = await import("../lib/oauth");
    expect(redirectUriMatches("http://127.0.0.1:1455/auth/callback", "http://127.0.0.1:53122/auth/callback")).toBe(true);
    expect(redirectUriMatches("http://127.0.0.1:1455/auth/callback", "http://127.0.0.1:53122/other")).toBe(false);
    expect(redirectUriMatches("https://chatgpt.com/a", "https://chatgpt.com/b")).toBe(false);
  });

  it("requires PKCE S256", async () => {
    const { body: client } = await registerClient();
    const res = await authorize.GET(new Request(authorizeUrl(client.client_id, pkce().challenge, { code_challenge_method: "plain" })));
    expect(res.status).toBe(400);
  });

  it("rejects an unknown resource", async () => {
    const { body: client } = await registerClient();
    const res = await authorize.GET(new Request(authorizeUrl(client.client_id, pkce().challenge, { resource: "https://elsewhere.example.com/mcp" })));
    expect(res.status).toBe(400);
  });

  it("rejects a wrong passphrase and supports deny", async () => {
    const { body: client } = await registerClient();
    const page = await authorize.GET(new Request(authorizeUrl(client.client_id, pkce().challenge)));
    const html = await page.text();
    const bad = await consent(html, "wrong");
    expect(bad.status).toBe(401);
    expect(await bad.text()).toContain("Incorrect passphrase");
    const deny = await consent(html, "", "deny");
    expect(new URL(deny.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  }, 10_000);

  it("issues a code with state and iss, then exchanges it with PKCE (single use)", async () => {
    const { body: client } = await registerClient();
    const { verifier, challenge } = pkce();
    const page = await authorize.GET(new Request(authorizeUrl(client.client_id, challenge)));
    const res = await consent(await page.text(), process.env.OWNER_PASSWORD!);
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(CHATGPT_REDIRECT);
    expect(loc.searchParams.get("state")).toBe("xyz-state");
    expect(loc.searchParams.get("iss")).toBe(BASE);
    const code = loc.searchParams.get("code")!;

    const bad = await tokenReq({ grant_type: "authorization_code", code, code_verifier: "x".repeat(43), client_id: client.client_id });
    expect(bad.body.error).toBe("invalid_grant");

    const good = await tokenReq({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: CHATGPT_REDIRECT });
    expect(good.res.status).toBe(200);
    expect(good.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "whoop:read" });
    expect(good.body.access_token.startsWith("wat_")).toBe(true);

    const replay = await tokenReq({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id });
    expect(replay.body.error).toBe("invalid_grant");
  });

  it("refreshes MCP tokens with rotation", async () => {
    const { client, tokens } = await fullFlow();
    const r = await tokenReq({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    expect(r.res.status).toBe(200);
    expect(r.body.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcp("tools/list", {}, r.body.access_token)).res.status).toBe(200);
    const other = await registerClient();
    const stolen = await tokenReq({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: other.body.client_id });
    expect(stolen.body.error).toBe("invalid_grant");
  });

  it("supports confidential DCR clients via client_secret_basic", async () => {
    const { body: client } = await registerClient(CHATGPT_REDIRECT, "client_secret_basic");
    expect(client.client_secret).toBeTruthy();
    const basic = "Basic " + Buffer.from(`${client.client_id}:wrong`).toString("base64");
    const r = await tokenReq({ grant_type: "refresh_token", refresh_token: "wrt_x" }, { authorization: basic });
    expect(r.res.status).toBe(401);
  });
});

describe("MCP tools", () => {
  it("lists all seven read-only tools", async () => {
    const { tokens } = await fullFlow();
    const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, tokens.access_token);
    expect(init.res.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe("whoop-mcp");
    const { json } = await mcp("tools/list", {}, tokens.access_token);
    const names = json.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["whoop_cycles", "whoop_recovery", "whoop_sleep", "whoop_summary", "whoop_today", "whoop_trends", "whoop_workouts"]);
    for (const t of json.result.tools) expect(t.annotations.readOnlyHint).toBe(true);
  });

  async function call(name: string, args: Record<string, unknown>) {
    const { tokens } = await fullFlow();
    const { json, text } = await mcp("tools/call", { name, arguments: args }, tokens.access_token);
    if (!json?.result) throw new Error(`No result: ${text.slice(0, 500)}`);
    return { result: json.result, data: JSON.parse(json.result.content[0].text) };
  }

  it("whoop_today returns the latest recovery, sleep, cycle and workouts", async () => {
    const { data } = await call("whoop_today", {});
    expect(data.recovery).toMatchObject({ recovery_pct: 81, hrv_rmssd_ms: 62.3, resting_hr_bpm: 52, for_current_cycle: true, date: "2026-11-26" });
    expect(data.last_sleep).toMatchObject({ id: "s3", asleep_h: 7.25 });
    expect(data.current_cycle).toMatchObject({ id: 103, ongoing: true, strain: 6.1 });
    expect(data.workouts_this_cycle).toHaveLength(1);
  });

  it("whoop_recovery honours date ranges", async () => {
    const { data } = await call("whoop_recovery", { start_date: "2026-11-24", end_date: "2026-11-25" });
    expect(data.records.map((r: { date: string }) => r.date)).toEqual(["2026-11-25", "2026-11-24"]);
  });

  it("whoop_sleep can exclude naps", async () => {
    const all = await call("whoop_sleep", { start_date: "2026-11-24", end_date: "2026-11-26" });
    expect(all.data.count).toBe(4);
    const noNaps = await call("whoop_sleep", { start_date: "2026-11-24", end_date: "2026-11-26", include_naps: false });
    expect(noNaps.data.count).toBe(3);
  });

  it("whoop_workouts filters by sport", async () => {
    const { data } = await call("whoop_workouts", { start_date: "2026-11-20", end_date: "2026-11-26", sport: "weight" });
    expect(data.records).toHaveLength(1);
    expect(data.records[0]).toMatchObject({ sport: "weightlifting", duration_min: 60 });
  });

  it("whoop_cycles labels cycles by wake date", async () => {
    const { data } = await call("whoop_cycles", { start_date: "2026-11-24", end_date: "2026-11-26" });
    expect(data.records.map((c: { id: number; date: string }) => `${c.id}:${c.date}`)).toEqual(["103:2026-11-26", "102:2026-11-25", "101:2026-11-24"]);
  });

  it("whoop_trends computes stats and daily rows", async () => {
    const { data } = await call("whoop_trends", { period_days: 7, end_date: "2026-11-26" });
    expect(data.days).toBe(7);
    expect(data.stats.recovery_pct).toMatchObject({ n: 3, mean: 63.7, min: 44, max: 81 });
    expect(data.daily).toHaveLength(7);
    expect(data.workouts_by_sport.map((s: { sport: string }) => s.sport).sort()).toEqual(["running", "weightlifting"]);
  });

  it("whoop_summary compares recent vs baseline and includes body data", async () => {
    const { data } = await call("whoop_summary", { days: 3, end_date: "2026-11-26" });
    expect(data.recent).toEqual({ start_date: "2026-11-24", end_date: "2026-11-26" });
    expect(data.body).toMatchObject({ weight_kg: 80.3, max_hr_bpm: 190 });
    expect(data.recent_avg.days_with_recovery).toBe(3);
    expect(data.baseline_avg.recovery_pct).toBeNull();
    expect(data.current_sleep_debt_h).toBe(0.5);
  });

  it("returns a clear error when WHOOP is not connected", async () => {
    const { tokens } = await fullFlow();
    freshStore();
    const { json } = await mcp("tools/call", { name: "whoop_today", arguments: {} }, tokens.access_token);
    expect(json.result.isError).toBe(true);
    expect(json.result.content[0].text).toMatch(/whoop\/connect/);
  });

  it("returns a validation error for bad dates", async () => {
    const { tokens } = await fullFlow();
    const { json } = await mcp("tools/call", { name: "whoop_recovery", arguments: { start_date: "yesterday" } }, tokens.access_token);
    expect(json.error ?? json.result?.isError).toBeTruthy();
  });
});

describe("WHOOP OAuth connect + callback", () => {
  it("requires the owner passphrase before redirecting to WHOOP", async () => {
    const bad = new FormData();
    bad.set("password", "nope");
    expect((await connect.POST(new Request(`${BASE}/whoop/connect`, { method: "POST", body: bad }))).status).toBe(401);
  }, 10_000);

  it("redirects to WHOOP with scopes and an 8-char state, then stores tokens on callback", async () => {
    freshStore();
    const form = new FormData();
    form.set("password", process.env.OWNER_PASSWORD!);
    const res = await connect.POST(new Request(`${BASE}/whoop/connect`, { method: "POST", body: form }));
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe("https://api.prod.whoop.com/oauth/oauth2/auth");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${BASE}/whoop/callback`);
    expect(loc.searchParams.get("scope")!.split(" ")).toEqual(expect.arrayContaining(["offline", "read:recovery", "read:sleep", "read:workout", "read:cycles", "read:profile", "read:body_measurement"]));
    const state = loc.searchParams.get("state")!;
    expect(state).toHaveLength(8);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];

    // Wrong state is rejected.
    const wrong = await callback.GET(new Request(`${BASE}/whoop/callback?code=good-code&state=AAAAAAAA`, { headers: { cookie } }));
    expect(wrong.status).toBe(400);
    // Missing cookie is rejected.
    expect((await callback.GET(new Request(`${BASE}/whoop/callback?code=good-code&state=${state}`))).status).toBe(400);

    const ok = await callback.GET(new Request(`${BASE}/whoop/callback?code=good-code&state=${state}`, { headers: { cookie } }));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("WHOOP connected, Test");
    const saved = (await getStore().read())!.record;
    expect(saved).toMatchObject({ access_token: "whoop-at-initial", refresh_token: "whoop-rt-initial", whoop_user_id: 42 });
  });

  it("surfaces WHOOP errors on callback", async () => {
    const res = await callback.GET(new Request(`${BASE}/whoop/callback?error=access_denied`));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("access_denied");
  });
});
