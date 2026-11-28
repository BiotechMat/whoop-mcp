import { baseUrl, config } from "../../../lib/config";
import { nowSec, seal } from "../../../lib/crypto";
import { esc, page, sleep } from "../../../lib/html";
import { checkOwnerPassword } from "../../../lib/oauth";
import { buildWhoopAuthorizeUrl, whoopRedirectUri } from "../../../lib/whoop/auth";

export const dynamic = "force-dynamic";

const STATE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";

function clientIdForDisplay(): string {
  try {
    return config.whoopClientId; // public identifier (appears in every WHOOP authorize URL), not a secret
  } catch {
    return "not configured";
  }
}

function form(error?: string) {
  return page(
    "Connect WHOOP",
    `<h1>Connect your WHOOP account</h1>
<p class="muted">Owner only. You'll be sent to WHOOP to approve read-only access. Redirect URI: <code>${esc(whoopRedirectUri())}</code><br>WHOOP client ID: <code>${esc(clientIdForDisplay())}</code></p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/whoop/connect">
<label for="pw">Owner passphrase</label>
<input id="pw" type="password" name="password" autocomplete="current-password" autofocus>
<button type="submit">Continue to WHOOP</button>
</form>`,
    error ? 401 : 200,
  );
}

export function GET() {
  return form();
}

export async function POST(req: Request) {
  const data = await req.formData();
  if (!checkOwnerPassword(String(data.get("password") ?? ""))) {
    await sleep(1000);
    return form("Incorrect passphrase.");
  }
  // WHOOP requires an 8-character state; it is bound to an encrypted, HttpOnly cookie.
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const state = Array.from(bytes, (b) => STATE_CHARS[b % STATE_CHARS.length]).join("");
  const secure = baseUrl().startsWith("https://") ? "; Secure" : "";
  const cookie = `whoop_oauth=${seal("whoop-state", { state, exp: nowSec() + 600 })}; Path=/whoop; Max-Age=600; HttpOnly; SameSite=Lax${secure}`;
  return new Response(null, { status: 303, headers: { location: buildWhoopAuthorizeUrl(state), "set-cookie": cookie, "cache-control": "no-store" } });
}
