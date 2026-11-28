import { BlobPreconditionFailedError, get, put } from "@vercel/blob";
import { seal, unseal } from "./crypto";

/**
 * Persistent storage for the single WHOOP credential record.
 *
 * Production: one private Vercel Blob object, AES-256-GCM encrypted with a key
 * derived from APP_SECRET. Writes use ETag preconditions so concurrent
 * refreshes from different function instances can't silently clobber each other.
 * Tests / local dev without a Blob token: in-memory store.
 */

export interface WhoopTokenRecord {
  access_token: string;
  refresh_token: string;
  /** Epoch seconds. */
  expires_at: number;
  scope: string;
  whoop_user_id: number | null;
  connected_at: string;
  refreshed_at: string | null;
  /** Set when WHOOP rejected the refresh token; owner must re-authorise. */
  needs_reauth?: boolean;
}

export interface StoredValue {
  record: WhoopTokenRecord;
  etag: string | null;
}

export interface TokenStore {
  read(): Promise<StoredValue | null>;
  /** If `etag` is given, the write only succeeds when the stored value still has that ETag. */
  write(record: WhoopTokenRecord, etag?: string | null): Promise<{ ok: true; etag: string | null } | { ok: false; conflict: true }>;
}

const PATHNAME = "whoop/tokens.enc";
const PURPOSE = "whoop-store";

class BlobStore implements TokenStore {
  async read(): Promise<StoredValue | null> {
    const res = await get(PATHNAME, { access: "private", useCache: false });
    if (!res || res.statusCode !== 200) return null;
    const text = await new Response(res.stream).text();
    const record = unseal<WhoopTokenRecord>(PURPOSE, text.trim());
    if (!record) throw new Error("Stored WHOOP credentials could not be decrypted (APP_SECRET changed?)");
    return { record, etag: res.blob.etag };
  }

  async write(record: WhoopTokenRecord, etag?: string | null) {
    try {
      const res = await put(PATHNAME, seal(PURPOSE, record), {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "text/plain",
        cacheControlMaxAge: 60,
        ...(etag ? { ifMatch: etag } : {}),
      });
      return { ok: true as const, etag: res.etag ?? null };
    } catch (err) {
      if (err instanceof BlobPreconditionFailedError) return { ok: false as const, conflict: true as const };
      throw err;
    }
  }
}

export class MemoryStore implements TokenStore {
  private value: { sealed: string; etag: string } | null = null;
  private n = 0;
  async read(): Promise<StoredValue | null> {
    if (!this.value) return null;
    const record = unseal<WhoopTokenRecord>(PURPOSE, this.value.sealed);
    return record ? { record, etag: this.value.etag } : null;
  }
  async write(record: WhoopTokenRecord, etag?: string | null) {
    if (etag && this.value && this.value.etag !== etag) return { ok: false as const, conflict: true as const };
    this.value = { sealed: seal(PURPOSE, record), etag: `"m${++this.n}"` };
    return { ok: true as const, etag: this.value.etag };
  }
  clear() {
    this.value = null;
  }
}

let store: TokenStore | null = null;

export function getStore(): TokenStore {
  if (!store) {
    const hasBlob = !!process.env.BLOB_READ_WRITE_TOKEN || !!process.env.BLOB_STORE_ID;
    if (!hasBlob && process.env.VERCEL) {
      throw new Error("No Vercel Blob store connected (BLOB_READ_WRITE_TOKEN missing)");
    }
    store = hasBlob ? new BlobStore() : new MemoryStore();
  }
  return store;
}

/** Test hook. */
export function setStore(s: TokenStore | null) {
  store = s;
}
