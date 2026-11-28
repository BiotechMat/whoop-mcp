import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "./config";

/**
 * Authenticated encryption (AES-256-GCM) of JSON payloads. Every sealed value
 * is bound to a "purpose" (used as AAD and in key derivation), so a token minted
 * for one purpose (e.g. an auth code) can never be replayed as another (e.g. an
 * access token).
 */

const keyCache = new Map<string, Buffer>();

function key(purpose: string): Buffer {
  const cacheKey = `${config.tokenVersion}:${purpose}`;
  let k = keyCache.get(cacheKey);
  if (!k) {
    // Provider token storage keys are independent of MCP_TOKEN_VERSION so bumping it
    // only revokes MCP client sessions, not the stored WHOOP / Withings credentials.
    const info = purpose === "whoop-store" || purpose === "withings-store" ? purpose : `${purpose}:v${config.tokenVersion}`;
    k = Buffer.from(hkdfSync("sha256", config.appSecret, "whoop-mcp", info, 32));
    keyCache.set(cacheKey, k);
  }
  return k;
}

export function seal(purpose: string, payload: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(purpose), iv);
  cipher.setAAD(Buffer.from(purpose));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString("base64url");
}

export function unseal<T = unknown>(purpose: string, token: string): T | null {
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ct = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key(purpose), iv);
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
    return JSON.parse(pt.toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function hmac(purpose: string, value: string): string {
  return createHmac("sha256", key(`hmac:${purpose}`)).update(value).digest("base64url");
}

/** Constant-time string comparison (hashes first so lengths never leak). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256base64url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
