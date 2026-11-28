import { generateProtectedResourceMetadata, metadataCorsOptionsRequestHandler } from "mcp-handler";
import { baseUrl, MCP_SCOPE, mcpResourceUrl } from "../../../../lib/config";

export const dynamic = "force-dynamic";

/** RFC 9728 metadata, served at both /.well-known/oauth-protected-resource and .../api/mcp. */
export function GET() {
  const meta = generateProtectedResourceMetadata({
    authServerUrls: [baseUrl()],
    resourceUrl: mcpResourceUrl(),
    additionalMetadata: { scopes_supported: [MCP_SCOPE], bearer_methods_supported: ["header"], resource_name: "WHOOP MCP (personal)" },
  });
  return Response.json(meta, { headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" } });
}

export const OPTIONS = metadataCorsOptionsRequestHandler();
