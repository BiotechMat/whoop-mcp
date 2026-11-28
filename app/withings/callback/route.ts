import { WITHINGS, withingsConfigured } from "../../../lib/config";
import { nowSec, safeEqual, unseal } from "../../../lib/crypto";
import { esc, page } from "../../../lib/html";
import { exchangeWithingsCode, resetWithingsTokenCache, saveInitialWithingsTokens } from "../../../lib/withings/auth";
import { getWithingsStore } from "../../../lib/withings/store";

export const dynamic = "force-dynamic";

/** Withings may probe the callback URL when it is registered; answer plainly. */
export function HEAD() {
  return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  // A bare visit (no code, no error) is a reachability check, not a sign-in.
  if (!url.searchParams.has("code") && !url.searchParams.has("error") && !url.searchParams.has("state")) {
    return page("Withings callback", `<h1>Withings callback</h1><p class="muted">This address receives the sign-in redirect from Withings. Start from <a href="/withings/connect">/withings/connect</a>.</p>`);
  }
  const cookie = /(?:^|;\s*)withings_oauth=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  const res = await handle(url, cookie);
  res.headers.append("set-cookie", "withings_oauth=; Path=/withings; Max-Age=0; HttpOnly; SameSite=Lax");
  return res;
}

async function handle(url: URL, cookie: string | undefined): Promise<Response> {
  const fail = (msg: string, status = 400) =>
    page("Withings connection failed", `<h1>Withings connection failed</h1><p class="err">${esc(msg)}</p><p><a href="/withings/connect">Try again</a></p>`, status);

  if (!withingsConfigured()) return fail("Withings is not configured on this server.", 503);
  if (url.searchParams.get("error")) return fail(`Withings returned: ${url.searchParams.get("error")} ${url.searchParams.get("error_description") ?? ""}`);
  const saved = cookie ? unseal<{ state: string; exp: number }>("withings-state", cookie) : null;
  const state = url.searchParams.get("state") ?? "";
  if (!saved || saved.exp < nowSec() || !safeEqual(saved.state, state)) return fail("Invalid or expired state. Start again from /withings/connect.");
  const code = url.searchParams.get("code");
  if (!code) return fail("Missing authorisation code.");

  try {
    // The code is only valid for 30 seconds: exchange it before anything else.
    const tokens = await exchangeWithingsCode(code);
    const userId = tokens.userid != null ? String(tokens.userid) : null;
    const existing = await getWithingsStore().read().catch(() => null);
    const ownerId = existing?.record.withings_user_id;
    if (ownerId && userId && ownerId !== userId && process.env.ALLOW_WITHINGS_ACCOUNT_CHANGE !== "true") {
      return fail("This server is already bound to a different Withings account. Set ALLOW_WITHINGS_ACCOUNT_CHANGE=true to replace it.", 403);
    }
    resetWithingsTokenCache();
    await saveInitialWithingsTokens(tokens);
    const granted = (tokens.scope ?? "").split(",").map((s) => s.trim());
    const missing = WITHINGS.scopes.filter((s) => !granted.includes(s));
    return page(
      "Withings connected",
      `<h1 class="ok">Withings connected.</h1>
<p>Your MCP clients can now read your Withings data. You can close this tab.</p>
${tokens.scope && missing.length ? `<p class="err">Scopes not granted: ${esc(missing.join(", "))}</p>` : ""}`,
    );
  } catch (err) {
    console.error("[withings] callback error", err);
    return fail(err instanceof Error ? err.message : "Unexpected error", 502);
  }
}
