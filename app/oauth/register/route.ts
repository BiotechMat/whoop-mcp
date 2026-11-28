import { OAuthError, registerClient } from "../../../lib/oauth";

export const dynamic = "force-dynamic";

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "POST, OPTIONS" };

/** RFC 7591 Dynamic Client Registration (stateless; redirect URIs restricted to known MCP clients). */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    return Response.json(registerClient(body), { status: 201, headers: { ...cors, "cache-control": "no-store" } });
  } catch (err) {
    if (err instanceof OAuthError) return err.toResponse();
    throw err;
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: cors });
}
