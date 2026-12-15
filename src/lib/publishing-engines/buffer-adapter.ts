import { openAsBlob } from "node:fs";
import { open, stat } from "node:fs/promises";
import sharp from "sharp";
import { imageSelectionError } from "../image-types";
import {
  DEFAULT_YOUTUBE_CATEGORY_ID,
  isValidYoutubeCategoryId,
  publishScheduleError,
  tiktokPostError,
  youtubePostError
} from "../post-types";
import { normalizeSocialPlatform } from "../social-account-platform";
import { validateHttpReleaseUrl, validateIsoTimestamp } from "./postiz-adapter";
import {
  PublishingEngineError,
  type BufferEngineConfig,
  type EngineCapabilities,
  type EngineChannel,
  type EngineMediaReceipt,
  type EnginePostDetails,
  type EnginePostDetailsResult,
  type EnginePublishRequest,
  type EngineStrictDraftResult,
  type PublishingEngineAdapter
} from "./types";

const DEFAULT_BUFFER_API_URL = "https://api.buffer.com";
const DEFAULT_BUFFER_UPLOAD_URL = "https://uploads.buffer.com";
const DEFAULT_BUFFER_UI_URL = "https://publish.buffer.com";
const MAX_BUFFER_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_BUFFER_INPUT_IMAGE_BYTES = 30 * 1024 * 1024;
const MAX_BUFFER_IMAGE_PIXELS = 40_000_000;
const MAX_BUFFER_VIDEO_BYTES = 500 * 1024 * 1024;
const BUFFER_SINGLE_UPLOAD_MAX_BYTES = 95 * 1024 * 1024;
const BUFFER_TUS_CHUNK_BYTES = 48 * 1024 * 1024;
const BUFFER_UNATTACHED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BUFFER_ALIAS_BATCH_SIZE = 15;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeTusMetadata(pairs: Record<string, string>): string {
  return Object.entries(pairs)
    .filter(([, value]) => value.length > 0)
    .map(([key, value]) => `${key} ${Buffer.from(value, "utf8").toString("base64")}`)
    .join(",");
}

function parseRetryAfterSeconds(headers: Headers): number | undefined {
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    const numeric = Number(retryAfter);
    if (Number.isFinite(numeric) && numeric > 0) return Math.ceil(numeric);
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      const delta = Math.ceil((parsedDate - Date.now()) / 1000);
      if (delta > 0) return delta;
    }
  }
  const rateLimitHeaders = headers.get("ratelimit");
  if (rateLimitHeaders) {
    // RateLimit: "15m"; r=0; t=897
    const match = rateLimitHeaders.match(/r=0\b[^,\n]*t=(\d+)/i);
    if (match) {
      const seconds = Number(match[1]);
      if (Number.isFinite(seconds) && seconds > 0) return seconds;
    }
  }
  return undefined;
}

interface BufferRawChannel {
  id?: unknown;
  name?: unknown;
  displayName?: unknown;
  service?: unknown;
  serviceId?: unknown;
  type?: unknown;
  avatar?: unknown;
  isDisconnected?: unknown;
  isLocked?: unknown;
  hasActiveMemberDevice?: unknown;
  metadata?: { defaultToReminders?: unknown } | null;
}

interface BufferRawPost {
  id?: unknown;
  status?: unknown;
  externalLink?: unknown;
  sentAt?: unknown;
  dueAt?: unknown;
  schedulingType?: unknown;
  notificationStatus?: unknown;
  error?: { message?: unknown } | null;
}

const CHANNEL_FIELDS = `
  id
  name
  displayName
  service
  serviceId
  type
  avatar
  isDisconnected
  isLocked
  hasActiveMemberDevice
  metadata {
    ... on InstagramMetadata { defaultToReminders }
    ... on TiktokMetadata { defaultToReminders }
    ... on YoutubeMetadata { defaultToReminders }
  }
`;

