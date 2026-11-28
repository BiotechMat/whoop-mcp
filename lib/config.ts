/**
 * Central configuration. All secrets come from environment variables;
 * nothing secret is ever returned to an MCP client.
 */

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

/** Public origin of this deployment, e.g. https://whoop-mcp.vercel.app (no trailing slash). */
export function baseUrl(): string {
  const explicit = process.env.PUBLIC_BASE_URL;
  if (explicit) return explicit.replace(/\/+$/, "");
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (prod) return `https://${prod}`;
  return "http://localhost:3000";
}

/** Canonical MCP resource identifier (RFC 8707 audience for our access tokens). */
export function mcpResourceUrl(): string {
  return `${baseUrl()}/api/mcp`;
}

export const config = {
  get whoopClientId() {
    return required("WHOOP_CLIENT_ID");
  },
  get whoopClientSecret() {
    return required("WHOOP_CLIENT_SECRET");
  },
  /** Passphrase the owner types when connecting WHOOP or authorising an MCP client. */
  get ownerPassword() {
    return required("OWNER_PASSWORD");
  },
  /** Master secret (>= 32 chars) used to derive encryption keys. */
  get appSecret() {
    const s = required("APP_SECRET");
    if (s.length < 32) throw new Error("APP_SECRET must be at least 32 characters");
    return s;
  },
  /** Bump to invalidate every MCP access/refresh token already issued. */
  get tokenVersion() {
    return process.env.MCP_TOKEN_VERSION || "1";
  },
};

export const WHOOP = {
  authUrl: "https://api.prod.whoop.com/oauth/oauth2/auth",
  tokenUrl: "https://api.prod.whoop.com/oauth/oauth2/token",
  apiBase: "https://api.prod.whoop.com/developer",
  scopes: [
    "offline",
    "read:profile",
    "read:body_measurement",
    "read:cycles",
    "read:recovery",
    "read:sleep",
    "read:workout",
  ],
  callbackPath: "/whoop/callback",
};

export const MCP_SCOPE = "whoop:read";

/**
 * Withings public health data API (OAuth 2.0 web flow). Optional: with
 * WITHINGS_CLIENT_ID unset the withings_* tools are not registered.
 */
export const WITHINGS = {
  authUrl: "https://account.withings.com/oauth2_user/authorize2",
  apiBase: "https://wbsapi.withings.net",
  /** Comma-separated on the wire. metrics = body/heart measures, activity = steps, workouts, sleep. */
  scopes: ["user.info", "user.metrics", "user.activity"],
  callbackPath: "/withings/callback",
};

export function withingsConfigured(): boolean {
  return !!process.env.WITHINGS_CLIENT_ID?.trim() && !!process.env.WITHINGS_CLIENT_SECRET?.trim();
}

export const withingsConfig = {
  get clientId() {
    return required("WITHINGS_CLIENT_ID");
  },
  get clientSecret() {
    return required("WITHINGS_CLIENT_SECRET");
  },
};
