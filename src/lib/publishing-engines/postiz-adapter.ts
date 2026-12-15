import { createHmac } from "node:crypto";
import { openAsBlob } from "node:fs";
import sharp from "sharp";
import { imageSelectionError } from "../image-types";
import { publishScheduleError, tiktokPostError, youtubePostError } from "../post-types";
import { normalizeSocialPlatform } from "../social-account-platform";
import { DEFAULT_PLATFORMS, type SocialPlatform } from "../types";
import {
  PublishingEngineError,
  type EngineCapabilities,
  type EngineChannel,
  type EngineMediaReceipt,
  type EnginePostDetails,
  type EnginePostDetailsResult,
  type EnginePublishRequest,
  type EngineStrictDraftResult,
  type PostizEngineConfig,
  type PublishingEngineAdapter
} from "./types";

const MAX_POSTIZ_IMAGE_BYTES = 30 * 1024 * 1024;
// Article images need not meet the editor's 2048px cap; bound decoder resources to 40 megapixels.
const MAX_POSTIZ_IMAGE_PIXELS = 40_000_000;
const MAX_POSTIZ_POST_RESPONSE_BYTES = 10 * 1024 * 1024;

const DEFAULT_POSTIZ_SETTINGS: Record<string, object> = {
  x: { __type: "x", who_can_reply_post: "everyone" },
  instagram: { __type: "instagram", post_type: "post" },
  "instagram-standalone": { __type: "instagram-standalone", post_type: "post" },
  facebook: { __type: "facebook", post_type: "post" },
  threads: { __type: "threads" },
  linkedin: { __type: "linkedin" }
};

export function getPostizApiBaseUrl(apiUrl: string): string {
  const baseUrl = apiUrl.replace(/\/+$/, "").replace(/\/public\/v1$/, "");
  return baseUrl.endsWith("/api") ? baseUrl : `${baseUrl}/api`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPostizPostState(state: unknown): state is EnginePostDetails["state"] {
  return state === "DRAFT" || state === "QUEUE" || state === "PUBLISHED" || state === "ERROR";
}

export function validateHttpReleaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return undefined;
  try {
    const releaseUrl = new URL(value);
    if ((releaseUrl.protocol !== "http:" && releaseUrl.protocol !== "https:") || releaseUrl.username || releaseUrl.password) {
      return undefined;
    }
    return releaseUrl.href;
  } catch {
    return undefined;
  }
}

export function validateIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const isoDateTime = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  const dateMatch = value.match(isoDateTime);
  if (!dateMatch || !Number.isFinite(Date.parse(value))) return undefined;
  // Date.parse normalizes impossible calendar dates such as February 30.
  const calendarDate = new Date(`${dateMatch[1]}T00:00:00Z`);
  if (calendarDate.toISOString().slice(0, 10) !== dateMatch[1]) return undefined;
  return value;
}

