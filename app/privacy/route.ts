export const dynamic = "force-static";

export function GET() {
  return new Response(
    `Privacy policy – personal WHOOP MCP server

This is a private, single-user integration operated by the owner of the connected WHOOP account for their own use.
Data accessed: WHOOP profile, body measurements, cycles, recovery, sleep and workouts (read-only), via WHOOP's official API.
Storage: only encrypted OAuth tokens are stored (private Vercel Blob). WHOOP health data is fetched on demand and not stored.
Sharing: data is returned only to AI assistants the owner has personally authorised. It is not sold or shared with anyone else.
Deletion: the owner can revoke access at any time in the WHOOP app or by deleting the stored tokens.
`,
    { headers: { "content-type": "text/plain; charset=utf-8" } },
  );
}
