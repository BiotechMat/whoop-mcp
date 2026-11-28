import { metadataCorsOptionsRequestHandler } from "mcp-handler";
import { authServerMetadata } from "../../../../lib/oauth";

export const dynamic = "force-dynamic";

/** RFC 8414 authorization server metadata. */
export function GET() {
  return Response.json(authServerMetadata(), { headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" } });
}

export const OPTIONS = metadataCorsOptionsRequestHandler();
