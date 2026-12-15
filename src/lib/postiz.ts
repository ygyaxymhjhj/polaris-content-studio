import type { SocialAccount, SocialPlatform } from "./types";
import type { PostPublishMode } from "./post-types";
import { getPostizApiBaseUrl, PostizAdapter } from "./publishing-engines/postiz-adapter";
import {
  DEFAULT_POSTIZ_ENGINE_ID,
  PublishingEngineError,
  type EnginePostDetails,
  type EngineStrictDraftResult,
  type PostizEngineConfig
} from "./publishing-engines/types";

export { getPostizApiBaseUrl };

export interface PostizConfig {
  apiUrl: string;
  apiKey: string;
}

export function getPostizConfig(): PostizConfig | null {
  const apiUrl = (process.env.POSTIZ_API_URL || "").trim().replace(/\/+$/, "");
  const apiKey = (process.env.POSTIZ_API_KEY || "").trim();
  if (!apiUrl || !apiKey) return null;
  return { apiUrl, apiKey };
}

function getDefaultPostizAdapter(): PostizAdapter | null {
  const config = getPostizConfig();
  if (!config) return null;
  const mediaOrigins = process.env.POSTIZ_MEDIA_ORIGINS?.trim()
    ? process.env.POSTIZ_MEDIA_ORIGINS.trim().split(/[\s,]+/).filter(Boolean)
    : undefined;
  const engineConfig: PostizEngineConfig = {
    id: DEFAULT_POSTIZ_ENGINE_ID,
    type: "postiz",
    label: (process.env.POSTIZ_ENGINE_LABEL || "").trim() || "Primary Console",
    apiUrl: config.apiUrl,
    apiKey: config.apiKey,
    jwtSecret: process.env.POSTIZ_JWT_SECRET?.trim() || undefined,
    uiUrl: (process.env.POSTIZ_UI_URL || "").trim().replace(/\/+$/, "") || undefined,
    mediaOrigins
  };
  return new PostizAdapter(engineConfig);
}

export function isPostizOAuthConfigured(): boolean {
  return Boolean(getPostizConfig() && process.env.POSTIZ_JWT_SECRET?.trim());
}

export class PostizConnectionError extends PublishingEngineError {
  constructor(message: string, status: number = 502) {
    super(message, status);
    this.name = "PostizConnectionError";
  }
}

function rethrowAsPostizError(error: unknown): never {
  if (error instanceof PostizConnectionError) throw error;
  if (error instanceof PublishingEngineError) throw new PostizConnectionError(error.message, error.status);
  throw error;
}

export async function createPostizAuthorizationUrl(provider: SocialPlatform | "linkedin-page", redirectUrl: string): Promise<string> {
  const adapter = getDefaultPostizAdapter();
  if (!adapter) {
    throw new PostizConnectionError("Postiz is not configured on the server. Set POSTIZ_API_URL and POSTIZ_API_KEY.", 503);
  }
  try {
    return await adapter.createAuthorizationUrl(provider, redirectUrl);
  } catch (error) {
    rethrowAsPostizError(error);
  }
}

/**
 * Browser-reachable Postiz base URL for the "connect a new channel" hand-off.
 * The server may reach Postiz via localhost while members browse over the LAN
 * address, so POSTIZ_UI_URL wins when set; otherwise POSTIZ_API_URL with an
 * "/api" suffix stripped is the best guess.
 */
