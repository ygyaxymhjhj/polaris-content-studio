import type { PostPublishMode } from "../post-types";
import type { PublishingEngineType, SocialPlatform } from "../types";

export const DEFAULT_POSTIZ_ENGINE_ID = "postiz-default";
export const DEFAULT_BUFFER_ENGINE_ID = "buffer-default";
export const ENGINE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface EngineCapabilities {
  supportsDirectOAuth: boolean;
  supportsRejectionStatus: boolean;
  maxImageBytes: number;
  maxVideoBytes: number;
  /** Milliseconds an unattached uploaded asset remains valid on the engine, or null if persistent. */
  unattachedMediaTtlMs: number | null;
}

export interface PostizEngineConfig {
  id: string;
  type: "postiz";
  label: string;
  apiUrl: string;
  apiKey: string;
  jwtSecret?: string;
  uiUrl?: string;
  mediaOrigins?: string[];
}

export interface BufferEngineConfig {
  id: string;
  type: "buffer";
  label: string;
  apiKey: string;
  organizationId?: string;
  apiUrl?: string;
  uploadUrl?: string;
  uiUrl?: string;
  mediaOrigins?: string[];
  youtubeDefaultCategoryId?: string;
}

export type PublishingEngineConfig = PostizEngineConfig | BufferEngineConfig;

export interface EngineChannel {
  externalId: string;
  name: string;
  handle?: string | null;
  platform: SocialPlatform | null;
  rawProvider: string;
  picture?: string;
  disabled: boolean;
  disabledReason?: string;
  nativeAccountId?: string | null;
  channelType?: string | null;
  requiresReminder?: boolean;
  defaultToReminders?: boolean;
}

export interface EngineMediaReceipt {
  externalMediaId: string;
  externalUrl: string;
  expiresAt?: string | null;
}

export interface EnginePublishRequest {
  externalAccountId: string;
  title?: string;
  content: string;
  imageUrl?: string;
  uploadedMedia?: { id: string; path: string };
  uploadedImages?: Array<{ id: string; path: string }>;
  platform?: string;
  rawProvider?: string;
  channelType?: string | null;
  requiresReminder?: boolean;
  youtubeCategoryId?: string | null;
  publishMode?: PostPublishMode;
  scheduledAt?: string;
}

export interface EngineStrictDraftResult {
  success: boolean;
  postId?: string;
  error?: string;
  warning?: string;
  /** True when the create call failed at the transport layer and upstream creation is uncertain. */
  uncertain?: boolean;
}

export interface EnginePostDetails {
  id: string;
  state: "DRAFT" | "QUEUE" | "PUBLISHED" | "ERROR";
  saveAction?: "pass" | "update" | "draft" | "schedule" | "now" | null;
  group?: string;
  releaseUrl?: string;
  publishDate?: string;
  error?: string;
  notificationStatus?: "notified" | "markedAsPublished" | null;
  schedulingType?: "automatic" | "notification" | null;
}

export interface EnginePostDetailsResult {
  details: Map<string, EnginePostDetails>;
  retryAfterSeconds?: number;
}

export class PublishingEngineError extends Error {
  constructor(
    message: string,
    public readonly status: number = 502,
    public readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "PublishingEngineError";
  }
}

export interface PublishingEngineAdapter {
  readonly id: string;
  readonly type: PublishingEngineType;
  readonly label: string;
  readonly capabilities: EngineCapabilities;
  getUiUrl(): string | null;
  isOAuthConfigured(): boolean;
  getTrustedMediaUrl(rawUrl: string): string;
  listChannels(signal?: AbortSignal): Promise<{ accounts: EngineChannel[]; error?: string }>;
  getChannel?(externalId: string, signal?: AbortSignal): Promise<EngineChannel | null>;
  createAuthorizationUrl?(provider: SocialPlatform | "linkedin-page", redirectUrl: string): Promise<string>;
  uploadImage(imageUrl: string, signal?: AbortSignal): Promise<EngineMediaReceipt | null>;
  uploadImageBuffer(buffer: Buffer, mimeType: string, filename: string, signal?: AbortSignal): Promise<EngineMediaReceipt | null>;
  uploadVideoFile(filePath: string, signal?: AbortSignal): Promise<EngineMediaReceipt>;
  createStrictDraft(req: EnginePublishRequest): Promise<EngineStrictDraftResult>;
  fetchPostDetails(
    postIds: string[],
    range: { startDate: Date; endDate: Date },
    options?: { externalAccountIds?: string[] }
  ): Promise<EnginePostDetailsResult>;
}
