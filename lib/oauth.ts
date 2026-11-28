import type { AuthInfo } from "@modelcontextprotocol/server";
import { baseUrl, config, MCP_SCOPE, mcpResourceUrl } from "./config";
import { hmac, nowSec, randomToken, safeEqual, seal, sha256base64url, unseal } from "./crypto";

/**
 * Minimal single-user OAuth 2.1 authorization server for MCP clients.
 *
 * - Stateless: client registrations, auth codes, access and refresh tokens are all
 *   AES-GCM sealed blobs bound to a purpose, so no database is needed.
 * - Supports Dynamic Client Registration (RFC 7591) and Client ID Metadata Documents.
 * - Authorisation requires the owner passphrase (OWNER_PASSWORD).
 * - PKCE S256 is mandatory; tokens are audience-bound to this server's /api/mcp (RFC 8707).
 * - These tokens are unrelated to WHOOP tokens, which never leave the server.
 */

export const ACCESS_TTL = 3600; // 1 hour
export const REFRESH_TTL = 180 * 86400; // 180 days, rotated on every use
const CODE_TTL = 300;
const REQUEST_TTL = 900;

/** Redirect hosts we accept for MCP clients. Override/extend with MCP_ALLOWED_REDIRECT_HOSTS (comma-separated). */
function allowedRedirectHosts(): string[] {
  const extra = (process.env.MCP_ALLOWED_REDIRECT_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return ["chatgpt.com", "chat.openai.com", "claude.ai", "claude.com", ...extra];
}

/** CIMD documents are only fetched from these hosts (prevents SSRF). */
function allowedCimdHosts(): string[] {
  return ["chatgpt.com", "claude.ai", "claude.com", ...(process.env.MCP_ALLOWED_CIMD_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean)];
}

export function isAllowedRedirectUri(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  // Loopback redirects (MCP Inspector, Claude Code, Claude Desktop local flows).
  if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")) return true;
  if (u.protocol !== "https:") return false;
  return allowedRedirectHosts().some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Exact match, except loopback redirects may use any port (RFC 8252 §7.3, native apps). */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return (
      a.protocol === "http:" &&
      b.protocol === "http:" &&
      LOOPBACK.has(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

export function authServerMetadata() {
  const base = baseUrl();
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [MCP_SCOPE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${base}/`,
  };
}

// ---------- Clients ----------

export interface ClientInfo {
  client_id: string;
  redirect_uris: string[];
  client_name?: string;
  kind: "dcr" | "cimd";
}

interface DcrPayload {
  r: string[];
  n?: string;
  iat: number;
}

const DCR_PREFIX = "dcr_";

export class OAuthError extends Error {
  constructor(
    public error: string,
    public description: string,
    public status = 400,
  ) {
    super(description);
  }
  toResponse(): Response {
    return Response.json({ error: this.error, error_description: this.description }, { status: this.status, headers: { "cache-control": "no-store" } });
  }
}

export function registerClient(body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>;
  const redirectUris = b.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.some((u) => typeof u !== "string")) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a non-empty array of strings");
  }
  const bad = (redirectUris as string[]).filter((u) => !isAllowedRedirectUri(u));
  if (bad.length) throw new OAuthError("invalid_redirect_uri", `redirect_uri not allowed for this private server: ${bad.join(", ")}`);
  const grantTypes = Array.isArray(b.grant_types) ? (b.grant_types as string[]) : ["authorization_code", "refresh_token"];
  const name = typeof b.client_name === "string" ? b.client_name.slice(0, 100) : undefined;
  const authMethod =
    typeof b.token_endpoint_auth_method === "string" && ["none", "client_secret_post", "client_secret_basic"].includes(b.token_endpoint_auth_method)
      ? b.token_endpoint_auth_method
      : "none";
  const payload: DcrPayload = { r: redirectUris as string[], n: name, iat: nowSec() };
  const clientId = DCR_PREFIX + seal("client", payload);
  const res: Record<string, unknown> = {
    client_id: clientId,
    client_id_issued_at: payload.iat,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: ["code"],
    token_endpoint_auth_method: authMethod,
    ...(name ? { client_name: name } : {}),
  };
  if (authMethod !== "none") {
    res.client_secret = clientSecretFor(clientId);
    res.client_secret_expires_at = 0;
  }
  return res;
}

function clientSecretFor(clientId: string): string {
  return hmac("client-secret", clientId);
}

const cimdCache = new Map<string, { info: ClientInfo; exp: number }>();

export async function resolveClient(clientId: string): Promise<ClientInfo> {
  if (clientId.startsWith(DCR_PREFIX)) {
    const p = unseal<DcrPayload>("client", clientId.slice(DCR_PREFIX.length));
    if (!p) throw new OAuthError("invalid_client", "Unknown client_id");
    return { client_id: clientId, redirect_uris: p.r, client_name: p.n, kind: "dcr" };
  }
  if (clientId.startsWith("https://")) return resolveCimd(clientId);
  throw new OAuthError("invalid_client", "Unknown client_id");
}

async function resolveCimd(clientId: string): Promise<ClientInfo> {
  const cached = cimdCache.get(clientId);
  if (cached && cached.exp > Date.now()) return cached.info;
  const u = new URL(clientId);
  if (!allowedCimdHosts().some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))) {
    throw new OAuthError("invalid_client", `Client metadata host not allowed: ${u.hostname}`);
  }
  const res = await fetch(clientId, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new OAuthError("invalid_client", `Could not fetch client metadata (${res.status})`);
  const text = await res.text();
  if (text.length > 20_000) throw new OAuthError("invalid_client", "Client metadata too large");
  const doc = JSON.parse(text) as Record<string, unknown>;
  if (doc.client_id !== clientId) throw new OAuthError("invalid_client", "client_id in metadata document does not match");
  const redirectUris = Array.isArray(doc.redirect_uris) ? (doc.redirect_uris as string[]).filter((x) => typeof x === "string") : [];
  const info: ClientInfo = { client_id: clientId, redirect_uris: redirectUris, client_name: typeof doc.client_name === "string" ? doc.client_name : undefined, kind: "cimd" };
  cimdCache.set(clientId, { info, exp: Date.now() + 10 * 60_000 });
  return info;
}

// ---------- Authorization ----------

export interface AuthRequest {
  client_id: string;
  client_name?: string;
  redirect_uri: string;
  state?: string;
  code_challenge: string;
  scope: string;
  resource: string;
  exp: number;
}

function normalizeResource(r: string | null | undefined): string {
  const canonical = mcpResourceUrl();
  if (!r) return canonical;
  const trimmed = r.replace(/\/+$/, "");
  // Accept the MCP endpoint itself or the bare origin as identifiers for this server.
  if (trimmed === canonical || trimmed === baseUrl()) return canonical;
  throw new OAuthError("invalid_target", `Unknown resource: ${r}`);
}

/** Validate an incoming /authorize request. Errors before redirect_uri is validated must not redirect. */
export async function validateAuthorizeRequest(params: URLSearchParams): Promise<AuthRequest> {
  const clientId = params.get("client_id");
  if (!clientId) throw new OAuthError("invalid_request", "client_id is required");
  const client = await resolveClient(clientId);
  const redirectUri = params.get("redirect_uri") ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : null);
  if (!redirectUri || !client.redirect_uris.some((r) => redirectUriMatches(r, redirectUri))) {
    console.warn("[oauth] redirect_uri mismatch", { requested: redirectUri, registered: client.redirect_uris, kind: client.kind });
    throw new OAuthError("invalid_request", "redirect_uri does not match the registered client");
  }
  if (!isAllowedRedirectUri(redirectUri)) throw new OAuthError("invalid_request", "redirect_uri not allowed for this private server");
  if (params.get("response_type") !== "code") throw new OAuthError("unsupported_response_type", "response_type must be code");
  const challenge = params.get("code_challenge");
  if (!challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) throw new OAuthError("invalid_request", "PKCE code_challenge is required");
  if ((params.get("code_challenge_method") ?? "plain") !== "S256") throw new OAuthError("invalid_request", "code_challenge_method must be S256");
  const resource = normalizeResource(params.get("resource"));
  return {
    client_id: clientId,
    client_name: client.client_name,
    redirect_uri: redirectUri,
    state: params.get("state") ?? undefined,
    code_challenge: challenge,
    scope: MCP_SCOPE,
    resource,
    exp: nowSec() + REQUEST_TTL,
  };
}

export function sealAuthRequest(r: AuthRequest): string {
  return seal("authreq", r);
}

export function openAuthRequest(token: string): AuthRequest | null {
  const r = unseal<AuthRequest>("authreq", token);
  return r && r.exp > nowSec() ? r : null;
}

export function checkOwnerPassword(input: string): boolean {
  return safeEqual(input, config.ownerPassword);
}

function redirectWith(r: AuthRequest, params: Record<string, string>): string {
  const u = new URL(r.redirect_uri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (r.state) u.searchParams.set("state", r.state);
  u.searchParams.set("iss", baseUrl());
  return u.toString();
}

interface CodePayload {
  c: string; // client_id
  r: string; // redirect_uri
  cc: string; // code_challenge
  res: string;
  s: string;
  exp: number;
  j: string;
}

export function issueCodeRedirect(r: AuthRequest): string {
  const code = seal("code", { c: r.client_id, r: r.redirect_uri, cc: r.code_challenge, res: r.resource, s: r.scope, exp: nowSec() + CODE_TTL, j: randomToken(9) } satisfies CodePayload);
  return redirectWith(r, { code });
}

export function denyRedirect(r: AuthRequest): string {
  return redirectWith(r, { error: "access_denied", error_description: "The owner denied access" });
}

// ---------- Tokens ----------

interface AccessPayload {
  t: "at";
  c: string;
  aud: string;
  s: string;
  exp: number;
}
interface RefreshPayload {
  t: "rt";
  c: string;
  aud: string;
  s: string;
  exp: number;
}

const usedCodes = new Map<string, number>(); // best-effort single-use within an instance

function issueTokens(clientId: string, resource: string, scope: string) {
  const now = nowSec();
  const access = "wat_" + seal("access", { t: "at", c: clientId, aud: resource, s: scope, exp: now + ACCESS_TTL } satisfies AccessPayload);
  const refresh = "wrt_" + seal("refresh", { t: "rt", c: clientId, aud: resource, s: scope, exp: now + REFRESH_TTL } satisfies RefreshPayload);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope };
}

function clientCredentials(req: Request, form: URLSearchParams): { id: string | null; secret: string | null } {
  const auth = req.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("basic ")) {
    const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
    const i = decoded.indexOf(":");
    if (i > 0) return { id: decodeURIComponent(decoded.slice(0, i)), secret: decodeURIComponent(decoded.slice(i + 1)) };
  }
  return { id: form.get("client_id"), secret: form.get("client_secret") };
}

export async function handleTokenRequest(req: Request): Promise<Response> {
  try {
    const ct = req.headers.get("content-type") ?? "";
    const form = ct.includes("application/json") ? new URLSearchParams((await req.json()) as Record<string, string>) : new URLSearchParams(await req.text());
    const { id: clientId, secret } = clientCredentials(req, form);
    if (!clientId) throw new OAuthError("invalid_client", "client_id is required", 401);
    await resolveClient(clientId);
    if (secret != null && clientId.startsWith(DCR_PREFIX) && !safeEqual(secret, clientSecretFor(clientId))) {
      throw new OAuthError("invalid_client", "Invalid client secret", 401);
    }
    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      const code = unseal<CodePayload>("code", form.get("code") ?? "");
      if (!code || code.exp < nowSec()) throw new OAuthError("invalid_grant", "Authorization code is invalid or expired");
      if (code.c !== clientId) throw new OAuthError("invalid_grant", "Code was issued to another client");
      const redirectUri = form.get("redirect_uri");
      if (redirectUri && redirectUri !== code.r) throw new OAuthError("invalid_grant", "redirect_uri mismatch");
      const verifier = form.get("code_verifier");
      if (!verifier || sha256base64url(verifier) !== code.cc) throw new OAuthError("invalid_grant", "PKCE verification failed");
      const resource = form.get("resource") ? normalizeResource(form.get("resource")) : code.res;
      if (resource !== code.res) throw new OAuthError("invalid_target", "resource does not match the authorization request");
      if (usedCodes.has(code.j)) throw new OAuthError("invalid_grant", "Authorization code already used");
      usedCodes.set(code.j, code.exp);
      for (const [k, exp] of usedCodes) if (exp < nowSec()) usedCodes.delete(k);
      return Response.json(issueTokens(clientId, code.res, code.s), { headers: { "cache-control": "no-store" } });
    }
    if (grant === "refresh_token") {
      const raw = form.get("refresh_token") ?? "";
      const rt = raw.startsWith("wrt_") ? unseal<RefreshPayload>("refresh", raw.slice(4)) : null;
      if (!rt || rt.t !== "rt" || rt.exp < nowSec()) throw new OAuthError("invalid_grant", "Refresh token is invalid or expired");
      if (rt.c !== clientId) throw new OAuthError("invalid_grant", "Refresh token was issued to another client");
      if (rt.aud !== mcpResourceUrl()) throw new OAuthError("invalid_grant", "Refresh token audience mismatch");
      return Response.json(issueTokens(clientId, rt.aud, rt.s), { headers: { "cache-control": "no-store" } });
    }
    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  } catch (err) {
    if (err instanceof OAuthError) return err.toResponse();
    console.error("[oauth] token error", err);
    return new OAuthError("server_error", "Unexpected error", 500).toResponse();
  }
}

/** verifyToken callback for mcp-handler's withMcpAuth. */
export function verifyAccessToken(_req: Request, bearer?: string): AuthInfo | undefined {
  if (!bearer) return undefined;
  // Optional long-lived personal token for clients that only support a static bearer header.
  const pat = process.env.MCP_PERSONAL_TOKEN?.trim();
  if (pat && pat.length >= 32 && bearer.startsWith("wpat_") && safeEqual(bearer, pat)) {
    return { token: bearer, clientId: "personal-token", scopes: [MCP_SCOPE], resource: new URL(mcpResourceUrl()) };
  }
  if (!bearer.startsWith("wat_")) return undefined;
  const at = unseal<AccessPayload>("access", bearer.slice(4));
  if (!at || at.t !== "at" || at.exp < nowSec()) return undefined;
  if (at.aud !== mcpResourceUrl()) return undefined;
  return { token: bearer, clientId: at.c, scopes: at.s.split(" "), expiresAt: at.exp, resource: new URL(at.aud) };
}
