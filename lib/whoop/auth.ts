import { baseUrl, config, WHOOP } from "../config";
import { nowSec } from "../crypto";
import { getStore, type WhoopTokenRecord } from "../store";

/** WHOOP OAuth 2.0 (authorization code + refresh token rotation). */

export class WhoopReauthRequired extends Error {
  constructor(reason: string) {
    super(`WHOOP authorisation required: ${reason}. The owner must visit ${baseUrl()}/whoop/connect to reconnect.`);
    this.name = "WhoopReauthRequired";
  }
}

export function whoopRedirectUri(): string {
  return `${baseUrl()}${WHOOP.callbackPath}`;
}

export function buildWhoopAuthorizeUrl(state: string): string {
  const u = new URL(WHOOP.authUrl);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", config.whoopClientId);
  u.searchParams.set("redirect_uri", whoopRedirectUri());
  u.searchParams.set("scope", WHOOP.scopes.join(" "));
  u.searchParams.set("state", state);
  return u.toString();
}

interface WhoopTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
  token_type?: string;
}

export class WhoopOAuthError extends Error {
  constructor(
    public status: number,
    public error: string,
    message: string,
  ) {
    super(message);
    this.name = "WhoopOAuthError";
  }
}

/** Remembers which client authentication method WHOOP accepted. */
let authMethod: "post" | "basic" = "post";

async function tokenRequest(params: Record<string, string>): Promise<WhoopTokenResponse> {
  try {
    return await tokenRequestWith(params, authMethod);
  } catch (err) {
    // Client authentication is checked before the grant, so the code/refresh token
    // is not consumed: retry once with the other method (WHOOP's docs show body params,
    // but its OAuth server may be configured for HTTP Basic).
    if (err instanceof WhoopOAuthError && err.error === "invalid_client") {
      const other = authMethod === "post" ? "basic" : "post";
      const res = await tokenRequestWith(params, other);
      authMethod = other;
      return res;
    }
    throw err;
  }
}

async function tokenRequestWith(params: Record<string, string>, method: "post" | "basic"): Promise<WhoopTokenResponse> {
  const id = config.whoopClientId;
  const secret = config.whoopClientSecret;
  const body = new URLSearchParams(method === "post" ? { ...params, client_id: id, client_secret: secret } : params);
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (method === "basic") headers.authorization = "Basic " + Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64");
  const res = await fetch(WHOOP.tokenUrl, { method: "POST", headers, body });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    const error = typeof json.error === "string" ? json.error : `http_${res.status}`;
    const desc = typeof json.error_description === "string" ? json.error_description : text.slice(0, 200);
    throw new WhoopOAuthError(res.status, error, `WHOOP token endpoint error (${res.status} ${error}): ${desc}`);
  }
  if (typeof json.access_token !== "string" || typeof json.expires_in !== "number") {
    throw new WhoopOAuthError(res.status, "invalid_response", "WHOOP token response missing access_token/expires_in");
  }
  return json as unknown as WhoopTokenResponse;
}

export async function exchangeWhoopCode(code: string): Promise<WhoopTokenResponse> {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: whoopRedirectUri() });
}

export async function refreshWhoopToken(refreshToken: string): Promise<WhoopTokenResponse> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken, scope: "offline" });
}

export function recordFromTokenResponse(
  t: WhoopTokenResponse,
  prev: Pick<WhoopTokenRecord, "refresh_token" | "whoop_user_id" | "connected_at"> | null,
): WhoopTokenRecord {
  const refresh = t.refresh_token ?? prev?.refresh_token;
  if (!refresh) throw new WhoopOAuthError(200, "no_refresh_token", "WHOOP did not return a refresh token (was the 'offline' scope granted?)");
  return {
    access_token: t.access_token,
    refresh_token: refresh,
    expires_at: nowSec() + t.expires_in,
    scope: t.scope ?? WHOOP.scopes.join(" "),
    whoop_user_id: prev?.whoop_user_id ?? null,
    connected_at: prev?.connected_at ?? new Date().toISOString(),
    refreshed_at: prev ? new Date().toISOString() : null,
  };
}

/** Refresh slightly before expiry to avoid using a token that expires mid-request. */
const EXPIRY_MARGIN_SEC = 120;

let memo: WhoopTokenRecord | null = null;
let inflight: Promise<WhoopTokenRecord> | null = null;

/** Test hook. */
export function resetTokenCache() {
  memo = null;
  inflight = null;
}

/**
 * Returns a valid WHOOP access token, refreshing (with rotation) when needed.
 * `forceRefresh` is used after WHOOP answers 401 for a token we thought valid
 * (e.g. another instance already rotated it).
 */
export async function getWhoopAccessToken(opts: { forceRefresh?: boolean } = {}): Promise<string> {
  if (!opts.forceRefresh && memo && memo.expires_at - EXPIRY_MARGIN_SEC > nowSec()) return memo.access_token;
  if (!inflight) {
    const staleToken = opts.forceRefresh ? memo?.access_token : undefined;
    inflight = ensureFresh(staleToken).finally(() => {
      inflight = null;
    });
  }
  const rec = await inflight;
  memo = rec;
  return rec.access_token;
}

async function ensureFresh(staleAccessToken?: string): Promise<WhoopTokenRecord> {
  const store = getStore();
  const current = await store.read();
  if (!current) throw new WhoopReauthRequired("WHOOP has not been connected yet");
  if (current.record.needs_reauth) throw new WhoopReauthRequired("the stored WHOOP refresh token was rejected");

  const { record, etag } = current;
  // Another instance may already have refreshed: use the stored token if it differs from the stale one.
  const stillValid = record.expires_at - EXPIRY_MARGIN_SEC > nowSec();
  if (stillValid && record.access_token !== staleAccessToken) return record;

  let t: WhoopTokenResponse;
  try {
    t = await refreshWhoopToken(record.refresh_token);
  } catch (err) {
    // Only invalid_grant means the refresh token itself is dead; invalid_client etc. are config errors.
    if (err instanceof WhoopOAuthError && err.error === "invalid_grant") {
      // Lost a race? If someone else rotated the token meanwhile, use theirs.
      const again = await store.read();
      if (again && again.record.refresh_token !== record.refresh_token && !again.record.needs_reauth) {
        return again.record;
      }
      await store.write({ ...record, needs_reauth: true }, etag);
      throw new WhoopReauthRequired(`refresh failed (${err.error})`);
    }
    throw err;
  }

  const next = recordFromTokenResponse(t, record);
  const w = await store.write(next, etag);
  if (!w.ok) {
    // Someone wrote in between. Our refresh succeeded at WHOOP, so our rotated
    // refresh token is the newest valid one: persist it unconditionally.
    await store.write(next);
  }
  return next;
}

/** Store a brand-new credential set from the OAuth callback. */
export async function saveInitialWhoopTokens(t: WhoopTokenResponse, whoopUserId: number | null): Promise<void> {
  const rec = recordFromTokenResponse(t, null);
  rec.whoop_user_id = whoopUserId;
  await getStore().write(rec);
  memo = rec;
}
