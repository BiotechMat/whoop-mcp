import { baseUrl, WITHINGS, withingsConfig } from "../config";
import { nowSec } from "../crypto";
import { getWithingsStore, type WithingsTokenRecord } from "./store";

/**
 * Withings OAuth 2.0 (authorization code + rotating refresh tokens).
 *
 * Differences from WHOOP that shape this file:
 * - The token endpoint is POST /v2/oauth2 with action=requesttoken, and it
 *   answers HTTP 200 with a non-zero `status` in the JSON on failure.
 * - Access tokens last 3 hours. Each refresh returns a NEW refresh token; the
 *   old one keeps working for a short grace period only, so the newest is
 *   always persisted.
 * - An authorization code is valid for 30 seconds, so the callback exchanges
 *   it before doing anything else.
 */

export class WithingsReauthRequired extends Error {
  constructor(reason: string) {
    super(`Withings authorisation required: ${reason}. The owner must visit ${baseUrl()}/withings/connect to reconnect.`);
    this.name = "WithingsReauthRequired";
  }
}

export class WithingsOAuthError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "WithingsOAuthError";
  }
}

export function withingsRedirectUri(): string {
  return `${baseUrl()}${WITHINGS.callbackPath}`;
}

export function buildWithingsAuthorizeUrl(state: string): string {
  const u = new URL(WITHINGS.authUrl);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", withingsConfig.clientId);
  u.searchParams.set("scope", WITHINGS.scopes.join(","));
  u.searchParams.set("redirect_uri", withingsRedirectUri());
  u.searchParams.set("state", state);
  return u.toString();
}

export interface WithingsTokenResponse {
  userid: string | number;
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope?: string;
  token_type?: string;
}

/** Withings "Authentication failed" status family: the credential itself is bad. */
export function isAuthFailureStatus(status: number): boolean {
  return (status >= 100 && status <= 102) || status === 200 || status === 401;
}

async function tokenRequest(params: Record<string, string>): Promise<WithingsTokenResponse> {
  const body = new URLSearchParams({ action: "requesttoken", client_id: withingsConfig.clientId, client_secret: withingsConfig.clientSecret, ...params });
  const res = await fetch(`${WITHINGS.apiBase}/v2/oauth2`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
  });
  const text = await res.text();
  let json: { status?: number; error?: string; body?: Partial<WithingsTokenResponse> } = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) throw new WithingsOAuthError(-res.status, `Withings token endpoint HTTP ${res.status}: ${text.slice(0, 200)}`);
  if (json.status !== 0) {
    const status = typeof json.status === "number" ? json.status : -1;
    throw new WithingsOAuthError(status, `Withings token endpoint error (status ${status}): ${typeof json.error === "string" ? json.error.slice(0, 200) : "no detail given"}`);
  }
  const b = json.body;
  if (!b || typeof b.access_token !== "string" || typeof b.refresh_token !== "string" || typeof b.expires_in !== "number") {
    throw new WithingsOAuthError(-1, "Withings token response missing access_token/refresh_token/expires_in");
  }
  return b as WithingsTokenResponse;
}

export async function exchangeWithingsCode(code: string): Promise<WithingsTokenResponse> {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: withingsRedirectUri() });
}

export async function refreshWithingsToken(refreshToken: string): Promise<WithingsTokenResponse> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
}

function recordFrom(t: WithingsTokenResponse, prev: WithingsTokenRecord | null): WithingsTokenRecord {
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: nowSec() + t.expires_in,
    scope: t.scope ?? prev?.scope ?? WITHINGS.scopes.join(","),
    withings_user_id: t.userid != null ? String(t.userid) : (prev?.withings_user_id ?? null),
    connected_at: prev?.connected_at ?? new Date().toISOString(),
    refreshed_at: prev ? new Date().toISOString() : null,
  };
}

const EXPIRY_MARGIN_SEC = 120;

let memo: WithingsTokenRecord | null = null;
let inflight: Promise<WithingsTokenRecord> | null = null;

/** Test hook. */
export function resetWithingsTokenCache() {
  memo = null;
  inflight = null;
}

/**
 * Returns a valid Withings access token, refreshing (with rotation) when
 * needed. `forceRefresh` is used after the API rejects a token we thought
 * valid, e.g. because another function instance already rotated it.
 */
export async function getWithingsAccessToken(opts: { forceRefresh?: boolean } = {}): Promise<string> {
  if (!opts.forceRefresh && memo && memo.expires_at - EXPIRY_MARGIN_SEC > nowSec()) return memo.access_token;
  if (!inflight) {
    const stale = opts.forceRefresh ? memo?.access_token : undefined;
    inflight = ensureFresh(stale).finally(() => {
      inflight = null;
    });
  }
  const rec = await inflight;
  memo = rec;
  return rec.access_token;
}

async function ensureFresh(staleAccessToken?: string): Promise<WithingsTokenRecord> {
  const store = getWithingsStore();
  const current = await store.read();
  if (!current) throw new WithingsReauthRequired("Withings has not been connected yet");
  if (current.record.needs_reauth) throw new WithingsReauthRequired("the stored Withings refresh token was rejected");

  const { record, etag } = current;
  // Another instance may already have refreshed: use the stored token if it differs from the stale one.
  const stillValid = record.expires_at - EXPIRY_MARGIN_SEC > nowSec();
  if (stillValid && record.access_token !== staleAccessToken) return record;

  let t: WithingsTokenResponse;
  try {
    t = await refreshWithingsToken(record.refresh_token);
  } catch (err) {
    if (err instanceof WithingsOAuthError && err.status > 0) {
      // Lost a race? If someone else rotated the token meanwhile, use theirs.
      const again = await store.read();
      if (again && again.record.refresh_token !== record.refresh_token && !again.record.needs_reauth) return again.record;
      // Only the authentication-failure family means the refresh token is dead.
      // Anything else (bad params, timeout, internal error) may be transient, so
      // the credential is kept and the error is reported as it is.
      if (isAuthFailureStatus(err.status)) {
        await store.write({ ...record, needs_reauth: true }, etag);
        throw new WithingsReauthRequired(`refresh failed (status ${err.status})`);
      }
      throw new WithingsOAuthError(err.status, `${err.message}. If this keeps happening, reconnect at ${baseUrl()}/withings/connect`);
    }
    throw err;
  }

  const next = recordFrom(t, record);
  const w = await store.write(next, etag);
  if (!w.ok) {
    // Someone wrote in between. Our refresh succeeded at Withings, so our rotated
    // refresh token is the newest valid one: persist it unconditionally.
    await store.write(next);
  }
  return next;
}

/** Store a brand-new credential set from the OAuth callback. */
export async function saveInitialWithingsTokens(t: WithingsTokenResponse): Promise<void> {
  const rec = recordFrom(t, null);
  await getWithingsStore().write(rec);
  memo = rec;
}
