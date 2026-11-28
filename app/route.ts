export const dynamic = "force-static";

export function GET() {
  return new Response("Private WHOOP MCP server. MCP endpoint: /api/mcp (OAuth required).\n", {
    headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" },
  });
}
