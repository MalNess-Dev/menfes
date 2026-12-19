import crypto from "crypto";

interface TempMediaEntry {
  buffer: Buffer;
  expiresAt: number;
}

const tempMediaStore = new Map<string, TempMediaEntry>();
const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes

function pruneExpiredMedia() {
  const now = Date.now();
  for (const [token, entry] of tempMediaStore.entries()) {
    if (entry.expiresAt <= now) {
      tempMediaStore.delete(token);
    }
  }
}

/**
 * Returns the public HTTPS base URL for serving temporary media to Instagram Graph API.
 * On Render Web Services, RENDER_EXTERNAL_URL is injected automatically.
 */
export function getPublicBaseUrl(): string {
  const raw =
    process.env.PUBLIC_BASE_URL?.trim() ||
    process.env.RENDER_EXTERNAL_URL?.trim() ||
    "";
  return raw.replace(/\/+$/, "");
}

/**
 * Stores a JPEG buffer temporarily in memory and returns its public URL & token.
 */
export function registerTempMedia(
  buffer: Buffer,
  ttlMs = DEFAULT_TTL_MS
): { token: string; url: string } {
  pruneExpiredMedia();
  const baseUrl = getPublicBaseUrl();
  if (!baseUrl) {
    throw new Error(
      "PUBLIC_BASE_URL (atau RENDER_EXTERNAL_URL) belum disetel. Instagram Graph API membutuhkan URL publik HTTPS untuk mengambil gambar."
    );
  }
  const token = crypto.randomBytes(16).toString("hex");
  tempMediaStore.set(token, {
    buffer,
    expiresAt: Date.now() + ttlMs,
  });
  return {
    token,
    url: `${baseUrl}/media/${token}.jpg`,
  };
}

export function getTempMedia(token: string): Buffer | null {
  pruneExpiredMedia();
  const entry = tempMediaStore.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    tempMediaStore.delete(token);
    return null;
  }
  return entry.buffer;
}

export function unregisterTempMedia(tokens: string[]) {
  for (const token of tokens) {
    tempMediaStore.delete(token);
  }
}

export function clearAllTempMedia() {
  tempMediaStore.clear();
}
