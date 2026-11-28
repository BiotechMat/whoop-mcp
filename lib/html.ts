/** Tiny server-rendered pages for the owner-only OAuth screens (no React needed). */

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,-apple-system,sans-serif}
body{max-width:28rem;margin:4rem auto;padding:0 1.25rem;line-height:1.5}
h1{font-size:1.25rem;margin-bottom:.25rem}
.muted{opacity:.7;font-size:.9rem}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;margin:.5rem 0 1rem;box-sizing:border-box;border-radius:6px;border:1px solid #8886}
button{padding:.6rem 1rem;font-size:1rem;border-radius:6px;border:0;cursor:pointer;background:#111;color:#fff;margin-right:.5rem}
button.secondary{background:#8883;color:inherit}
.err{color:#c62828}.ok{color:#2e7d32}
code{font-size:.85rem;word-break:break-all}
</style></head><body>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    },
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
