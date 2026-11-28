import { WHOOP } from "../config";
import { getWhoopAccessToken } from "./auth";
import type { Cycle, Paginated, Recovery, Sleep, UserBasicProfile, UserBodyMeasurement, Workout } from "./types";

/** Thin, typed client for WHOOP Developer API v2 (official endpoints only). */

export class WhoopApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "WhoopApiError";
  }
}

type Query = Record<string, string | number | undefined>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function whoopGet<T>(path: string, query: Query = {}): Promise<T | null> {
  const url = new URL(`${WHOOP.apiBase}${path}`);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));

  let token = await getWhoopAccessToken();
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
    if (res.ok) return (await res.json()) as T;
    if (res.status === 404) return null;
    if (res.status === 401 && attempt === 0) {
      token = await getWhoopAccessToken({ forceRefresh: true });
      continue;
    }
    if (res.status === 429 && attempt < 2) {
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      const waitMs = Number.isFinite(reset) && reset > 0 ? Math.min(reset * 1000, 5000) : 1500;
      await sleep(waitMs);
      continue;
    }
    if (res.status >= 500 && attempt < 1) {
      await sleep(500);
      continue;
    }
    const body = (await res.text()).slice(0, 200);
    const hint = res.status === 429 ? " (WHOOP rate limit: 100 req/min, 10,000/day)" : "";
    throw new WhoopApiError(res.status, `WHOOP API ${res.status} for ${path}${hint}: ${body}`);
  }
  throw new WhoopApiError(0, `WHOOP API request for ${path} failed after retries`);
}

export interface RangeQuery {
  /** ISO 8601 date-time, inclusive. */
  start?: string;
  /** ISO 8601 date-time, exclusive. */
  end?: string;
  /** Max records to return across pages. */
  maxRecords?: number;
  /** WHOOP next_token to resume from. */
  nextToken?: string;
}

/** Follows WHOOP pagination (25 records/page max) until exhausted or maxRecords reached. */
export async function listAll<T>(path: string, q: RangeQuery): Promise<{ records: T[]; nextToken: string | null }> {
  const max = q.maxRecords ?? 1000;
  const records: T[] = [];
  let nextToken: string | undefined = q.nextToken;
  do {
    const limit = Math.min(25, max - records.length);
    const page: Paginated<T> | null = await whoopGet<Paginated<T>>(path, { limit, start: q.start, end: q.end, nextToken });
    if (!page) break;
    records.push(...(page.records ?? []));
    nextToken = page.next_token || undefined;
  } while (nextToken && records.length < max);
  return { records, nextToken: nextToken ?? null };
}

export const whoop = {
  profile: () => whoopGet<UserBasicProfile>("/v2/user/profile/basic"),
  body: () => whoopGet<UserBodyMeasurement>("/v2/user/measurement/body"),
  cycles: (q: RangeQuery) => listAll<Cycle>("/v2/cycle", q),
  recoveries: (q: RangeQuery) => listAll<Recovery>("/v2/recovery", q),
  sleeps: (q: RangeQuery) => listAll<Sleep>("/v2/activity/sleep", q),
  workouts: (q: RangeQuery) => listAll<Workout>("/v2/activity/workout", q),
};
