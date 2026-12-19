import type { IgApiClient } from "instagram-private-api";
import { eq } from "drizzle-orm";
import { db, toSqliteDateTime, withDbTimeout } from "./db";
import { igSessions } from "./schema";
import sharp from "sharp";
import { getPublicBaseUrl, registerTempMedia, unregisterTempMedia } from "./mediaHost";

const GRAPH_API_BASE = "https://graph.facebook.com/v27.0";

export class IgCheckpointError extends Error {
  constructor(message = "Instagram checkpoint required.") {
    super(message);
    this.name = "IgCheckpointError";
  }
}

export class IgLoginRequiredError extends Error {
  constructor(message = "Instagram login required.") {
    super(message);
    this.name = "IgLoginRequiredError";
  }
}

export function isGraphConfigured(): boolean {
  return Boolean(
    process.env.IG_GRAPH_USER_ID?.trim() &&
      process.env.IG_GRAPH_ACCESS_TOKEN?.trim() &&
      getPublicBaseUrl()
  );
}

interface GraphErrorPayload {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
  };
}

function throwIfGraphError(data: GraphErrorPayload, context: string) {
  if (!data.error) return;
  const code = data.error.code;
  const msg = data.error.message || JSON.stringify(data.error);
  if (code === 190) {
    const err = new Error(`Instagram Graph API token tidak valid/kadaluarsa (${msg}) saat ${context}.`);
    err.name = "IgLoginRequiredError";
    throw err;
  }
  if (code === 4 || code === 17 || code === 32 || code === 368) {
    throw new IgFeedbackRequiredError(`Instagram Graph API rate limit/pembatasan (${msg}) saat ${context}.`);
  }
  throw new Error(`Graph API ${context} gagal (code=${code ?? "?"}): ${msg}`);
}

async function graphRequest<T>(
  method: "GET" | "POST",
  endpoint: string,
  params: Record<string, string>
): Promise<T> {
  const url =
    method === "GET"
      ? `${GRAPH_API_BASE}${endpoint}?${new URLSearchParams(params).toString()}`
      : `${GRAPH_API_BASE}${endpoint}`;

  const res = await fetchWithTimeout(
    url,
    method === "GET"
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(params).toString(),
        }
  );

  const data = (await res.json()) as T & GraphErrorPayload;
  throwIfGraphError(data, endpoint);
  return data;
}

