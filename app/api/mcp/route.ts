import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { baseUrl, MCP_SCOPE, withingsConfigured } from "../../../lib/config";
import { verifyAccessToken } from "../../../lib/oauth";
import { registerTools } from "../../../lib/tools";
import { fittoolsConfigured } from "../../../lib/fittools/client";
import { FITTOOLS_INSTRUCTIONS, registerFittoolsTools } from "../../../lib/fittools/tools";
import { registerWithingsTools, WITHINGS_INSTRUCTIONS } from "../../../lib/withings/tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const handler = createMcpHandler(
  (server) => {
    registerTools(server);
    // Optional second source: the owner's tools.fit gym tracker and food diary.
    if (fittoolsConfigured()) registerFittoolsTools(server);
    // Optional third source: the owner's Withings scale, blood pressure, activity and sleep.
    if (withingsConfigured()) registerWithingsTools(server);
  },
  {
    serverInfo: { name: "whoop-mcp", version: "1.0.0" },
    instructions:
      "Read-only access to the owner's WHOOP data (recovery, HRV, resting HR, sleep, strain, workouts). Dates are YYYY-MM-DD in the wearer's local time. Prefer whoop_today for 'today', whoop_summary for recent patterns, whoop_trends for longer periods." +
      (fittoolsConfigured() ? FITTOOLS_INSTRUCTIONS : "") +
      (withingsConfigured() ? WITHINGS_INSTRUCTIONS : ""),
  },
);

const authed = withMcpAuth(handler, verifyAccessToken, {
  required: true,
  requiredScopes: [MCP_SCOPE],
  resourceMetadataPath: "/.well-known/oauth-protected-resource/api/mcp",
  resourceUrl: baseUrl(),
});

/** One log line per request (no token values) to diagnose client connection problems. */
async function logged(req: Request): Promise<Response> {
  const auth = req.headers.get("authorization") ?? "";
  const kind = !auth ? "none" : auth.startsWith("Bearer wpat_") ? "personal-token" : auth.startsWith("Bearer wat_") ? "oauth" : "other";
  let rpc = "";
  if (req.method === "POST") {
    try {
      const body = await req.clone().json();
      rpc = Array.isArray(body) ? body.map((b) => b.method).join(",") : body.method + (body.params?.name ? `:${body.params.name}` : "");
    } catch {
      rpc = "unparseable";
    }
  }
  const res = await authed(req);
  console.log(`[mcp] ${req.method} ${rpc} auth=${kind} status=${res.status} accept="${req.headers.get("accept") ?? ""}" ua="${(req.headers.get("user-agent") ?? "").slice(0, 80)}"`);
  return res;
}

export { logged as GET, logged as POST, logged as DELETE };
