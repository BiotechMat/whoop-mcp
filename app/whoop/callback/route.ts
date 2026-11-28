import { nowSec, safeEqual, unseal } from "../../../lib/crypto";
import { esc, page } from "../../../lib/html";
import { getStore } from "../../../lib/store";
import { exchangeWhoopCode, resetTokenCache, saveInitialWhoopTokens } from "../../../lib/whoop/auth";
import { WHOOP } from "../../../lib/config";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const cookie = /(?:^|;\s*)whoop_oauth=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  const clear = (res: Response) => {
    res.headers.append("set-cookie", "whoop_oauth=; Path=/whoop; Max-Age=0; HttpOnly; SameSite=Lax");
    return res;
  };
  const res = await handle(url, cookie);
  return clear(res);
}

async function handle(url: URL, cookie: string | undefined): Promise<Response> {
  const fail = (msg: string, status = 400) => page("WHOOP connection failed", `<h1>WHOOP connection failed</h1><p class="err">${esc(msg)}</p><p><a href="/whoop/connect">Try again</a></p>`, status);

  if (url.searchParams.get("error")) return fail(`WHOOP returned: ${url.searchParams.get("error")} ${url.searchParams.get("error_description") ?? ""}`);
  const saved = cookie ? unseal<{ state: string; exp: number }>("whoop-state", cookie) : null;
  const state = url.searchParams.get("state") ?? "";
  if (!saved || saved.exp < nowSec() || !safeEqual(saved.state, state)) return fail("Invalid or expired state. Start again from /whoop/connect.");
  const code = url.searchParams.get("code");
  if (!code) return fail("Missing authorisation code.");

  try {
    const tokens = await exchangeWhoopCode(code);
    // Look up the profile with the fresh token to record whose account this is.
    const profileRes = await fetch(`${WHOOP.apiBase}/v2/user/profile/basic`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    const profile = profileRes.ok ? ((await profileRes.json()) as { user_id: number; first_name?: string }) : null;
    const existing = await getStore().read().catch(() => null);
    const ownerId = existing?.record.whoop_user_id;
    if (ownerId && profile && ownerId !== profile.user_id && process.env.ALLOW_WHOOP_ACCOUNT_CHANGE !== "true") {
      return fail("This server is already bound to a different WHOOP account. Set ALLOW_WHOOP_ACCOUNT_CHANGE=true to replace it.", 403);
    }
    resetTokenCache();
    await saveInitialWhoopTokens(tokens, profile?.user_id ?? null);
    const granted = (tokens.scope ?? "").split(" ");
    const missing = WHOOP.scopes.filter((s) => !granted.includes(s));
    return page(
      "WHOOP connected",
      `<h1 class="ok">WHOOP connected${profile?.first_name ? `, ${esc(profile.first_name)}` : ""}.</h1>
<p>Your MCP clients can now read your WHOOP data. You can close this tab.</p>
${tokens.scope && missing.length ? `<p class="err">Scopes not granted: ${esc(missing.join(", "))}</p>` : ""}`,
    );
  } catch (err) {
    console.error("[whoop] callback error", err);
    return fail(err instanceof Error ? err.message : "Unexpected error", 502);
  }
}
