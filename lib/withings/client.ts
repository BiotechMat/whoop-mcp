import { WITHINGS } from "../config";
import { getWithingsAccessToken } from "./auth";

/**
 * Thin client for the Withings public health data API. Every service is a
 * form-encoded POST with an `action`, a Bearer token, and a JSON reply of
 * `{ status, body }` where status 0 means success, whatever the HTTP status.
 */

export class WithingsApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "WithingsApiError";
  }
}

type Params = Record<string, string | number | undefined>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function describe(status: number): string {
  if (status === 601) return "rate limit reached, try again in a minute";
  if (status === 522) return "Withings timed out";
  if (status === 214 || status === 277) return "not authorised for this data (was the scope granted when connecting?)";
  if (status === 401 || status === 200 || (status >= 100 && status <= 102)) return "authentication failed";
  return "request rejected";
}

export async function withingsPost<T>(path: string, params: Params): Promise<T> {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") form.set(k, String(v));

  let token = await getWithingsAccessToken();
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${WITHINGS.apiBase}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form,
    });
    if (!res.ok) {
      if (res.status >= 500 && attempt < 1) {
        await sleep(500);
        continue;
      }
      throw new WithingsApiError(-res.status, `Withings API HTTP ${res.status} for ${path}`);
    }
    const json = (await res.json()) as { status?: number; error?: string; body?: T };
    const status = typeof json.status === "number" ? json.status : -1;
    if (status === 0) return (json.body ?? {}) as T;
    if (status === 401 && attempt === 0) {
      token = await getWithingsAccessToken({ forceRefresh: true });
      continue;
    }
    if ((status === 601 || status === 522) && attempt < 2) {
      await sleep(1500);
      continue;
    }
    const detail = typeof json.error === "string" ? `: ${json.error.slice(0, 160)}` : "";
    throw new WithingsApiError(status, `Withings API status ${status} for ${path} (${describe(status)})${detail}`);
  }
  throw new WithingsApiError(-1, `Withings API request for ${path} failed after retries`);
}

/** Follows Withings `more` / `offset` pagination until exhausted or the page cap is hit. */
export async function withingsAll<Row>(path: string, params: Params, listKey: string, maxPages = 20): Promise<{ rows: Row[]; truncated: boolean; timezone: string | null }> {
  const rows: Row[] = [];
  let offset: number | undefined;
  let timezone: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const body = await withingsPost<Record<string, unknown>>(path, { ...params, offset });
    const list = body[listKey];
    if (Array.isArray(list)) rows.push(...(list as Row[]));
    if (typeof body.timezone === "string") timezone = body.timezone;
    // `more` is documented as a boolean on some services and 0/1 on others.
    const more = body.more === true || body.more === 1;
    if (!more || typeof body.offset !== "number") return { rows, truncated: false, timezone };
    offset = body.offset;
  }
  return { rows, truncated: true, timezone };
}
