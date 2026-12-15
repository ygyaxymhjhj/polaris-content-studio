import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { database } from "@/lib/project-db";
import { getTrustedPostizMediaUrl } from "@/lib/postiz";
import { getPublishingEngine, getTrustedEngineMediaUrl } from "@/lib/publishing-engines/registry";
import { DEFAULT_POSTIZ_ENGINE_ID, PublishingEngineError } from "@/lib/publishing-engines/types";
import { parsePostTimestamp } from "@/lib/post-types";

export type MediaKind = "image" | "video";

export interface StoredMediaEngineUpload {
  mediaKind: MediaKind;
  mediaId: string;
  engineId: string;
  ownerUserId: string;
  externalMediaId: string;
  externalUrl: string;
  expiresAt: string | null;
}

type SqlExecutor = Pick<PoolConnection, "execute">;

const utc = (date: Date) => date.toISOString().slice(0, 23).replace("T", " ");
const MAX_RELAY_IMAGE_BYTES = 30 * 1024 * 1024;
const MAX_RELAY_VIDEO_BYTES = 500 * 1024 * 1024;
const EXPIRY_SAFETY_MARGIN_MS = 10 * 60_000;

function mapRow(row: RowDataPacket): StoredMediaEngineUpload {
  return {
    mediaKind: row.media_kind === "video" ? "video" : "image",
    mediaId: String(row.media_id),
    engineId: String(row.engine_id),
    ownerUserId: String(row.owner_user_id),
    externalMediaId: String(row.external_media_id),
    externalUrl: String(row.external_url),
    expiresAt: parsePostTimestamp(row.expires_at ? String(row.expires_at) : null)?.toISOString() ?? null
  };
}

export function isMediaReceiptExpired(receipt: Pick<StoredMediaEngineUpload, "expiresAt">, marginMs = EXPIRY_SAFETY_MARGIN_MS): boolean {
  if (!receipt.expiresAt) return false;
  const expiry = Date.parse(receipt.expiresAt);
  return Number.isFinite(expiry) && expiry <= Date.now() + marginMs;
}

export async function recordMediaEngineUpload(
  input: StoredMediaEngineUpload,
  connection?: SqlExecutor
): Promise<void> {
  const expiresAt = input.expiresAt && Number.isFinite(Date.parse(input.expiresAt))
    ? utc(new Date(input.expiresAt))
    : null;
  await (connection ?? database()).execute(
    `INSERT INTO media_engine_uploads
       (media_kind, media_id, engine_id, owner_user_id, external_media_id, external_url, expires_at)
     VALUES (?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE
       external_media_id=VALUES(external_media_id),
       external_url=VALUES(external_url),
       expires_at=VALUES(expires_at)`,
    [
      input.mediaKind,
      input.mediaId,
      input.engineId,
      input.ownerUserId,
      input.externalMediaId,
      input.externalUrl,
      expiresAt
    ]
  );
}

export async function listMediaEngineUploads(
  ownerUserId: string,
  mediaKind: MediaKind,
  mediaId: string,
  connection?: SqlExecutor
): Promise<StoredMediaEngineUpload[]> {
  const [rows] = await (connection ?? database()).execute<RowDataPacket[]>(
    `SELECT media_kind, media_id, engine_id, owner_user_id, external_media_id, external_url, expires_at
       FROM media_engine_uploads
      WHERE owner_user_id=? AND media_kind=? AND media_id=?`,
    [ownerUserId, mediaKind, mediaId]
  );
  return rows.map(mapRow);
}

export async function resolvePreviewUrlForMedia(
  ownerUserId: string,
  mediaKind: MediaKind,
  mediaId: string,
  legacyFallback?: { postizPath: string }
): Promise<string> {
  const receipts = await listMediaEngineUploads(ownerUserId, mediaKind, mediaId);
  // Prefer persistent receipts first, then any non-expired receipt on a configured engine.
  const ordered = [
    ...receipts.filter((receipt) => !receipt.expiresAt),
    ...receipts.filter((receipt) => receipt.expiresAt && !isMediaReceiptExpired(receipt, 0))
  ];
  for (const receipt of ordered) {
    try {
      return getTrustedEngineMediaUrl(receipt.engineId, receipt.externalUrl);
    } catch {
      // Try next valid receipt.
    }
  }
  if (!receipts.length && legacyFallback?.postizPath) {
    try {
      return getTrustedPostizMediaUrl(legacyFallback.postizPath);
    } catch {
      // Fall through if the default Postiz isn't configured but another engine holds the URL.
    }
  }
  throw new PublishingEngineError("Media preview is unavailable. Ask an administrator to check trusted media origins.", 503);
}