const POST_FIELDS = `
  id
  status
  externalLink
  sentAt
  dueAt
  schedulingType
  notificationStatus
  error {
    message
  }
`;

function mapBufferChannel(raw: BufferRawChannel): EngineChannel | null {
  const externalId = typeof raw.id === "string" ? raw.id.trim() : "";
  const rawProvider = typeof raw.service === "string" ? raw.service.trim().toLowerCase() : "";
  const platform = normalizeSocialPlatform(rawProvider);
  if (!externalId || !platform) return null;
  const channelType = typeof raw.type === "string" && raw.type.trim() ? raw.type.trim().toLowerCase() : null;
  const handle = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : null;
  const displayName = typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName.trim() : null;
  const isLocked = Boolean(raw.isLocked);
  const isDisconnected = Boolean(raw.isDisconnected);
  const requiresReminder =
    (platform === "instagram" && channelType === "profile")
    || (platform === "facebook" && channelType === "group");
  return {
    externalId,
    name: displayName || handle || platform,
    handle,
    platform,
    rawProvider,
    picture: typeof raw.avatar === "string" && raw.avatar.trim() ? raw.avatar.trim() : undefined,
    disabled: isDisconnected || isLocked,
    ...(isLocked
      ? { disabledReason: "This channel is locked by the Buffer plan." }
      : isDisconnected
        ? { disabledReason: "Needs reconnect in Buffer." }
        : {}),
    nativeAccountId: typeof raw.serviceId === "string" && raw.serviceId.trim() ? raw.serviceId.trim() : null,
    channelType,
    requiresReminder,
    defaultToReminders: Boolean(raw.metadata?.defaultToReminders)
  };
}

function mapBufferPost(raw: BufferRawPost): EnginePostDetails | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const status = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "";
  if (!id || !status) return null;
  const schedulingType = raw.schedulingType === "automatic" || raw.schedulingType === "notification"
    ? raw.schedulingType
    : null;
  const notificationStatus = raw.notificationStatus === "notified" || raw.notificationStatus === "markedAsPublished"
    ? raw.notificationStatus
    : null;

  let state: EnginePostDetails["state"];
  switch (status) {
    case "draft":
    case "needs_approval":
      state = "DRAFT";
      break;
    case "scheduled":
    case "sending":
      state = "QUEUE";
      break;
    case "sent":
      // Notification posts move to "sent" once the mobile reminder goes out; only markedAsPublished confirms live delivery.
      state = schedulingType === "notification" && notificationStatus !== "markedAsPublished"
        ? "QUEUE"
        : "PUBLISHED";
      break;
    case "error":
      state = "ERROR";
      break;
    default:
      return null;
  }

  const entry: EnginePostDetails = {
    id,
    state,
    schedulingType,
    notificationStatus
  };
  const releaseUrl = validateHttpReleaseUrl(raw.externalLink);
  const publishDate = validateIsoTimestamp(raw.sentAt) || validateIsoTimestamp(raw.dueAt);
  if (releaseUrl) entry.releaseUrl = releaseUrl;
  if (publishDate) entry.publishDate = publishDate;
  if (state === "ERROR" && isRecord(raw.error) && typeof raw.error.message === "string" && raw.error.message.trim()) {
    entry.error = raw.error.message.trim().slice(0, 4096);
  }
  return entry;
}

