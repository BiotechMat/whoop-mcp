import { esc, page, sleep } from "../../../lib/html";
import { checkOwnerPassword, denyRedirect, issueCodeRedirect, OAuthError, openAuthRequest, sealAuthRequest, validateAuthorizeRequest, type AuthRequest } from "../../../lib/oauth";

export const dynamic = "force-dynamic";

function consentPage(r: AuthRequest, error?: string) {
  const client = r.client_name || new URL(r.redirect_uri).hostname;
  return page(
    "Authorise access to WHOOP MCP",
    `<h1>Allow ${esc(client)} to read your WHOOP data?</h1>
<p class="muted">This grants read-only access to this personal WHOOP MCP server. Redirects to <code>${esc(new URL(r.redirect_uri).origin)}</code>.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="req" value="${esc(sealAuthRequest(r))}">
<label for="pw">Owner passphrase</label>
<input id="pw" type="password" name="password" autocomplete="current-password" autofocus>
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny" class="secondary">Deny</button>
</form>`,
    error ? 401 : 200,
  );
}

export async function GET(req: Request) {
  try {
    const r = await validateAuthorizeRequest(new URL(req.url).searchParams);
    return consentPage(r);
  } catch (err) {
    if (err instanceof OAuthError) return page("Authorisation error", `<h1>Authorisation error</h1><p class="err">${esc(err.error)}: ${esc(err.description)}</p>`, 400);
    throw err;
  }
}

export async function POST(req: Request) {
  const form = await req.formData();
  const r = openAuthRequest(String(form.get("req") ?? ""));
  if (!r) return page("Authorisation expired", `<h1>This request expired</h1><p>Start the connection again from your MCP client.</p>`, 400);
  if (form.get("decision") === "deny") return new Response(null, { status: 303, headers: { location: denyRedirect(r), "cache-control": "no-store" } });
  if (!checkOwnerPassword(String(form.get("password") ?? ""))) {
    await sleep(1000); // slow down guessing
    return consentPage(r, "Incorrect passphrase.");
  }
  console.log("[oauth] authorised", { client: r.client_name ?? "unnamed", redirect: new URL(r.redirect_uri).origin });
  return new Response(null, { status: 303, headers: { location: issueCodeRedirect(r), "cache-control": "no-store" } });
}