async function waitForGraphContainer(containerId: string, accessToken: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const status = await graphRequest<{ status_code?: string; status?: string }>(
      "GET",
      `/${containerId}`,
      {
        fields: "status_code,status",
        access_token: accessToken,
      }
    );
    if (status.status_code === "FINISHED" || status.status_code === "PUBLISHED") {
      return;
    }
    if (status.status_code === "ERROR" || status.status_code === "EXPIRED") {
      throw new Error(
        `Graph API media container ${containerId} gagal (${status.status_code}): ${status.status || "-"}`
      );
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Graph API timeout menunggu container ${containerId} siap.`);
}

async function getGraphMediaShortcode(mediaId: string, accessToken: string): Promise<string | undefined> {
  try {
    const res = await graphRequest<{ shortcode?: string }>("GET", `/${mediaId}`, {
      fields: "shortcode",
      access_token: accessToken,
    });
    return res.shortcode;
  } catch {
    return undefined;
  }
}

export class IgFeedbackRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IgFeedbackRequiredError";
  }
}

const WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function buildWebApiHeaders(
  auth: { cookieHeader: string; csrfToken: string },
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    "User-Agent": WEB_USER_AGENT,
    Accept: "*/*",
    Cookie: auth.cookieHeader,
    "X-CSRFToken": auth.csrfToken,
    "X-IG-App-ID": "936619743392459",
    "X-ASBD-ID": "129477",
    "X-Instagram-AJAX": "1",
    "X-Requested-With": "XMLHttpRequest",
    Origin: "https://www.instagram.com",
    Referer: "https://www.instagram.com/",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    ...extra,
  };
}

function assertWebUploadSuccess(
  configData: WebUploadResult & { spam?: boolean; feedback_message?: string },
  context: string
): asserts configData is WebUploadResult & { media: NonNullable<WebUploadResult["media"]> } {
  if (configData.status === "ok" && configData.media) return;

  if (configData.message?.includes("checkpoint_required")) {
    const checkpointErr = new Error("Instagram checkpoint_required terdeteksi.");
    checkpointErr.name = "IgCheckpointError";
    throw checkpointErr;
  }
  if (configData.message?.includes("login_required")) {
    const loginErr = new Error("Instagram session expired (login_required).");
    loginErr.name = "IgLoginRequiredError";
    throw loginErr;
  }
  if (configData.message?.includes("feedback_required") || configData.spam) {
    throw new IgFeedbackRequiredError(
      `Instagram sementara membatasi aksi (feedback_required): ${configData.feedback_message || configData.message || "Try Again Later"}`
    );
  }
  throw new Error(`${context} gagal: ${configData.message || JSON.stringify(configData).slice(0, 500)}`);
}

interface WebUploadResult {
  status: string;
  media?: {
    id: string;
    code: string;
  };
  message?: string;
}

const EXTERNAL_REQUEST_TIMEOUT_MS = 30_000;

async function fetchWithTimeout(input: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXTERNAL_REQUEST_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

let cachedIgClient: IgApiClient | null = null;

async function getAuthenticatedClient(): Promise<IgApiClient> {
  if (cachedIgClient) return cachedIgClient;
  const username = process.env.IG_USERNAME?.trim();
  const password = process.env.IG_PASSWORD?.trim();
  if (!username || !password) {
    throw new Error("Kredensial Instagram tidak ditemukan. Harap isi IG_GRAPH_* atau IG_USERNAME & IG_PASSWORD atau IG_SESSIONID di file .env.");
  }
  const { IgApiClient } = await import("instagram-private-api");
  const ig = new IgApiClient();
  ig.state.generateDevice(username);
  let savedSession: typeof igSessions.$inferSelect | undefined;
  try {
    [savedSession] = await withDbTimeout(db.select().from(igSessions).where(eq(igSessions.id, 1)));
  } catch (error) {
    throw new Error(`Gagal membaca sesi Instagram dari database: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    if (savedSession?.sessionData) {
      await ig.state.deserialize(JSON.parse(savedSession.sessionData));
      await ig.user.info(ig.state.cookieUserId);
      console.log("[Instagram API] Berhasil memulihkan sesi tersimpan untuk @" + username);
      cachedIgClient = ig;
      return ig;
    }
  } catch {
    console.log("[Instagram API] Sesi tersimpan kadaluarsa atau tidak valid. Melakukan login baru...");
  }
  console.log(`[Instagram API] Melakukan login ke akun Instagram: @${username}...`);
  try {
    await ig.account.login(username, password);
    console.log(`[Instagram API] Login berhasil sebagai @${username}`);
    const serialized = await ig.state.serialize();
    delete (serialized as Record<string, unknown>).constants;
    const now = toSqliteDateTime();
    await withDbTimeout(db
      .insert(igSessions)
      .values({ id: 1, sessionData: JSON.stringify(serialized), updatedAt: now })
      .onConflictDoUpdate({
        target: igSessions.id,
        set: { sessionData: JSON.stringify(serialized), updatedAt: now },
      }));
    cachedIgClient = ig;
    return ig;
  } catch (err: unknown) {
    const error = err as Error;
    if (error.message?.includes("checkpoint_required") || (error as unknown as Record<string, unknown>).name === "IgCheckpointError") {
      const checkpointErr = new Error("Akun Instagram terkena checkpoint / verifikasi keamanan.");
      checkpointErr.name = "IgCheckpointError";
      throw checkpointErr;
    }
    throw error;
  }
}