async function normalizeBufferImage(buffer: Buffer): Promise<{ bytes: Buffer; mimeType: string; extension: string } | null> {
  if (!buffer.length || buffer.length > MAX_BUFFER_INPUT_IMAGE_BYTES) return null;
  const probe = sharp(buffer, { failOn: "warning", limitInputPixels: MAX_BUFFER_IMAGE_PIXELS, animated: false });
  const metadata = await probe.metadata();
  if (!metadata.format || !["jpeg", "png", "webp"].includes(metadata.format)
    || (metadata.pages ?? 1) !== 1 || !metadata.width || !metadata.height) {
    return null;
  }
  // Force full decode verification so malformed images are rejected before upload.
  await probe.resize(1, 1, { fit: "inside" }).raw().toBuffer();
  const format = metadata.format as "jpeg" | "png" | "webp";
  if (buffer.length <= MAX_BUFFER_IMAGE_BYTES) {
    return {
      bytes: buffer,
      mimeType: `image/${format}`,
      extension: format === "jpeg" ? "jpg" : format
    };
  }
  // Downscale oversized source images (e.g., AI article hero URLs > 10 MiB) to fit Buffer's 10 MiB limit.
  let edge = Math.min(4096, Math.max(metadata.width, metadata.height));
  while (edge >= 256) {
    const encoded = await sharp(buffer, { failOn: "warning", limitInputPixels: MAX_BUFFER_IMAGE_PIXELS, animated: false })
      .rotate()
      .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
    if (encoded.length <= MAX_BUFFER_IMAGE_BYTES) {
      return { bytes: encoded, mimeType: "image/jpeg", extension: "jpg" };
    }
    edge = Math.floor(edge * 0.78);
  }
  return null;
}

export class BufferAdapter implements PublishingEngineAdapter {
  readonly id: string;
  readonly type = "buffer" as const;
  readonly label: string;
  readonly capabilities: EngineCapabilities = {
    supportsDirectOAuth: false,
    supportsRejectionStatus: false,
    maxImageBytes: MAX_BUFFER_IMAGE_BYTES,
    maxVideoBytes: MAX_BUFFER_VIDEO_BYTES,
    unattachedMediaTtlMs: BUFFER_UNATTACHED_TTL_MS
  };

  private readonly apiUrl: string;
  private readonly uploadUrl: string;
  private cachedOrganizationId: string | null;

  constructor(private readonly config: BufferEngineConfig) {
    this.id = config.id;
    this.label = config.label;
    this.apiUrl = (config.apiUrl || DEFAULT_BUFFER_API_URL).trim().replace(/\/+$/, "");
    this.uploadUrl = (config.uploadUrl || DEFAULT_BUFFER_UPLOAD_URL).trim().replace(/\/+$/, "");
    this.cachedOrganizationId = config.organizationId?.trim() || null;
  }

  getUiUrl(): string | null {
    return (this.config.uiUrl || DEFAULT_BUFFER_UI_URL).trim().replace(/\/+$/, "") || null;
  }

  isOAuthConfigured(): boolean {
    return false;
  }

