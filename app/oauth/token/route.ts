import { handleTokenRequest } from "../../../lib/oauth";

export const dynamic = "force-dynamic";

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "POST, OPTIONS" };

export async function POST(req: Request) {
  const res = await handleTokenRequest(req);
  for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
  return res;
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: cors });
}