async function getWebAuthContext(): Promise<{ cookieHeader: string; csrfToken: string; userId: string }> {
  const sid = process.env.IG_SESSIONID?.trim() || "";
  if (!sid) throw new Error("IG_SESSIONID tidak ditemukan di file .env.");
  const userId = sid.split("%3A")[0].split(":")[0];

  // Fetch homepage WITH sessionid so Instagram returns CSRF token for the authenticated session.
  // redirect: "manual" prevents infinite 302 redirect loop (TypeError: fetch failed) when session is expired.
  const homeRes = await fetchWithTimeout("https://www.instagram.com/", {
    redirect: "manual",
    headers: {
      "User-Agent": WEB_USER_AGENT,
      Cookie: `sessionid=${sid}; ds_user_id=${userId}`,
    },
  });

  const cookies = homeRes.headers.getSetCookie();
  const isDeleted = cookies.some((c) => c.includes("sessionid=deleted"));
  const location = homeRes.headers.get("location") || "";

  if (isDeleted || location.includes("accounts/login") || location.includes("challenge")) {
    const loginErr = new Error(
      "IG_SESSIONID di file .env sudah kadaluarsa (Instagram menghapus cookie: sessionid=deleted). Silakan buka https://www.instagram.com di browser, login kembali, salin nilai cookie sessionid yang baru, lalu masukkan ke file .env."
    );
    loginErr.name = "IgLoginRequiredError";
    throw loginErr;
  }

  const csrf = cookies.find((c) => c.startsWith("csrftoken="))?.split(";")[0]?.split("=")[1] || "";

  // If IG didn't rotate the CSRF via Set-Cookie, parse it from the page's meta tag
  let resolvedCsrf = csrf;
  if (!resolvedCsrf) {
    const html = await homeRes.text().catch(() => "");
    const match = html.match(/"csrf_token"\s*:\s*"([^"]+)"/);
    resolvedCsrf = match?.[1] || "missing";
  }

  const cookieHeader = `sessionid=${sid}; ds_user_id=${userId}; csrftoken=${resolvedCsrf}`;
  console.log(`[Instagram Web] Auth context: userId=${userId}, csrf=${resolvedCsrf.slice(0, 8)}...`);
  return { cookieHeader, csrfToken: resolvedCsrf, userId };
}

async function parseIgWebJsonResponse<T>(res: Response, context: string): Promise<T> {
  const location = res.headers.get("location") || "";
  const finalUrl = res.url || "";
  const redirectTarget = `${location} ${finalUrl}`.toLowerCase();

  if (redirectTarget.includes("challenge") || redirectTarget.includes("checkpoint")) {
    const checkpointErr = new Error(
      `Instagram meminta verifikasi keamanan (challenge/checkpoint) saat ${context}.`
    );
    checkpointErr.name = "IgCheckpointError";
    throw checkpointErr;
  }

  if (redirectTarget.includes("accounts/login")) {
    const loginErr = new Error(
      `IG_SESSIONID di file .env sudah kadaluarsa atau tidak valid (redirect ke login saat ${context}). Silakan login ulang di browser dan perbarui IG_SESSIONID.`
    );
    loginErr.name = "IgLoginRequiredError";
    throw loginErr;
  }

  const rawText = await res.text();
  try {
    return JSON.parse(rawText) as T;
  } catch {
    const titleMatch = rawText.match(/<title[^>]*>([^<]+)<\/title>/i);
    const pageTitle = titleMatch?.[1]?.trim() || "";
    const lowerTitle = pageTitle.toLowerCase();
    const isShortNonSpa = rawText.length < 20_000;
    const lowerShort = isShortNonSpa ? rawText.toLowerCase() : "";

    if (
      lowerTitle.includes("challenge") ||
      lowerTitle.includes("checkpoint") ||
      lowerShort.includes("checkpoint_required") ||
      lowerShort.includes("challenge_required")
    ) {
      const checkpointErr = new Error(
        `Instagram meminta verifikasi keamanan (HTTP ${res.status}, title="${pageTitle}") saat ${context}.`
      );
      checkpointErr.name = "IgCheckpointError";
      throw checkpointErr;
    }
    if (
      res.status === 401 ||
      res.status === 403 ||
      lowerTitle.includes("login") ||
      lowerShort.includes("accounts/login")
    ) {
      const loginErr = new Error(
        `Instagram sesi tidak valid / login diperlukan (HTTP ${res.status}, title="${pageTitle}") saat ${context}.`
      );
      loginErr.name = "IgLoginRequiredError";
      throw loginErr;
    }
    const snippet = rawText
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 150);
    throw new Error(
      `${context} gagal (HTTP ${res.status}, title="${pageTitle || "-"}"): respons bukan JSON (${snippet || "empty"})`
    );
  }
}