async function readBoundedJsonResponse(response: Response, maxBytes: number, tooLargeMessage: string, invalidMessage: string): Promise<unknown> {
  const contentLength = Number(response.headers.get("content-length"));
  if (contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new PublishingEngineError(tooLargeMessage);
  }
  if (!response.body) throw new PublishingEngineError(invalidMessage);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PublishingEngineError(tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
}

export class PostizAdapter implements PublishingEngineAdapter {
  readonly id: string;
  readonly type = "postiz" as const;
  readonly label: string;
  readonly capabilities: EngineCapabilities = {
    supportsDirectOAuth: true,
    supportsRejectionStatus: true,
    maxImageBytes: MAX_POSTIZ_IMAGE_BYTES,
    maxVideoBytes: 500 * 1024 * 1024,
    unattachedMediaTtlMs: null
  };

  constructor(private readonly config: PostizEngineConfig) {
    this.id = config.id;
    this.label = config.label;
  }

  getUiUrl(): string | null {
    const explicit = (this.config.uiUrl || "").trim().replace(/\/+$/, "");
    if (explicit) return explicit;
    return getPostizApiBaseUrl(this.config.apiUrl).replace(/\/api$/, "") || null;
  }

  isOAuthConfigured(): boolean {
    return Boolean(this.config.jwtSecret?.trim());
  }

  getTrustedMediaUrl(path: string): string {
    try {
      const mediaUrl = new URL(path);
      if (!/^https?:$/.test(mediaUrl.protocol) || mediaUrl.username || mediaUrl.password
        || path.includes(this.config.apiKey) || decodeURIComponent(path).includes(this.config.apiKey)) {
        throw new Error();
      }
      const explicitOrigins = this.config.mediaOrigins?.filter(Boolean);
      const allowedOrigins = explicitOrigins?.length
        ? explicitOrigins.map(origin => {
          const parsedOrigin = new URL(origin);
          if (!/^https?:$/.test(parsedOrigin.protocol) || parsedOrigin.username || parsedOrigin.password
            || parsedOrigin.pathname !== "/" || parsedOrigin.search || parsedOrigin.hash) throw new Error();
          return parsedOrigin.origin;
        })
        : [
          new URL(this.config.apiUrl).origin,
          new URL(this.getUiUrl() || this.config.apiUrl).origin,
          "https://uploads.postiz.com"
        ];
      if (!allowedOrigins.includes(mediaUrl.origin)) throw new Error();
      return mediaUrl.href;
    } catch {
      throw new PublishingEngineError("Postiz returned an untrusted media URL. Ask an administrator to check POSTIZ_MEDIA_ORIGINS.", 502);
    }
  }

  async createAuthorizationUrl(provider: SocialPlatform | "linkedin-page", redirectUrl: string): Promise<string> {
    if (provider !== "linkedin-page" && provider !== "youtube" && !DEFAULT_PLATFORMS.includes(provider)) {
      throw new PublishingEngineError("Select a supported platform.", 400);
    }
    const secret = this.config.jwtSecret?.trim();
    if (!secret) {
      throw new PublishingEngineError("Direct authorisation requires POSTIZ_JWT_SECRET to match the Postiz server's JWT_SECRET.", 503);
    }

    const issuedAt = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    // Accounts are fetched live from Postiz, so no public webhook or local account mirror is needed.
    const payload = Buffer.from(JSON.stringify({
      apiKey: this.config.apiKey, provider, redirectUrl, webhookUrl: "", iat: issuedAt, exp: issuedAt + 600
    })).toString("base64url");
    const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");

    try {
      const response = await fetch(`${getPostizApiBaseUrl(this.config.apiUrl)}/enterprise/url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ params: `${header}.${payload}.${signature}` }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(15000)
      });
      if (response.status === 404) {
        throw new PublishingEngineError("This Postiz instance does not support direct authorisation. Open Postiz to connect instead.");
      }
      if (!response.ok) {
        throw new PublishingEngineError("Postiz could not create an authorisation link. Check its API key, JWT secret and platform configuration.");
      }

      const responseText = (await response.text()).trim();
      let authorizationUrl: unknown = responseText;
      try { authorizationUrl = JSON.parse(responseText); } catch { /* Postiz versions return either a string or a JSON string. */ }
      if (typeof authorizationUrl !== "string" || !authorizationUrl) {
        throw new PublishingEngineError("Postiz could not create an authorisation link. Check its API key, JWT secret and platform configuration.");
      }
      const parsedUrl = new URL(authorizationUrl);
      if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password) {
        throw new PublishingEngineError("Postiz returned an invalid authorisation link.");
      }
      if (provider === "x" && ["api.x.com", "api.twitter.com", "x.com", "twitter.com"].includes(parsedUrl.hostname)
        && ["/oauth/authenticate", "/oauth/authorize"].includes(parsedUrl.pathname)) {
        // Postiz reuses X's signed-in account by default; adding an account must allow a different login.
        parsedUrl.searchParams.set("force_login", "true");
      }
      return parsedUrl.href;
    } catch (error) {
      if (error instanceof PublishingEngineError) throw error;
      // Never expose a provider response or a signed params token: it contains the server API key.
      throw new PublishingEngineError("Could not reach Postiz to start authorisation. Please try again.");
    }
  }

  async listChannels(signal?: AbortSignal): Promise<{ accounts: EngineChannel[]; error?: string }> {
    try {
      const base = getPostizApiBaseUrl(this.config.apiUrl);
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000);
      const response = await fetch(`${base}/public/v1/integrations`, {
        method: "GET",
        headers: {
          Authorization: this.config.apiKey,
          "x-api-key": this.config.apiKey
        },
        signal: requestSignal
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        return { accounts: [], error: `Postiz API error (${response.status}): ${text.slice(0, 160)}` };
      }
      const data = (await response.json()) as unknown;
      interface RawIntegration {
        id?: string | number;
        identifier?: string;
        name?: string;
        username?: string;
        profile?: string;
        provider?: string;
        type?: string;
        picture?: string;
        disabled?: boolean;
      }
      const list = Array.isArray(data)
        ? (data as RawIntegration[])
        : Array.isArray((data as { data?: unknown })?.data)
          ? ((data as { data: RawIntegration[] }).data)
          : [];
      const accounts: EngineChannel[] = list.map((item) => {
        const rawProvider = String(item.identifier || item.provider || item.type || "").toLowerCase();
        const externalId = String(item.id || item.identifier || "");
        const handle = typeof item.profile === "string" && item.profile.trim()
          ? item.profile.trim()
          : typeof item.username === "string" && item.username.trim()
            ? item.username.trim()
            : null;
        return {
          externalId,
          name: String(item.name || item.username || item.identifier || "Social Account"),
          handle,
          platform: normalizeSocialPlatform(rawProvider),
          rawProvider,
          picture: typeof item.picture === "string" ? item.picture : undefined,
          disabled: Boolean(item.disabled)
        };
      }).filter((account) => account.externalId);
      return { accounts };
    } catch (error) {
      const cause = error instanceof Error && (error as { cause?: { message?: string; code?: string } }).cause;
      const detail = cause
        ? `${error instanceof Error ? error.message : "Error"} (${cause.code || cause.message || String(cause)})`
        : (error instanceof Error ? error.message : "Failed to connect");
      return { accounts: [], error: detail };
    }
  }

  async uploadVideoFile(filePath: string, signal?: AbortSignal): Promise<EngineMediaReceipt> {
    const uploadSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(180_000)]);
    try {
      uploadSignal.throwIfAborted();
      const file = await openAsBlob(filePath, { type: "video/mp4" });
      const form = new FormData();
      form.append("file", file, "video.mp4");
      form.append("adjust", "false");
      // Await the aborting fetch itself: racing it against cancellation would delete a still-read file.
      const response = await fetch(`${getPostizApiBaseUrl(this.config.apiUrl)}/public/v1/upload`, {
        method: "POST",
        headers: { Authorization: this.config.apiKey },
        body: form,
        redirect: "error",
        cache: "no-store",
        signal: uploadSignal
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new PublishingEngineError(`Postiz could not store the video (HTTP ${response.status}). Try uploading again.`);
      }
      const data = await readBoundedJsonResponse(
        response,
        64 * 1024,
        "Postiz returned an invalid video upload response.",
        "Postiz returned an invalid video upload response."
      );
      if (!isRecord(data) || typeof data.id !== "string" || !data.id.trim() || data.id.length > 191
        || typeof data.path !== "string" || data.path.length > 4096 || (data.status !== undefined && data.status !== "ready")) {
        throw new PublishingEngineError("Postiz returned an invalid or unfinished video upload response.");
      }
      uploadSignal.throwIfAborted();
      return {
        externalMediaId: data.id,
        externalUrl: this.getTrustedMediaUrl(data.path),
        expiresAt: null
      };
    } catch (error) {
      if (error instanceof PublishingEngineError) throw error;
      throw new PublishingEngineError("The video could not be stored in Postiz. Try uploading again.");
    }
  }

  async uploadImageBuffer(buffer: Buffer, mimeType: string, filename: string, signal?: AbortSignal): Promise<EngineMediaReceipt | null> {
    try {
      signal?.throwIfAborted();
      if (!buffer.length || buffer.length > MAX_POSTIZ_IMAGE_BYTES) return null;
      const image = sharp(buffer, { failOn: "warning", limitInputPixels: MAX_POSTIZ_IMAGE_PIXELS, animated: false });
      const metadata = await image.metadata();
      if (!metadata.format || !["jpeg", "png", "webp"].includes(metadata.format)
        || (metadata.pages ?? 1) !== 1 || !metadata.width || !metadata.height) return null;
      // Metadata alone accepts some corrupt files. Force pixel decoding without changing uploaded bytes.
      await image.resize(1, 1, { fit: "inside" }).raw().toBuffer();
      const resolvedMime = mimeType || `image/${metadata.format}`;
      const resolvedFilename = filename || `upload.${metadata.format === "jpeg" ? "jpg" : metadata.format}`;

      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(buffer)], { type: resolvedMime }), resolvedFilename);

      signal?.throwIfAborted();
      const base = getPostizApiBaseUrl(this.config.apiUrl);
      const uploadRes = await fetch(`${base}/public/v1/upload`, {
        method: "POST",
        headers: {
          Authorization: this.config.apiKey
        },
        body: form,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000)
      });

      if (!uploadRes.ok) {
        console.error("[postiz] upload failed with status", uploadRes.status);
        return null;
      }

      const data = (await uploadRes.json()) as { id?: string; path?: string };
      if (data?.id && data?.path) {
        return {
          externalMediaId: String(data.id),
          externalUrl: String(data.path),
          expiresAt: null
        };
      }
      return null;
    } catch {
      console.error("[postiz] image validation or upload failed");
      return null;
    }
  }

  async uploadImage(imageUrl: string, signal?: AbortSignal): Promise<EngineMediaReceipt | null> {
    try {
      signal?.throwIfAborted();
      let buffer: Buffer;
      if (imageUrl.startsWith("data:")) {
        // Reject encoded size before the regex captures or Buffer.from allocates decoded bytes.
        if (imageUrl.length > 4 * Math.ceil(MAX_POSTIZ_IMAGE_BYTES / 3) + 64) return null;
        const match = imageUrl.match(/^data:image\/(?:jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
        if (!match) return null;
        buffer = Buffer.from(match[1], "base64");
      } else {
        const res = await fetch(imageUrl, {
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
        });
        if (!res.ok) return null;
        if (Number(res.headers.get("content-length")) > MAX_POSTIZ_IMAGE_BYTES) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        if (!res.body) return null;
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > MAX_POSTIZ_IMAGE_BYTES) {
              await reader.cancel().catch(() => undefined);
              return null;
            }
            chunks.push(value);
          }
          buffer = Buffer.concat(chunks, bytes);
        } finally {
          reader.releaseLock();
        }
      }

      return await this.uploadImageBuffer(buffer, "", "", signal);
    } catch {
      console.error("[postiz] image validation or upload failed");
      return null;
    }
  }

  async fetchPostDetails(
    postIds: string[],
    range: { startDate: Date; endDate: Date }
  ): Promise<EnginePostDetailsResult> {
    const details = new Map<string, EnginePostDetails>();
    if (postIds.length === 0) return { details };

    if (!(range.startDate instanceof Date) || !(range.endDate instanceof Date)
      || !Number.isFinite(range.startDate.getTime()) || !Number.isFinite(range.endDate.getTime())
      || range.startDate > range.endDate) {
      throw new PublishingEngineError("Select a valid Postiz post date range.", 400);
    }

    try {
      const listUrl = new URL(`${getPostizApiBaseUrl(this.config.apiUrl)}/public/v1/posts`);
      listUrl.searchParams.set("startDate", range.startDate.toISOString());
      listUrl.searchParams.set("endDate", range.endDate.toISOString());

      const response = await fetch(listUrl, {
        method: "GET",
        headers: {
          Authorization: this.config.apiKey,
          "x-api-key": this.config.apiKey
        },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(15000)
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new PublishingEngineError(`Postiz could not list posts (HTTP ${response.status}). Please try again.`);
      }

      const data = await readBoundedJsonResponse(
        response,
        MAX_POSTIZ_POST_RESPONSE_BYTES,
        "Postiz returned too many posts. Retry with a smaller date range.",
        "Postiz returned an invalid posts response."
      );
      if (!isRecord(data) || !Array.isArray(data.posts)) {
        throw new PublishingEngineError("Postiz returned an invalid posts response.");
      }

      const requestedIds = new Set(postIds);
      for (const post of data.posts) {
        if (!isRecord(post) || typeof post.id !== "string" || !post.id.trim()
          || !requestedIds.has(post.id) || !isPostizPostState(post.state)) continue;
        const entry: EnginePostDetails = { id: post.id, state: post.state };
        if (post.saveAction === null || post.saveAction === "pass" || post.saveAction === "update"
          || post.saveAction === "draft" || post.saveAction === "schedule" || post.saveAction === "now") {
          entry.saveAction = post.saveAction;
        }
        if (post.state === "ERROR" && typeof post.error === "string" && post.error.length <= 4096) {
          entry.error = post.error;
        }
        if (typeof post.group === "string") entry.group = post.group;
        const releaseUrl = validateHttpReleaseUrl(post.releaseURL);
        const publishDate = validateIsoTimestamp(post.publishDate);
        if (releaseUrl) entry.releaseUrl = releaseUrl;
        if (publishDate) entry.publishDate = publishDate;
        details.set(post.id, entry);
      }
      return { details };
    } catch (error) {
      if (error instanceof PublishingEngineError) throw error;
      // Provider bodies and transport errors can contain credentials or private account details.
      throw new PublishingEngineError("Could not read posts from Postiz. Please try again.");
    }
  }

  private buildDraftPayload(req: EnginePublishRequest, images: Array<{ id: string; path: string }>) {
    const rawProvider = (req.rawProvider || req.platform || "x").toLowerCase();
    const canonicalPlatform = normalizeSocialPlatform(rawProvider) ?? rawProvider;
    const settings = canonicalPlatform === "youtube"
      ? { __type: "youtube", title: req.title?.trim() || "", type: "public" }
      : canonicalPlatform === "tiktok"
        ? {
          __type: "tiktok",
          title: req.title?.trim() || "",
          privacy_level: "PUBLIC_TO_EVERYONE",
          duet: false,
          stitch: false,
          comment: false,
          autoAddMusic: "no",
          brand_content_toggle: false,
          brand_organic_toggle: false,
          video_made_with_ai: false,
          content_posting_method: "DIRECT_POST"
        }
        : DEFAULT_POSTIZ_SETTINGS[rawProvider] || { __type: rawProvider };
    const type = req.publishMode || "draft";

    return {
      type,
      date: type === "schedule" && req.scheduledAt ? req.scheduledAt : new Date().toISOString(),
      shortLink: false,
      tags: [],
      posts: [
        {
          integration: { id: req.externalAccountId },
          value: [
            {
              content: req.content,
              image: images
            }
          ],
          settings
        }
      ]
    };
  }

  private async submitDraftPost(payload: object): Promise<{ ok: true; postId: string | null } | { ok: false; error: string; uncertain: boolean }> {
    try {
      const base = getPostizApiBaseUrl(this.config.apiUrl);
      const response = await fetch(`${base}/public/v1/posts`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: this.config.apiKey,
          "x-api-key": this.config.apiKey
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(20000)
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, uncertain: false, error: `Postiz API error (${response.status}). The draft could not be created.` };
      }

      const responseData: unknown = await response.json().catch(() => null);
      const firstItem: unknown = Array.isArray(responseData) ? responseData[0] : responseData;
      if (isRecord(firstItem)) {
        for (const upstreamId of [firstItem.postId, firstItem.id]) {
          if (typeof upstreamId === "string" && upstreamId.trim()) {
            return { ok: true, postId: upstreamId };
          }
        }
      }
      return { ok: true, postId: null };
    } catch {
      return { ok: false, uncertain: true, error: "The connection to Postiz was interrupted. Check Postiz before retrying this draft." };
    }
  }

  async createStrictDraft(req: EnginePublishRequest): Promise<EngineStrictDraftResult> {
    const scheduleError = publishScheduleError(req.publishMode || "draft", req.scheduledAt);
    if (scheduleError) return { success: false, error: scheduleError };

    if (req.uploadedImages !== undefined && (!Array.isArray(req.uploadedImages) || req.imageUrl !== undefined)) {
      return { success: false, error: "Choose uploaded images or an inline image, not both. No draft was created." };
    }
    const platform = normalizeSocialPlatform(req.platform || req.rawProvider || "x") || (req.platform || "x").toLowerCase();
    const mediaError = imageSelectionError(platform, req.uploadedImages?.length ?? Number(Boolean(req.imageUrl)), Boolean(req.uploadedMedia));
    if (mediaError) return { success: false, error: mediaError };
    if (req.uploadedMedia && req.imageUrl) {
      return { success: false, error: "Choose either an image or an uploaded video, not both. No draft was created." };
    }
    if (platform === "youtube") {
      const error = youtubePostError(req.title, req.content, Boolean(req.uploadedMedia));
      if (error) return { success: false, error };
    }
    if (platform === "tiktok") {
      const error = tiktokPostError(req.title, req.content, Boolean(req.uploadedMedia));
      if (error) return { success: false, error };
    }
    let images: Array<{ id: string; path: string }> = [];
    if (req.uploadedMedia) {
      try {
        if (!req.uploadedMedia.id.trim() || req.uploadedMedia.id.length > 191) throw new Error();
        images = [{ id: req.uploadedMedia.id, path: this.getTrustedMediaUrl(req.uploadedMedia.path) }];
      } catch {
        return { success: false, error: "The uploaded video reference is invalid. Upload it again. No draft was created." };
      }
    }
    if (req.uploadedImages?.length) {
      try {
        images = req.uploadedImages.map((image) => {
          if (!image.id.trim() || image.id.length > 191) throw new Error();
          return { id: image.id, path: this.getTrustedMediaUrl(image.path) };
        });
      } catch {
        return { success: false, error: "The uploaded image references are invalid. Upload them again. No draft was created." };
      }
    }
    if (req.imageUrl) {
      const uploaded = await this.uploadImage(req.imageUrl);
      if (!uploaded) {
        return { success: false, error: "The post image could not be uploaded to Postiz. No draft was created for this account." };
      }
      images = [{ id: uploaded.externalMediaId, path: uploaded.externalUrl }];
    }

    const result = await this.submitDraftPost(this.buildDraftPayload(req, images));
    if (!result.ok) {
      return { success: false, error: result.error, ...(result.uncertain ? { uncertain: true } : {}) };
    }
    return result.postId
      ? { success: true, postId: result.postId }
      : { success: true, warning: "Postiz accepted the draft but returned no post ID, so publication tracking is unavailable." };
  }
}
