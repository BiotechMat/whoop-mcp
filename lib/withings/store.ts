import { BlobPreconditionFailedError, get, put } from "@vercel/blob";
import { seal, unseal } from "../crypto";

/**
 * Persistent storage for the single Withings credential record. Same design
 * as the WHOOP store (lib/store.ts): one private, AES-256-GCM encrypted Vercel
 * Blob with ETag-conditional writes, or memory in tests and local dev. Kept as
 * its own object so connecting or losing one provider never touches the other.
 */

export interface WithingsTokenRecord {
  access_token: string;
  refresh_token: string;
  /** Epoch seconds. */
  expires_at: number;
  scope: string;
  withings_user_id: string | null;
  connected_at: string;
  refreshed_at: string | null;
  /** Set when Withings rejected the refresh token; owner must re-authorise. */
  needs_reauth?: boolean;
}

export interface WithingsStoredValue {
  record: WithingsTokenRecord;
  etag: string | null;
}

export interface WithingsTokenStore {
  read(): Promise<WithingsStoredValue | null>;
  write(record: WithingsTokenRecord, etag?: string | null): Promise<{ ok: true; etag: string | null } | { ok: false; conflict: true }>;
}

const PATHNAME = "withings/tokens.enc";
const PURPOSE = "withings-store";

class BlobStore implements WithingsTokenStore {
  async read(): Promise<WithingsStoredValue | null> {
    const res = await get(PATHNAME, { access: "private", useCache: false });
    if (!res || res.statusCode !== 200) return null;
    const text = await new Response(res.stream).text();
    const record = unseal<WithingsTokenRecord>(PURPOSE, text.trim());
    if (!record) throw new Error("Stored Withings credentials could not be decrypted (APP_SECRET changed?)");
    return { record, etag: res.blob.etag };
  }

  async write(record: WithingsTokenRecord, etag?: string | null) {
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

export class WithingsMemoryStore implements WithingsTokenStore {
  private value: { sealed: string; etag: string } | null = null;
  private n = 0;
  async read(): Promise<WithingsStoredValue | null> {
    if (!this.value) return null;
    const record = unseal<WithingsTokenRecord>(PURPOSE, this.value.sealed);
    return record ? { record, etag: this.value.etag } : null;
  }
  async write(record: WithingsTokenRecord, etag?: string | null) {
    if (etag && this.value && this.value.etag !== etag) return { ok: false as const, conflict: true as const };
    this.value = { sealed: seal(PURPOSE, record), etag: `"w${++this.n}"` };
    return { ok: true as const, etag: this.value.etag };
  }
}

let store: WithingsTokenStore | null = null;

export function getWithingsStore(): WithingsTokenStore {
  if (!store) {
    const hasBlob = !!process.env.BLOB_READ_WRITE_TOKEN || !!process.env.BLOB_STORE_ID;
    if (!hasBlob && process.env.VERCEL) throw new Error("No Vercel Blob store connected (BLOB_READ_WRITE_TOKEN missing)");
    store = hasBlob ? new BlobStore() : new WithingsMemoryStore();
  }
  return store;
}

/** Test hook. */
export function setWithingsStore(s: WithingsTokenStore | null) {
  store = s;
}
