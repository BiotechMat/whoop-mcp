/**
 * Read-only client for the tools.fit owner API (the gym tracker and food
 * diary that sit beside WHOOP in the owner's training picture).
 *
 * tools.fit shapes its own data: it knows which sets count, how volume is
 * defined and how its documents are laid out. This client only carries the
 * request and the shared secret, and hands the JSON back untouched.
 *
 * Optional. With FITTOOLS_API_TOKEN unset the fittools_* tools are not
 * registered at all and this server is the WHOOP-only server it always was.
 */

const DEFAULT_BASE = "https://tools.fit";

export class FittoolsApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "FittoolsApiError";
  }
}

function token(): string | undefined {
  const t = process.env.FITTOOLS_API_TOKEN?.trim();
  return t ? t : undefined;
}

/** True when this deployment has been given a tools.fit owner token. */
export function fittoolsConfigured(): boolean {
  return token() !== undefined;
}

function base(): string {
  return (process.env.FITTOOLS_API_URL?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

type Query = Record<string, string | number | boolean | undefined>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fittoolsGet<T = unknown>(path: string, query: Query = {}): Promise<T> {
  const t = token();
  if (!t) throw new FittoolsApiError(0, "tools.fit is not connected: set FITTOOLS_API_TOKEN on this server.");
  const url = new URL(`${base()}${path}`);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  const tz = process.env.FITTOOLS_TIME_ZONE?.trim();
  if (tz) url.searchParams.set("tz", tz);

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, { headers: { authorization: `Bearer ${t}`, accept: "application/json" }, cache: "no-store" });
    if (res.ok) return (await res.json()) as T;
    if (res.status >= 500 && attempt === 0) {
      await sleep(500);
      continue;
    }
    // Never echo the token; the body of a 4xx from tools.fit is a short JSON error.
    const body = (await res.text()).slice(0, 200);
    if (res.status === 401) throw new FittoolsApiError(401, "tools.fit rejected the token: FITTOOLS_API_TOKEN here must equal OWNER_API_TOKEN on tools.fit.");
    if (res.status === 404 && /not-found|owner-account/.test(body)) {
      throw new FittoolsApiError(404, `tools.fit owner API is not available (${body}): check OWNER_API_TOKEN and OWNER_API_EMAIL on tools.fit.`);
    }
    if (res.status === 400) {
      let message = body;
      try {
        message = (JSON.parse(body) as { message?: string }).message ?? body;
      } catch {
        // keep the raw body
      }
      throw new FittoolsApiError(400, message);
    }
    throw new FittoolsApiError(res.status, `tools.fit API ${res.status} for ${path}: ${body}`);
  }
  throw new FittoolsApiError(0, `tools.fit API request for ${path} failed after retries`);
}
