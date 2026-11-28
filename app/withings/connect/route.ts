import { baseUrl, withingsConfig, withingsConfigured } from "../../../lib/config";
import { nowSec, randomToken, seal } from "../../../lib/crypto";
import { esc, page, sleep } from "../../../lib/html";
import { checkOwnerPassword } from "../../../lib/oauth";
import { buildWithingsAuthorizeUrl, withingsRedirectUri } from "../../../lib/withings/auth";

export const dynamic = "force-dynamic";

function notConfigured() {
  return page(
    "Connect Withings",
    `<h1>Withings is not set up yet</h1>
<p class="muted">Create an application at developer.withings.com with this callback URL, then set <code>WITHINGS_CLIENT_ID</code> and <code>WITHINGS_CLIENT_SECRET</code> on this server and redeploy.</p>
<p>Callback URL: <code>${esc(withingsRedirectUri())}</code></p>`,
    503,
  );
}

function form(error?: string) {
  return page(
    "Connect Withings",
    `<h1>Connect your Withings account</h1>
<p class="muted">Owner only. You'll be sent to Withings to approve read-only access. Callback URL: <code>${esc(withingsRedirectUri())}</code><br>Withings client ID: <code>${esc(withingsConfig.clientId)}</code></p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/withings/connect">
<label for="pw">Owner passphrase</label>
<input id="pw" type="password" name="password" autocomplete="current-password" autofocus>
<button type="submit">Continue to Withings</button>
</form>`,
    error ? 401 : 200,
  );
}

export function GET() {
  return withingsConfigured() ? form() : notConfigured();
}

export async function POST(req: Request) {
  if (!withingsConfigured()) return notConfigured();
  const data = await req.formData();
  if (!checkOwnerPassword(String(data.get("password") ?? ""))) {
    await sleep(1000);
    return form("Incorrect passphrase.");
  }
  // The state is bound to an encrypted, HttpOnly cookie and checked on the way back.
  const state = randomToken(18);
  const secure = baseUrl().startsWith("https://") ? "; Secure" : "";
  const cookie = `withings_oauth=${seal("withings-state", { state, exp: nowSec() + 600 })}; Path=/withings; Max-Age=600; HttpOnly; SameSite=Lax${secure}`;
  return new Response(null, { status: 303, headers: { location: buildWithingsAuthorizeUrl(state), "set-cookie": cookie, "cache-control": "no-store" } });
}