  getTrustedMediaUrl(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl);
      if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password
        || rawUrl.includes(this.config.apiKey) || decodeURIComponent(rawUrl).includes(this.config.apiKey)) {
        throw new Error();
      }
      const explicitOrigins = this.config.mediaOrigins?.filter(Boolean);
      const allowedOrigins = explicitOrigins?.length
        ? explicitOrigins.map((origin) => {
          const parsedOrigin = new URL(origin);
          if (!/^https?:$/.test(parsedOrigin.protocol) || parsedOrigin.username || parsedOrigin.password
            || parsedOrigin.pathname !== "/" || parsedOrigin.search || parsedOrigin.hash) throw new Error();
          return parsedOrigin.origin;
        })
        : [
          "https://buffer-media-uploads.s3.amazonaws.com",
          "https://cdn.buffer.com",
          new URL(this.uploadUrl).origin
        ];
      if (!allowedOrigins.includes(parsed.origin)) throw new Error();
      return parsed.href;
    } catch {
      throw new PublishingEngineError("Buffer returned an untrusted media URL. Ask an administrator to check BUFFER_MEDIA_ORIGINS.", 502);
    }
  }

  private async graphql<Data>(
    query: string,
    variables?: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 20_000
  ): Promise<{ data?: Data; errors?: Array<{ message?: string }>; retryAfterSeconds?: number }> {
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetch(this.apiUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(variables ? { query, variables } : { query }),
        cache: "no-store",
        redirect: "error",
        signal: requestSignal
      });
    } catch {
      throw new PublishingEngineError("Could not reach Buffer API. Please try again.", 502);
    }

    const retryAfterSeconds = parseRetryAfterSeconds(response.headers);
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw new PublishingEngineError(
        "Buffer API rate limit reached. Retrying automatically later.",
        429,
        retryAfterSeconds ?? 120
      );
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new PublishingEngineError("Buffer API authentication failed. Check BUFFER_API_KEY and required scopes.", response.status);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new PublishingEngineError(`Buffer API error (HTTP ${response.status}).`, response.status);
    }

    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body)) {
      throw new PublishingEngineError("Buffer API returned an invalid response.", 502);
    }
    const errors = Array.isArray(body.errors)
      ? body.errors.filter(isRecord).map((entry) => ({ message: typeof entry.message === "string" ? entry.message : undefined }))
      : undefined;
    return {
      data: body.data as Data | undefined,
      errors,
      retryAfterSeconds
    };
  }

  private async resolveOrganizationId(signal?: AbortSignal): Promise<string> {
    if (this.cachedOrganizationId) return this.cachedOrganizationId;
    const result = await this.graphql<{ account?: { organizations?: Array<{ id?: unknown }> } }>(
      "query GetOrganizations { account { organizations { id } } }",
      undefined,
      signal,
      15_000
    );
    const orgs = (result.data?.account?.organizations ?? [])
      .map((org) => (typeof org?.id === "string" ? org.id.trim() : ""))
      .filter(Boolean);
    if (orgs.length === 1) {
      this.cachedOrganizationId = orgs[0];
      return orgs[0];
    }
    if (orgs.length === 0) {
      throw new PublishingEngineError("No Buffer organization was found for this API key.", 502);
    }
    throw new PublishingEngineError(
      "Multiple Buffer organizations belong to this account. Set BUFFER_ORGANIZATION_ID on the server.",
      503
    );
  }

  async listChannels(signal?: AbortSignal): Promise<{ accounts: EngineChannel[]; error?: string }> {
    try {
      const organizationId = await this.resolveOrganizationId(signal);
      const result = await this.graphql<{ channels?: BufferRawChannel[] }>(
        `query GetChannels($organizationId: OrganizationId!) {
          channels(input: { organizationId: $organizationId }) {
            ${CHANNEL_FIELDS}
          }
        }`,
        { organizationId },
        signal,
        15_000
      );
      if (result.errors?.length && !Array.isArray(result.data?.channels)) {
        return { accounts: [], error: result.errors[0]?.message || "Buffer could not list channels." };
      }
      const rawChannels = Array.isArray(result.data?.channels) ? result.data.channels : [];
      const accounts = rawChannels
        .map(mapBufferChannel)
        .filter((channel): channel is EngineChannel => channel !== null);
      return { accounts };
    } catch (error) {
      return {
        accounts: [],
        error: error instanceof Error ? error.message : "Could not connect to Buffer."
      };
    }
  }

  async getChannel(externalId: string, signal?: AbortSignal): Promise<EngineChannel | null> {
    const result = await this.graphql<{ channel?: BufferRawChannel | null }>(
      `query GetChannel($id: ChannelId!) {
        channel(input: { id: $id }) {
          ${CHANNEL_FIELDS}
        }
      }`,
      { id: externalId },
      signal,
      15_000
    );
    if (!result.data?.channel) return null;
    return mapBufferChannel(result.data.channel);
  }

  private parseUploadAssetResponse(data: unknown): EngineMediaReceipt {
    if (!isRecord(data) || typeof data.id !== "string" || !data.id.trim() || data.id.length > 191
      || typeof data.source !== "string" || !data.source.trim() || data.source.length > 4096
      || (data.status !== undefined && data.status !== "ready")) {
      throw new PublishingEngineError("Buffer returned an invalid or unfinished media upload response.");
    }
    return {
      externalMediaId: data.id.trim(),
      externalUrl: this.getTrustedMediaUrl(data.source.trim()),
      expiresAt: new Date(Date.now() + BUFFER_UNATTACHED_TTL_MS).toISOString()
    };
  }

  private async uploadSingleTus(
    body: Blob | Uint8Array,
    byteLength: number,
    filename: string,
    organizationId: string,
    signal: AbortSignal
  ): Promise<EngineMediaReceipt> {
    const response = await fetch(`${this.uploadUrl}/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Tus-Resumable": "1.0.0",
        "Content-Type": "application/offset+octet-stream",
        "Upload-Length": String(byteLength),
        "Upload-Metadata": encodeTusMetadata({ filename, organizationId })
      },
      body: body instanceof Blob ? body : new Uint8Array(body),
      redirect: "error",
      cache: "no-store",
      signal
    });
    if (response.status === 429) {
      const retryAfter = parseRetryAfterSeconds(response.headers);
      await response.body?.cancel().catch(() => undefined);
      throw new PublishingEngineError("Buffer upload rate limit reached. Try again shortly.", 429, retryAfter ?? 60);
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new PublishingEngineError("Buffer upload authorization failed. Check API key scopes (assets:write).", response.status);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new PublishingEngineError(`Buffer could not store the media (HTTP ${response.status}).`, response.status);
    }
    const payload: unknown = await response.json().catch(() => null);
    return this.parseUploadAssetResponse(payload);
  }

  async uploadImageBuffer(buffer: Buffer, _mimeType: string, filename: string, signal?: AbortSignal): Promise<EngineMediaReceipt | null> {
    try {
      signal?.throwIfAborted();
      const normalized = await normalizeBufferImage(buffer);
      if (!normalized) return null;
      const organizationId = await this.resolveOrganizationId(signal);
      const safeName = filename && /\.(?:jpg|jpeg|png|webp)$/i.test(filename)
        ? filename
        : `upload.${normalized.extension}`;
      const uploadSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000);
      return await this.uploadSingleTus(normalized.bytes, normalized.bytes.byteLength, safeName, organizationId, uploadSignal);
    } catch {
      console.error("[buffer] image validation or upload failed");
      return null;
    }
  }

  async uploadImage(imageUrl: string, signal?: AbortSignal): Promise<EngineMediaReceipt | null> {
    try {
      signal?.throwIfAborted();
      let buffer: Buffer;
      if (imageUrl.startsWith("data:")) {
        if (imageUrl.length > 4 * Math.ceil(MAX_BUFFER_INPUT_IMAGE_BYTES / 3) + 64) return null;
        const match = imageUrl.match(/^data:image\/(?:jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
        if (!match) return null;
        buffer = Buffer.from(match[1], "base64");
      } else {
        const res = await fetch(imageUrl, {
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)
        });
        if (!res.ok || !res.body) return null;
        if (Number(res.headers.get("content-length")) > MAX_BUFFER_INPUT_IMAGE_BYTES) {
          await res.body.cancel().catch(() => undefined);
          return null;
        }
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > MAX_BUFFER_INPUT_IMAGE_BYTES) {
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
      console.error("[buffer] image fetch or upload failed");
      return null;
    }
  }

  async uploadVideoFile(filePath: string, signal?: AbortSignal): Promise<EngineMediaReceipt> {
    const uploadSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(600_000)]);
    try {
      uploadSignal.throwIfAborted();
      const details = await stat(filePath);
      if (!details.isFile() || details.size <= 0 || details.size > MAX_BUFFER_VIDEO_BYTES) {
        throw new PublishingEngineError("The video size is outside Buffer upload limits.", 400);
      }
      const organizationId = await this.resolveOrganizationId(uploadSignal);
      const filename = "video.mp4";
      if (details.size <= BUFFER_SINGLE_UPLOAD_MAX_BYTES) {
        const blob = await openAsBlob(filePath, { type: "video/mp4" });
        return await this.uploadSingleTus(blob, details.size, filename, organizationId, uploadSignal);
      }

      // Files over 95 MiB use tus resumable chunked uploads (< 100 MiB per request).
      const createResponse = await fetch(`${this.uploadUrl}/uploads`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": String(details.size),
          "Upload-Metadata": encodeTusMetadata({ filename, organizationId })
        },
        redirect: "error",
        cache: "no-store",
        signal: uploadSignal
      });
      if (!createResponse.ok) {
        const retryAfter = parseRetryAfterSeconds(createResponse.headers);
        await createResponse.body?.cancel().catch(() => undefined);
        throw new PublishingEngineError(
          `Buffer could not initialize video upload (HTTP ${createResponse.status}).`,
          createResponse.status,
          retryAfter
        );
      }
      const rawLocation = createResponse.headers.get("location")?.trim() || "";
      await createResponse.body?.cancel().catch(() => undefined);
      const uploadOrigin = new URL(this.uploadUrl).origin;
      const chunkUrl = new URL(rawLocation, this.uploadUrl);
      if (!rawLocation || chunkUrl.origin !== uploadOrigin || chunkUrl.username || chunkUrl.password) {
        throw new PublishingEngineError("Buffer returned an invalid resumable upload URL.", 502);
      }

      const fileHandle = await open(filePath, "r");
      let offset = 0;
      let finalPayload: unknown = null;
      try {
        while (offset < details.size) {
          uploadSignal.throwIfAborted();
          const remaining = details.size - offset;
          const length = Math.min(BUFFER_TUS_CHUNK_BYTES, remaining);
          const buffer = Buffer.allocUnsafe(length);
          let filled = 0;
          while (filled < length) {
            const { bytesRead } = await fileHandle.read(buffer, filled, length - filled, offset + filled);
            if (bytesRead <= 0) throw new PublishingEngineError("Unexpected end of video file during upload.", 500);
            filled += bytesRead;
          }
          const patchResponse = await fetch(chunkUrl.href, {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${this.config.apiKey}`,
              "Tus-Resumable": "1.0.0",
              "Content-Type": "application/offset+octet-stream",
              "Upload-Offset": String(offset)
            },
            body: new Uint8Array(buffer),
            redirect: "error",
            cache: "no-store",
            signal: uploadSignal
          });
          if (!patchResponse.ok) {
            const retryAfter = parseRetryAfterSeconds(patchResponse.headers);
            await patchResponse.body?.cancel().catch(() => undefined);
            throw new PublishingEngineError(
              `Buffer video chunk upload failed (HTTP ${patchResponse.status}).`,
              patchResponse.status,
              retryAfter
            );
          }
          offset += length;
          if (offset >= details.size) {
            finalPayload = await patchResponse.json().catch(() => null);
          } else {
            await patchResponse.body?.cancel().catch(() => undefined);
          }
        }
      } finally {
        await fileHandle.close();
      }
      return this.parseUploadAssetResponse(finalPayload);
    } catch (error) {
      if (error instanceof PublishingEngineError) throw error;
      throw new PublishingEngineError("The video could not be stored in Buffer. Try uploading again.");
    }
  }

  private buildCreatePostInput(
    req: EnginePublishRequest,
    assets: Array<{ image?: { id: string }; video?: { id: string } }>
  ): Record<string, unknown> {
    const platform = normalizeSocialPlatform(req.platform || req.rawProvider || "x") || "x";
    const channelType = req.channelType?.toLowerCase() ?? null;
    const schedulingType = req.requiresReminder
      || (platform === "instagram" && channelType === "profile")
      || (platform === "facebook" && channelType === "group")
      ? "notification"
      : "automatic";

    const publishMode = req.publishMode || "draft";
    const input: Record<string, unknown> = {
      channelId: req.externalAccountId,
      text: req.content,
      schedulingType
    };
    if (publishMode === "draft") {
      input.mode = "addToQueue";
      input.saveToDraft = true;
    } else if (publishMode === "schedule" && req.scheduledAt) {
      input.mode = "customScheduled";
      input.dueAt = req.scheduledAt;
    } else {
      input.mode = "shareNow";
    }
    if (assets.length) {
      input.assets = assets;
    }

    const metadata: Record<string, unknown> = {};
    if (platform === "youtube") {
      const categoryId = isValidYoutubeCategoryId(req.youtubeCategoryId)
        ? req.youtubeCategoryId.trim()
        : isValidYoutubeCategoryId(this.config.youtubeDefaultCategoryId)
          ? this.config.youtubeDefaultCategoryId.trim()
          : DEFAULT_YOUTUBE_CATEGORY_ID;
      metadata.youtube = {
        title: req.title?.trim() || "",
        categoryId,
        type: "regularVideo",
        privacy: "public"
      };
    } else if (platform === "instagram") {
      metadata.instagram = {
        type: req.uploadedMedia ? "reel" : "post",
        shouldShareToFeed: true
      };
    } else if (platform === "tiktok" && req.title?.trim()) {
      metadata.tiktok = {
        title: req.title.trim()
      };
    } else if (platform === "facebook") {
      metadata.facebook = {
        type: "post"
      };
    }
    if (Object.keys(metadata).length) {
      input.metadata = metadata;
    }
    return input;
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

    const assets: Array<{ image?: { id: string }; video?: { id: string } }> = [];
    if (req.uploadedMedia) {
      if (!req.uploadedMedia.id.trim() || req.uploadedMedia.id.length > 191) {
        return { success: false, error: "The uploaded video reference is invalid. Upload it again. No draft was created." };
      }
      assets.push({ video: { id: req.uploadedMedia.id.trim() } });
    } else if (req.uploadedImages?.length) {
      for (const image of req.uploadedImages) {
        if (!image.id.trim() || image.id.length > 191) {
          return { success: false, error: "The uploaded image references are invalid. Upload them again. No draft was created." };
        }
        assets.push({ image: { id: image.id.trim() } });
      }
    } else if (req.imageUrl) {
      const uploaded = await this.uploadImage(req.imageUrl);
      if (!uploaded) {
        return { success: false, error: "The post image could not be uploaded to Buffer. No draft was created for this account." };
      }
      assets.push({ image: { id: uploaded.externalMediaId } });
    }

    const input = this.buildCreatePostInput(req, assets);
    let response: Response;
    try {
      response = await fetch(this.apiUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          query: `mutation CreatePost($input: CreatePostInput!) {
            createPost(input: $input) {
              ... on PostActionSuccess {
                post {
                  id
                  status
                }
              }
              ... on MutationError {
                message
              }
            }
          }`,
          variables: { input }
        }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(25_000)
      });
    } catch {
      return {
        success: false,
        uncertain: true,
        error: "The connection to Buffer was interrupted. Check Buffer before retrying this post."
      };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { success: false, error: `Buffer API error (${response.status}). The post could not be created.` };
    }

    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body)) {
      return { success: false, error: "Buffer returned an invalid response. No post was created." };
    }
    if (Array.isArray(body.errors) && body.errors.length) {
      const message = isRecord(body.errors[0]) && typeof body.errors[0].message === "string"
        ? body.errors[0].message
        : "Buffer refused the post.";
      return { success: false, error: message };
    }
    const payload = isRecord(body.data) && isRecord(body.data.createPost) ? body.data.createPost : null;
    if (payload && isRecord(payload.post) && typeof payload.post.id === "string" && payload.post.id.trim()) {
      return { success: true, postId: payload.post.id.trim() };
    }
    if (payload && typeof payload.message === "string" && payload.message.trim()) {
      return { success: false, error: payload.message.trim() };
    }
    return {
      success: true,
      warning: "Buffer accepted the post but returned no post ID, so publication tracking is unavailable."
    };
  }

  private async fetchPostsByAliases(postIds: string[]): Promise<{ details: Map<string, EnginePostDetails>; retryAfterSeconds?: number }> {
    const details = new Map<string, EnginePostDetails>();
    let retryAfterSeconds: number | undefined;
    for (let offset = 0; offset < postIds.length; offset += BUFFER_ALIAS_BATCH_SIZE) {
      const batch = postIds.slice(offset, offset + BUFFER_ALIAS_BATCH_SIZE);
      const variableDefs = batch.map((_, index) => `$id${index}: PostId!`).join(", ");
      const selections = batch.map((_, index) => `p${index}: post(input: { id: $id${index} }) { ${POST_FIELDS} }`).join("\n");
      const variables: Record<string, string> = {};
      batch.forEach((id, index) => { variables[`id${index}`] = id; });
      const result = await this.graphql<Record<string, BufferRawPost | null>>(
        `query GetPostsByIds(${variableDefs}) { ${selections} }`,
        variables,
        undefined,
        20_000
      );
      if (result.retryAfterSeconds) retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, result.retryAfterSeconds);
      if (result.data) {
        for (const value of Object.values(result.data)) {
          if (!value || !isRecord(value)) continue;
          const mapped = mapBufferPost(value);
          if (mapped) details.set(mapped.id, mapped);
        }
      }
      // If a deleted post caused GraphQL non-null bubbling and left sibling IDs missing, probe remaining individually.
      if (result.errors?.length && batch.length > 1) {
        for (const id of batch) {
          if (details.has(id)) continue;
          try {
            const single = await this.graphql<{ post?: BufferRawPost | null }>(
              `query GetSinglePost($id: PostId!) { post(input: { id: $id }) { ${POST_FIELDS} } }`,
              { id },
              undefined,
              15_000
            );
            if (single.retryAfterSeconds) retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, single.retryAfterSeconds);
            const mapped = single.data?.post ? mapBufferPost(single.data.post) : null;
            if (mapped) details.set(mapped.id, mapped);
          } catch (error) {
            if (error instanceof PublishingEngineError && error.status === 429) throw error;
            // Deleted or inaccessible post stays absent so tracking can postpone safely.
          }
        }
      }
    }
    return { details, retryAfterSeconds };
  }

  async fetchPostDetails(
    postIds: string[],
    _range: { startDate: Date; endDate: Date },
    options?: { externalAccountIds?: string[] }
  ): Promise<EnginePostDetailsResult> {
    const details = new Map<string, EnginePostDetails>();
    if (!postIds.length) return { details };

    const requestedIds = new Set(postIds);
    let retryAfterSeconds: number | undefined;
    const channelIds = [...new Set((options?.externalAccountIds ?? []).filter(Boolean))];
    if (channelIds.length) {
      const organizationId = await this.resolveOrganizationId();
      const result = await this.graphql<{
        posts?: { edges?: Array<{ node?: BufferRawPost | null }> };
      }>(
        `query GetPostsForChannels($organizationId: OrganizationId!, $channelIds: [ChannelId!]) {
          posts(first: 50, input: { organizationId: $organizationId, filter: { channelIds: $channelIds } }) {
            edges {
              node {
                ${POST_FIELDS}
              }
            }
          }
        }`,
        { organizationId, channelIds },
        undefined,
        20_000
      );
      if (result.retryAfterSeconds) retryAfterSeconds = result.retryAfterSeconds;
      for (const edge of result.data?.posts?.edges ?? []) {
        if (!edge?.node) continue;
        const mapped = mapBufferPost(edge.node);
        if (mapped && requestedIds.has(mapped.id)) {
          details.set(mapped.id, mapped);
        }
      }
    }

    const missingIds = postIds.filter((id) => !details.has(id));
    if (missingIds.length) {
      const fallback = await this.fetchPostsByAliases(missingIds);
      for (const [id, entry] of fallback.details) details.set(id, entry);
      if (fallback.retryAfterSeconds) {
        retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, fallback.retryAfterSeconds);
      }
    }
    return { details, retryAfterSeconds };
  }
}