async function uploadPhotoToWeb(
  buffer: Buffer,
  authContext: { cookieHeader: string; csrfToken: string },
  isSidecar = false
): Promise<{ uploadId: string; name: string; width: number; height: number }> {
  const uploadId = Date.now().toString();
  const name = `${uploadId}_0_${Math.floor(Math.random() * 9000000000 + 1000000000)}`;

  // Get image dimensions with sharp
  const meta = await sharp(buffer).metadata();
  const width = meta.width ?? 1080;
  const height = meta.height ?? 1080;

  const ruploadParams: Record<string, unknown> = {
    upload_id: uploadId,
    media_type: 1,
    image_compression: JSON.stringify({ lib_name: "moz", lib_version: "3.1.m", quality: "80" }),
  };
  if (isSidecar) ruploadParams.is_sidecar = "1";

  const res = await fetchWithTimeout(`https://www.instagram.com/rupload_igphoto/${name}`, {
    method: "POST",
    redirect: "manual",
    headers: buildWebApiHeaders(authContext, {
      "X-Entity-Type": "image/jpeg",
      Offset: "0",
      "X-Entity-Name": name,
      "X-Entity-Length": buffer.length.toString(),
      "X-Instagram-Rupload-Params": JSON.stringify(ruploadParams),
      "Content-Type": "application/octet-stream",
      "Content-Length": buffer.length.toString(),
    }),
    body: new Uint8Array(buffer),
  });
  const data = await parseIgWebJsonResponse<{ status: string }>(res, "rupload_igphoto");
  if (data.status !== "ok") throw new Error(`Gagal upload foto ke rupload_igphoto: ${JSON.stringify(data).slice(0, 500)}`);
  return { uploadId, name, width, height };
}

export interface PublishResult {
  mediaId: string;
  code?: string;
}

export interface PublishStoryOptions {
  feedMediaId?: string;
  postCode?: string;
}