async function fetchBoundedImageBytes(url: string, signal?: AbortSignal): Promise<Buffer> {
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
  const response = await fetch(url, { redirect: "error", cache: "no-store", signal: requestSignal });
  if (!response.ok || !response.body) {
    throw new PublishingEngineError(`Could not read source image for cross-engine relay (HTTP ${response.status}).`, 502);
  }
  if (Number(response.headers.get("content-length")) > MAX_RELAY_IMAGE_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new PublishingEngineError("Source image exceeds cross-engine relay size limit.", 413);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RELAY_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new PublishingEngineError("Source image exceeds cross-engine relay size limit.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

async function downloadVideoToTempFile(url: string, tempFilePath: string, signal?: AbortSignal): Promise<void> {
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000);
  const response = await fetch(url, { redirect: "error", cache: "no-store", signal: requestSignal });
  if (!response.ok || !response.body) {
    throw new PublishingEngineError(`Could not read source video for cross-engine relay (HTTP ${response.status}).`, 502);
  }
  if (Number(response.headers.get("content-length")) > MAX_RELAY_VIDEO_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new PublishingEngineError("Source video exceeds cross-engine relay size limit.", 413);
  }
  let downloaded = 0;
  const boundedStream = Readable.from(async function* () {
    const reader = response.body!.getReader();
    try {
      while (true) {
        requestSignal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        downloaded += value.byteLength;
        if (downloaded > MAX_RELAY_VIDEO_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new PublishingEngineError("Source video exceeds cross-engine relay size limit.", 413);
        }
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }());
  const writer = createWriteStream(tempFilePath, { mode: 0o600 });
  await pipeline(boundedStream, writer, { signal: requestSignal });
}

/**
 * Ensures the given image or video exists on `targetEngineId`.
 * Reuses an existing valid receipt when available; otherwise streams from another configured
 * engine's trusted media URL into `targetEngineId` and caches the new receipt immediately.
 */
export async function ensureMediaOnEngine(options: {
  ownerUserId: string;
  mediaKind: MediaKind;
  mediaId: string;
  targetEngineId: string;
  legacyReceipt?: { postizMediaId: string; postizPath: string };
  filename?: string;
  signal?: AbortSignal;
}): Promise<{ id: string; path: string }> {
  const targetEngine = getPublishingEngine(options.targetEngineId);
  if (!targetEngine) {
    throw new PublishingEngineError("Target publishing engine is not configured.", 503);
  }

  const receipts = await listMediaEngineUploads(options.ownerUserId, options.mediaKind, options.mediaId);
  const existing = receipts.find((receipt) => receipt.engineId === options.targetEngineId && !isMediaReceiptExpired(receipt));
  if (existing) {
    return {
      id: existing.externalMediaId,
      path: targetEngine.getTrustedMediaUrl(existing.externalUrl)
    };
  }

  // Legacy Postiz receipts stored only on image_uploads / video_uploads work directly for postiz-default.
  if (!receipts.length && options.targetEngineId === DEFAULT_POSTIZ_ENGINE_ID && options.legacyReceipt?.postizMediaId && options.legacyReceipt?.postizPath) {
    try {
      const trusted = targetEngine.getTrustedMediaUrl(options.legacyReceipt.postizPath);
      return { id: options.legacyReceipt.postizMediaId, path: trusted };
    } catch {
      // Legacy receipt might belong to a non-Postiz primary upload (e.g., Buffer-only setup); fall through to relay.
    }
  }

  // Pick a valid non-expired source receipt from another engine to stream-relay.
  const sourceCandidates: Array<{ engineId: string; externalUrl: string }> = [
    ...receipts.filter((receipt) => !receipt.expiresAt),
    ...receipts.filter((receipt) => receipt.expiresAt && !isMediaReceiptExpired(receipt, 0))
  ];
  if (!receipts.length && options.legacyReceipt?.postizPath) {
    sourceCandidates.push({ engineId: DEFAULT_POSTIZ_ENGINE_ID, externalUrl: options.legacyReceipt.postizPath });
  }

  let sourceUrl: string | null = null;
  for (const candidate of sourceCandidates) {
    try {
      sourceUrl = getTrustedEngineMediaUrl(candidate.engineId, candidate.externalUrl);
      break;
    } catch {
      // Try next candidate.
    }
  }
  if (!sourceUrl) {
    throw new PublishingEngineError("The media attachment is unavailable or expired on the publishing engine. Please upload it again.", 410);
  }

  if (options.mediaKind === "image") {
    const bytes = await fetchBoundedImageBytes(sourceUrl, options.signal);
    const uploaded = await targetEngine.uploadImageBuffer(bytes, "", options.filename || "image.jpg", options.signal);
    if (!uploaded) {
      throw new PublishingEngineError("Could not transfer the image to the target publishing engine.", 502);
    }
    const trustedTargetUrl = targetEngine.getTrustedMediaUrl(uploaded.externalUrl);
    await recordMediaEngineUpload({
      mediaKind: "image",
      mediaId: options.mediaId,
      engineId: options.targetEngineId,
      ownerUserId: options.ownerUserId,
      externalMediaId: uploaded.externalMediaId,
      externalUrl: trustedTargetUrl,
      expiresAt: uploaded.expiresAt ?? null
    });
    return { id: uploaded.externalMediaId, path: trustedTargetUrl };
  }

  // Video relay streams through a scoped 0700 temp folder and removes it immediately after upload.
  const spoolRoot = resolve(process.env.VIDEO_PROCESSING_DIRECTORY?.trim() || join(process.cwd(), ".data", "video-processing"));
  const relayDir = join(spoolRoot, `relay-${randomUUID()}`);
  const relayFile = join(relayDir, "video.mp4");
  await mkdir(spoolRoot, { recursive: true, mode: 0o700 });
  await mkdir(relayDir, { mode: 0o700 });
  try {
    await downloadVideoToTempFile(sourceUrl, relayFile, options.signal);
    await chmod(relayFile, 0o600);
    const uploaded = await targetEngine.uploadVideoFile(relayFile, options.signal);
    const trustedTargetUrl = targetEngine.getTrustedMediaUrl(uploaded.externalUrl);
    await recordMediaEngineUpload({
      mediaKind: "video",
      mediaId: options.mediaId,
      engineId: options.targetEngineId,
      ownerUserId: options.ownerUserId,
      externalMediaId: uploaded.externalMediaId,
      externalUrl: trustedTargetUrl,
      expiresAt: uploaded.expiresAt ?? null
    });
    return { id: uploaded.externalMediaId, path: trustedTargetUrl };
  } finally {
    await rm(relayDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