export function getPostizUiUrl(): string | null {
  const explicit = (process.env.POSTIZ_UI_URL || "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const adapter = getDefaultPostizAdapter();
  return adapter ? adapter.getUiUrl() : null;
}

export async function fetchPostizIntegrations(): Promise<{ configured: boolean; accounts: SocialAccount[]; error?: string }> {
  const adapter = getDefaultPostizAdapter();
  if (!adapter) {
    return { configured: false, accounts: [] };
  }
  const result = await adapter.listChannels();
  const accounts: SocialAccount[] = result.accounts.map((channel) => ({
    id: channel.externalId,
    name: channel.name,
    identifier: channel.rawProvider,
    ...(channel.platform ? { platform: channel.platform } : {}),
    picture: channel.picture,
    disabled: channel.disabled
  }));
  return result.error ? { configured: true, accounts, error: result.error } : { configured: true, accounts };
}

export interface PostizPublishRequest {
  integrationId: string;
  title?: string;
  content: string;
  imageUrl?: string;
  uploadedMedia?: { id: string; path: string };
  uploadedImages?: Array<{ id: string; path: string }>;
  platform?: string;
  /** "draft" keeps the review hand-off; "schedule" and "now" publish from Postiz. */
  publishMode?: PostPublishMode;
  /** ISO UTC; required when publishMode is "schedule". */
  scheduledAt?: string;
}

/** Only server-registered media can become a preview redirect; never accept a browser-supplied URL. */
export function getTrustedPostizMediaUrl(path: string): string {
  const adapter = getDefaultPostizAdapter();
  if (!adapter) throw new PostizConnectionError("Postiz is not configured on the server.", 503);
  try {
    return adapter.getTrustedMediaUrl(path);
  } catch (error) {
    rethrowAsPostizError(error);
  }
}

/** File-backed Blob keeps the video off the JavaScript heap; no image helper behavior changes. */
export async function uploadVideoFileToPostiz(filePath: string, signal?: AbortSignal): Promise<{ id: string; path: string }> {
  const adapter = getDefaultPostizAdapter();
  if (!adapter) throw new PostizConnectionError("Postiz is not configured on the server.", 503);
  try {
    const receipt = await adapter.uploadVideoFile(filePath, signal);
    return { id: receipt.externalMediaId, path: receipt.externalUrl };
  } catch (error) {
    rethrowAsPostizError(error);
  }
}

export async function uploadImageToPostiz(imageUrl: string, signal?: AbortSignal): Promise<{ id: string; path: string } | null> {
  const adapter = getDefaultPostizAdapter();
  if (!adapter) return null;
  const receipt = await adapter.uploadImage(imageUrl, signal);
  return receipt ? { id: receipt.externalMediaId, path: receipt.externalUrl } : null;
}

export type PostizPostDetails = EnginePostDetails;

/**
 * Lists requested posts in the caller's complete date range; missing/unknown posts are omitted.
 */
export async function fetchPostizPostDetails(
  postIds: string[],
  range: { startDate: Date; endDate: Date }
): Promise<Map<string, PostizPostDetails>> {
  if (postIds.length === 0) return new Map();
  const adapter = getDefaultPostizAdapter();
  if (!adapter) {
    throw new PostizConnectionError("Postiz is not configured on the server.", 503);
  }
  try {
    const result = await adapter.fetchPostDetails(postIds, range);
    return result.details;
  } catch (error) {
    rethrowAsPostizError(error);
  }
}

/** Legacy status client: the last 30 days only; missing posts or connection errors return null. */
export async function fetchPostizPostStatus(postIds: string[]): Promise<Map<string, string | null>> {
  const statuses = new Map<string, string | null>(postIds.map((postId) => [postId, null]));
  if (postIds.length === 0) return statuses;
  const endDate = new Date();
  const startDate = new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000);
  try {
    const details = await fetchPostizPostDetails(postIds, { startDate, endDate });
    for (const postId of postIds) statuses.set(postId, details.get(postId)?.state ?? null);
  } catch {
    // Existing browser clients depend on null-on-error; workers must use the throwing details API.
  }
  return statuses;
}

export type StrictDraftResult = EngineStrictDraftResult;

/**
 * Hands one asset to Postiz and returns its id. The default remains a draft an administrator
 * promotes inside Postiz; callers that ask for schedule/now are responsible for the publish policy.
 */
export async function publishToPostiz(req: PostizPublishRequest): Promise<{ success: boolean; postId?: string; error?: string; warning?: string }> {
  const adapter = getDefaultPostizAdapter();
  if (!adapter) {
    return { success: false, error: "Postiz is not configured. Please set POSTIZ_API_URL and POSTIZ_API_KEY in environment." };
  }
  const result = await adapter.createStrictDraft({
    externalAccountId: req.integrationId,
    title: req.title,
    content: req.content,
    imageUrl: req.imageUrl,
    uploadedMedia: req.uploadedMedia,
    uploadedImages: req.uploadedImages,
    platform: req.platform,
    rawProvider: req.platform,
    publishMode: req.publishMode,
    scheduledAt: req.scheduledAt
  });
  return {
    success: result.success,
    ...(result.postId ? { postId: result.postId } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.warning ? { warning: result.warning } : {})
  };
}

/**
 * Creates a Postiz post for content that must not degrade silently.
 */
export async function createStrictDraft(req: PostizPublishRequest): Promise<StrictDraftResult> {
  const adapter = getDefaultPostizAdapter();
  if (!adapter) {
    return { success: false, error: "Postiz is not configured on the server. Set POSTIZ_API_URL and POSTIZ_API_KEY." };
  }
  return adapter.createStrictDraft({
    externalAccountId: req.integrationId,
    title: req.title,
    content: req.content,
    imageUrl: req.imageUrl,
    uploadedMedia: req.uploadedMedia,
    uploadedImages: req.uploadedImages,
    platform: req.platform,
    rawProvider: req.platform,
    publishMode: req.publishMode,
    scheduledAt: req.scheduledAt
  });
}