export async function publishImage(buffer: Buffer, caption: string): Promise<PublishResult> {
  if (process.env.IG_DEV_MOCK === "true") {
    console.log("[Instagram MOCK] Mode simulasi aktif. Menfess berhasil disimulasikan.");
    return { mediaId: `mock_media_${Date.now()}`, code: "mock_code" };
  }
  if (isGraphConfigured()) {
    const igUserId = process.env.IG_GRAPH_USER_ID!.trim();
    const accessToken = process.env.IG_GRAPH_ACCESS_TOKEN!.trim();
    const temp = registerTempMedia(buffer);
    try {
      const container = await graphRequest<{ id: string }>("POST", `/${igUserId}/media`, {
        image_url: temp.url,
        caption,
        access_token: accessToken,
      });
      await waitForGraphContainer(container.id, accessToken);
      const published = await graphRequest<{ id: string }>("POST", `/${igUserId}/media_publish`, {
        creation_id: container.id,
        access_token: accessToken,
      });
      const code = await getGraphMediaShortcode(published.id, accessToken);
      const postCode = code ? ` (https://www.instagram.com/p/${code}/)` : "";
      console.log(`[Instagram Graph API] Berhasil memposting ke feed: ${published.id}${postCode}`);
      return { mediaId: published.id, code };
    } finally {
      unregisterTempMedia([temp.token]);
    }
  }
  if (process.env.IG_SESSIONID?.trim()) {
    const auth = await getWebAuthContext();
    const { uploadId } = await uploadPhotoToWeb(buffer, auth, false);
    const form = new URLSearchParams();
    form.append("upload_id", uploadId);
    form.append("caption", caption);
    form.append("source_type", "4");
    const configRes = await fetchWithTimeout("https://www.instagram.com/api/v1/media/configure/", {
      method: "POST",
      redirect: "manual",
      headers: buildWebApiHeaders(auth, {
        "Content-Type": "application/x-www-form-urlencoded",
      }),
      body: form.toString(),
    });
    const configData = await parseIgWebJsonResponse<WebUploadResult>(configRes, "media/configure");
    assertWebUploadSuccess(configData, "Konfigurasi media");
    const code = configData.media.code;
    const postCode = code ? ` (https://www.instagram.com/p/${code}/)` : "";
    console.log(`[Instagram Web] Berhasil memposting ke feed: ${configData.media.id}${postCode}`);
    return { mediaId: configData.media.id, code };
  }
  const ig = await getAuthenticatedClient();
  const publishResult = await ig.publish.photo({ file: buffer, caption });
  const code = (publishResult as unknown as { media?: { code?: string } })?.media?.code;
  const postCode = code ? ` (https://www.instagram.com/p/${code}/)` : "";
  console.log(`[Instagram App API] Berhasil memposting foto tunggal: ${publishResult.media.id}${postCode}`);
  return { mediaId: publishResult.media.id, code };
}

export async function publishAlbum(buffers: Buffer[], caption: string): Promise<PublishResult> {
  if (buffers.length === 1) return publishImage(buffers[0], caption);

  if (process.env.IG_DEV_MOCK === "true") {
    console.log(`[Instagram MOCK] Mode simulasi aktif. Album (${buffers.length} slide) berhasil disimulasikan.`);
    return { mediaId: `mock_album_${Date.now()}`, code: "mock_code" };
  }

  if (isGraphConfigured()) {
    const igUserId = process.env.IG_GRAPH_USER_ID!.trim();
    const accessToken = process.env.IG_GRAPH_ACCESS_TOKEN!.trim();
    const temps = buffers.map((buf) => registerTempMedia(buf));
    try {
      const childIds: string[] = [];
      for (let i = 0; i < temps.length; i++) {
        console.log(`[Instagram Graph API] Membuat container slide ${i + 1}/${temps.length}...`);
        const child = await graphRequest<{ id: string }>("POST", `/${igUserId}/media`, {
          image_url: temps[i].url,
          is_carousel_item: "true",
          access_token: accessToken,
        });
        await waitForGraphContainer(child.id, accessToken);
        unregisterTempMedia([temps[i].token]);
        childIds.push(child.id);
      }

      console.log(`[Instagram Graph API] Mengkonfigurasi carousel (${childIds.length} slide)...`);
      const carousel = await graphRequest<{ id: string }>("POST", `/${igUserId}/media`, {
        media_type: "CAROUSEL",
        children: childIds.join(","),
        caption,
        access_token: accessToken,
      });
      await waitForGraphContainer(carousel.id, accessToken);

      const published = await graphRequest<{ id: string }>("POST", `/${igUserId}/media_publish`, {
        creation_id: carousel.id,
        access_token: accessToken,
      });
      const code = await getGraphMediaShortcode(published.id, accessToken);
      const postCode = code ? ` (https://www.instagram.com/p/${code}/)` : "";
      console.log(`[Instagram Graph API] Berhasil memposting carousel (${buffers.length} slide): ${published.id}${postCode}`);
      return { mediaId: published.id, code };
    } finally {
      unregisterTempMedia(temps.map((t) => t.token));
    }
  }

  // 1. Web session path (proven working via JSON payload on configure_sidecar)
  if (process.env.IG_SESSIONID?.trim()) {
    const auth = await getWebAuthContext();
    const clientSidecarId = Date.now().toString();

    interface ChildUpload {
      uploadId: string;
      width: number;
      height: number;
    }
    const uploadedChildren: ChildUpload[] = [];

    for (let i = 0; i < buffers.length; i++) {
      console.log(`[Instagram Web] Mengupload slide ${i + 1}/${buffers.length}...`);
      const { uploadId, width, height } = await uploadPhotoToWeb(buffers[i], auth, true);
      uploadedChildren.push({ uploadId, width, height });

      if (i < buffers.length - 1) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    console.log(`[Instagram Web] Mengkonfigurasi carousel dengan ${uploadedChildren.length} slide...`);

    const childrenMetadata = uploadedChildren.map((child) => ({
      upload_id: child.uploadId,
      source_type: "4",
      caption: null,
      timezone_offset: "0",
      extra: JSON.stringify({ source_width: child.width, source_height: child.height }),
      edits: JSON.stringify({
        crop_original_size: [child.width, child.height],
        crop_center: [0.0, -0.0],
        crop_zoom: 1.0,
      }),
      device: JSON.stringify({
        manufacturer: "Google",
        model: "Pixel 6",
        android_version: 31,
        android_release: "12",
      }),
    }));

    const payload = {
      _csrftoken: auth.csrfToken,
      _uid: auth.userId,
      _uuid: "b545d625-f712-4f18-bbd9-95a9b736b42b",
      client_sidecar_id: clientSidecarId,
      upload_id: clientSidecarId,
      caption,
      children_metadata: childrenMetadata,
      source_type: "4",
      timezone_offset: "0",
    };

    const configRes = await fetchWithTimeout("https://www.instagram.com/api/v1/media/configure_sidecar/", {
      method: "POST",
      redirect: "manual",
      headers: buildWebApiHeaders(auth, {
        "Content-Type": "application/json",
      }),
      body: JSON.stringify(payload),
    });

    const configData = await parseIgWebJsonResponse<WebUploadResult>(
      configRes,
      "media/configure_sidecar"
    );
    assertWebUploadSuccess(configData, "Konfigurasi carousel");

    const code = configData.media.code;
    const postCode = code ? ` (https://www.instagram.com/p/${code}/)` : "";
    console.log(`[Instagram Web] Berhasil memposting carousel (${buffers.length} slide): ${configData.media.id}${postCode}`);
    return { mediaId: configData.media.id, code };
  }

  // 2. Fallback: IgApiClient (Mobile App API)
  const ig = await getAuthenticatedClient();

  interface ChildMeta {
    upload_id: string;
    width: number;
    height: number;
  }
  const children: ChildMeta[] = [];

  for (let i = 0; i < buffers.length; i++) {
    console.log(`[Instagram App API] Mengupload slide ${i + 1}/${buffers.length}...`);
    const meta = await sharp(buffers[i]).metadata();
    const width = meta.width ?? 1080;
    const height = meta.height ?? 1080;
    const uploaded = await ig.upload.photo({ file: buffers[i], isSidecar: true });
    children.push({ upload_id: uploaded.upload_id, width, height });
    if (i < buffers.length - 1) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  console.log(`[Instagram App API] Mengkonfigurasi carousel dengan ${children.length} slide...`);
  const result = await ig.media.configureSidecar({
    caption,
    children_metadata: children.map(({ upload_id, width, height }) => ({
      upload_id,
      width,
      height,
    })),
  });
  const rawId = result?.media?.id ?? result?.media_id ?? JSON.stringify(result).slice(0, 30);
  const mediaId = rawId.toString();
  const code = (result?.media as unknown as { code?: string })?.code;
  const postCode = code ? ` (https://www.instagram.com/p/${code}/)` : "";
  console.log(`[Instagram App API] Berhasil memposting carousel (${buffers.length} slide): ${mediaId}${postCode}`);
  return { mediaId, code };
}

export function buildCaption(
  recipient?: string | null,
  sender?: string | null,
  menfessId?: number
): string {
  const lines: string[] = [];
  if (recipient) lines.push(`To: ${recipient}`);
  if (sender) lines.push(`From: ${sender}`);
  lines.push("");
  lines.push("Pesan dikirim secara anonim melalui UNJ Menfess.");
  if (menfessId) {
    lines.push(`#menfessunj #unjmenfess #${menfessId}`);
  } else {
    lines.push("#menfessunj #unjmenfess");
  }
  return lines.join("\n").trim();
}

/**
 * Converts a numeric Instagram media ID into a standard shortcode (e.g. De6ta_zmVs0)
 */
export function numericIdToShortcode(numericId: string): string {
  try {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let shortcode = "";
    let n = BigInt(numericId.split("_")[0]);
    const zero = BigInt(0);
    const sixtyFour = BigInt(64);
    while (n > zero) {
      const rem = Number(n % sixtyFour);
      n = n / sixtyFour;
      shortcode = alphabet[rem] + shortcode;
    }
    return shortcode;
  } catch {
    return "";
  }
}

/**
 * Publishes a 1080x1920 vertical image to Instagram Story (SG).
 * Connects the Story directly to the Feed post so tapping opens the original post.
 */
export async function publishStory(
  buffer: Buffer,
  optionsOrFeedMediaId?: string | PublishStoryOptions
): Promise<string> {
  if (process.env.IG_DEV_MOCK === "true") {
    console.log("[Instagram MOCK] Mode simulasi aktif. Story (SG) berhasil disimulasikan.");
    return `mock_story_${Date.now()}`;
  }

  const options: PublishStoryOptions =
    typeof optionsOrFeedMediaId === "string"
      ? { feedMediaId: optionsOrFeedMediaId }
      : optionsOrFeedMediaId || {};

  const feedMediaId = options.feedMediaId;
  const postCode = options.postCode;

  // Instagram requires numeric media_id (strip _userId suffix if present)
  const cleanMediaId = feedMediaId ? feedMediaId.split("_")[0] : undefined;
  const shortcode = postCode || (cleanMediaId ? numericIdToShortcode(cleanMediaId) : undefined);
  const postUrl = shortcode ? `https://www.instagram.com/p/${shortcode}/` : undefined;

  // 0. Official Instagram Graph API path
  if (isGraphConfigured()) {
    const igUserId = process.env.IG_GRAPH_USER_ID!.trim();
    const accessToken = process.env.IG_GRAPH_ACCESS_TOKEN!.trim();
    const temp = registerTempMedia(buffer);
    try {
      const container = await graphRequest<{ id: string }>("POST", `/${igUserId}/media`, {
        image_url: temp.url,
        media_type: "STORIES",
        access_token: accessToken,
      });
      await waitForGraphContainer(container.id, accessToken);
      const published = await graphRequest<{ id: string }>("POST", `/${igUserId}/media_publish`, {
        creation_id: container.id,
        access_token: accessToken,
      });
      console.log(`[Instagram Graph API] Berhasil memposting ke Story (SG): ${published.id}`);
      return published.id;
    } finally {
      unregisterTempMedia([temp.token]);
    }
  }

  // 1. Web session path
  if (process.env.IG_SESSIONID?.trim()) {
    const auth = await getWebAuthContext();
    const { uploadId } = await uploadPhotoToWeb(buffer, auth, false);

    const form = new URLSearchParams();
    form.append("upload_id", uploadId);
    form.append("source_type", "3");
    form.append("configure_mode", "1");
    form.append("client_shared_at", Date.now().toString());

    if (cleanMediaId) {
      const mediaStickers = [
        {
          media_id: cleanMediaId,
          x: 0.5,
          y: 0.48,
          width: 0.85,
          height: 0.55,
          rotation: 0.0,
          type: "feed_media",
        },
      ];
      form.append("attached_media", JSON.stringify(mediaStickers));
      form.append("reshared_media_id", cleanMediaId);
      form.append("story_media_stickers", JSON.stringify(mediaStickers));
      form.append("story_sticker_ids", `media_simple_${cleanMediaId}`);
    }

    if (postUrl) {
      form.append("story_cta", JSON.stringify([{ links: [{ webUri: postUrl }] }]));
      form.append(
        "story_link_stickers",
        JSON.stringify([
          {
            x: 0.5,
            y: 0.78,
            z: 0,
            width: 0.5,
            height: 0.08,
            rotation: 0.0,
            url: postUrl,
            link_title: "Lihat Postingan",
            link_type: "weblink",
          },
        ])
      );
    }

    let configRes = await fetchWithTimeout("https://www.instagram.com/api/v1/media/configure_to_story/", {
      method: "POST",
      redirect: "manual",
      headers: buildWebApiHeaders(auth, {
        "Content-Type": "application/x-www-form-urlencoded",
      }),
      body: form.toString(),
    });

    let configData = await parseIgWebJsonResponse<WebUploadResult>(
      configRes,
      "media/configure_to_story"
    );

    // Fallback: If configure with stickers was rejected, re-upload fresh photo buffer and configure cleanly
    if ((configData.status !== "ok" || !configData.media) && (cleanMediaId || postUrl)) {
      console.warn("[Instagram Web] Konfigurasi stiker ditolak. Mengunggah ulang story tanpa stiker metadata...");
      try {
        const { uploadId: retryUploadId } = await uploadPhotoToWeb(buffer, auth, false);
        const simpleForm = new URLSearchParams();
        simpleForm.append("upload_id", retryUploadId);
        simpleForm.append("source_type", "3");
        simpleForm.append("configure_mode", "1");
        simpleForm.append("client_shared_at", Date.now().toString());

        configRes = await fetchWithTimeout("https://www.instagram.com/api/v1/media/configure_to_story/", {
          method: "POST",
          redirect: "manual",
          headers: buildWebApiHeaders(auth, {
            "Content-Type": "application/x-www-form-urlencoded",
          }),
          body: simpleForm.toString(),
        });
        configData = await parseIgWebJsonResponse<WebUploadResult>(
          configRes,
          "media/configure_to_story (fallback)"
        );
      } catch (retryErr) {
        console.warn("[Instagram Web] Percobaan fallback upload story gagal:", retryErr);
      }
    }

    assertWebUploadSuccess(configData, "Konfigurasi story");

    console.log(
      `[Instagram Web] Berhasil memposting ke Story (SG): ${configData.media.id}${
        postUrl ? ` (Tersambung ke ${postUrl})` : ""
      }`
    );
    return configData.media.id;
  }

  // 2. Mobile App API path
  const ig = await getAuthenticatedClient();
  const storyOptions: Record<string, unknown> = { file: buffer };
  const stickerIds: string[] = [];

  if (cleanMediaId) {
    const attachedMedia = {
      media_id: cleanMediaId,
      x: 0.5,
      y: 0.48,
      width: 0.85,
      height: 0.55,
      rotation: 0.0,
    };
    storyOptions.media = attachedMedia;
    storyOptions.attached_media = [attachedMedia];
    storyOptions.reshared_media_id = cleanMediaId;
    stickerIds.push(`media_simple_${cleanMediaId}`);
  }

  if (postUrl) {
    storyOptions.link = postUrl;
    storyOptions.story_cta = [
      {
        links: [{ webUri: postUrl }],
      },
    ];
  }

  if (stickerIds.length > 0) {
    storyOptions.story_sticker_ids = stickerIds.join(",");
  }

  const result = await ig.publish.story(
    storyOptions as unknown as Parameters<IgApiClient["publish"]["story"]>[0]
  );
  const mediaId = (result?.media?.id || result?.id || "story_ok").toString();
  console.log(
    `[Instagram App API] Berhasil memposting ke Story (SG): ${mediaId}${
      postUrl ? ` (Tersambung ke ${postUrl})` : ""
    }`
  );
  return mediaId;
}
