import type { PublishingEngineType, SocialPlatform } from "./types";

export const DEFAULT_YOUTUBE_CATEGORY_ID = "22";

export const YOUTUBE_CATEGORIES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "1", label: "Film & Animation" },
  { id: "2", label: "Autos & Vehicles" },
  { id: "10", label: "Music" },
  { id: "15", label: "Pets & Animals" },
  { id: "17", label: "Sports" },
  { id: "19", label: "Travel & Events" },
  { id: "20", label: "Gaming" },
  { id: "22", label: "People & Blogs" },
  { id: "23", label: "Comedy" },
  { id: "24", label: "Entertainment" },
  { id: "25", label: "News & Politics" },
  { id: "26", label: "Howto & Style" },
  { id: "27", label: "Education" },
  { id: "28", label: "Science & Technology" },
  { id: "29", label: "Nonprofits & Activism" }
];

const YOUTUBE_CATEGORY_ID_SET = new Set(YOUTUBE_CATEGORIES.map((category) => category.id));

export function isValidYoutubeCategoryId(value: string | null | undefined): value is string {
  return typeof value === "string" && YOUTUBE_CATEGORY_ID_SET.has(value.trim());
}

/**
 * Client-safe types for manual posts. Kept out of the storage layer so browser components can
 * import them without pulling mysql2 into the bundle.
 */

export const POST_TARGET_STATUSES = ["not_started", "submitting", "accepted", "rejected", "failed", "pending_unknown"] as const;
export type PostTargetStatus = typeof POST_TARGET_STATUSES[number];

/** "draft" keeps the review hand-off; "schedule" and "now" publish from Postiz. */
export const POST_PUBLISH_MODES = ["draft", "schedule", "now"] as const;
export type PostPublishMode = typeof POST_PUBLISH_MODES[number];

/** Shared by the browser, the API and the worker so a scheduled time is validated the same way. */
export function publishScheduleError(mode: PostPublishMode, scheduledAt: string | null | undefined, now = Date.now()): string {
  if (mode !== "schedule") return "";
  if (!scheduledAt) return "Choose a date and time for this scheduled post.";
  const time = Date.parse(scheduledAt);
  if (!Number.isFinite(time)) return "Choose a valid date and time for this scheduled post.";
  if (time <= now) return "The scheduled time must be in the future.";
  return "";
}

/** Derived, per-post view of its targets. "attention" covers failures, unknown results and partial delivery. */
export const MANUAL_POST_STATUSES = ["draft", "pushing", "pushed", "attention"] as const;
export type ManualPostStatus = typeof MANUAL_POST_STATUSES[number];

export interface PostTarget {
  integrationId: string;
  engineId?: string;
  engineType?: PublishingEngineType;
  engineLabel?: string;
  platform: string;
  accountName: string;
  requiresReminder?: boolean;
  status: PostTargetStatus;
  /** Post version that was handed to Postiz; 0 while nothing has been submitted. */
  snapshotVersion: number;
  postizPostId: string | null;
  auditId: string | null;
  warning: string | null;
  error: string | null;
  submittedAt: string | null;
  publicationState?: "DRAFT" | "QUEUE" | "PUBLISHED" | "ERROR" | null;
  publishedAt?: string | null;
  publishedUrl?: string | null;
  publicationError?: string | null;
}

export function postPublicationLabel(target: PostTarget): string {
  if (target.status !== "accepted") return POST_TARGET_STATUS_LABEL[target.status];
  switch (target.publicationState) {
    case "DRAFT": return "Pending review";
    case "QUEUE": return "Queued";
    case "PUBLISHED": return "Published";
    case "ERROR": return "Publish failed";
    default: return "Pending confirmation";
  }
}

export interface ManualPostListItem {
  id: string;
  title: string;
  excerpt: string;
  hasImage: boolean;
  imageCount?: number;
  imageUrl?: string | null;
  hasVideo?: boolean;
  /** Updated-at epoch milliseconds; the thumbnail URL uses it to bust the browser cache. */
  imageVersion: number;
  status: ManualPostStatus;
  targetCount: number;
  acceptedCount: number;
  rejectedCount?: number;
  platforms: string[];
  /** False once any target reached Postiz (or its result is unknown): the frozen snapshot is no longer editable. */
  editable: boolean;
  deletable: boolean;
  ownerName?: string;
  publishedCount?: number;
  publishFailedCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ManualPostDetail {
  id: string;
  title: string;
  content: string;
  /** Same-origin image URL, or null when no image is attached. */
  imageUrl: string | null;
  /** Omitted for a legacy inline image; [] explicitly means no images. */
  imageMediaIds?: string[];
  /** Owner-bound upload reference; preview through /api/media/uploads/:id. */
  videoMediaId?: string | null;
  /** Optional YouTube category ID (used by engines such as Buffer that require a category on create). */
  youtubeCategoryId?: string | null;
  publishMode: PostPublishMode;
  /** ISO UTC publish time; set only while publishMode is "schedule". */
  scheduledAt: string | null;
  imageName: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  version: number;
  editable: boolean;
  ownerName?: string;
  attachmentUrls?: string[];
  videoUrl?: string;
  /** Why the post is read-only, when it is. */
  frozenReason: "accepted" | "rejected" | "submitting" | "pending_unknown" | null;
  createdAt: string;
  updatedAt: string;
  targets: PostTarget[];
}

export interface PostsCounts {
  all: number;
  draft: number;
  pushing: number;
  pushed: number;
  attention: number;
}

export interface TeamPostFilterOptions {
  submitterIds: string[];
  accountIds: string[];
}

export interface PostsListResponse {
  enabled: boolean;
  posts: ManualPostListItem[];
  total: number;
  page: number;
  perPage: number;
  counts: PostsCounts;
  filterOptions?: TeamPostFilterOptions;
}

export interface OverviewActivity {
  id: string;
  kind: "created" | "updated" | "submitted" | "accepted" | "rejected" | "failed" | "pending";
  postId: string;
  title: string;
  platform: string | null;
  accountName: string | null;
  at: string;
}

export interface OverviewResponse {
  enabled: boolean;
  generatedAt: string;
  counts: Omit<PostsCounts, "all"> & { total: number };
  activity: OverviewActivity[];
}

/** True while every target is still safe to change: nothing reached Postiz and nothing is in flight. */
export function isTargetSetEditable(targets: Pick<PostTarget, "status">[]): boolean {
  return !targets.some((target) => target.status === "accepted" || target.status === "rejected" || target.status === "submitting" || target.status === "pending_unknown");
}

export function postStatusFromTargets(targets: Pick<PostTarget, "status">[]): ManualPostStatus {
  const accepted = targets.filter((target) => target.status === "accepted").length;
  const submitting = targets.filter((target) => target.status === "submitting").length;
  const unsettled = targets.filter((target) => target.status === "failed" || target.status === "pending_unknown" || target.status === "rejected").length;
  if (submitting > 0) return "pushing";
  if (unsettled > 0) return "attention";
  if (accepted > 0 && accepted === targets.length) return "pushed";
  // Some accounts accepted while others were never submitted: the post is still incomplete.
  if (accepted > 0) return "attention";
  return "draft";
}

export function platformLabel(platform: string): string {
  return platform || "unknown";
}

export function isSupportedPlatform(value: string): value is SocialPlatform {
  return value === "facebook" || value === "threads" || value === "linkedin" || value === "x" || value === "instagram" || value === "tiktok" || value === "youtube";
}

export const POST_CONTENT_MAX_LENGTH = 20000;
export const POST_TITLE_MAX_LENGTH = 255;
export const MAX_POST_TARGETS = 10;

/** MySQL DATETIME strings arrive without a zone; they are always written as UTC. */
export function parsePostTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

export function formatPostTimestamp(value: string | null | undefined, locale?: string): string {
  const parsed = parsePostTimestamp(value);
  return parsed ? parsed.toLocaleString(locale) : "";
}

export const POST_STATUS_LABEL: Record<ManualPostStatus, string> = {
  draft: "Local draft",
  pushing: "Submitting",
  pushed: "Pushed",
  attention: "Needs attention"
};

export const POST_TARGET_STATUS_LABEL: Record<PostTargetStatus, string> = {
  not_started: "Not submitted",
  submitting: "Submitting…",
  accepted: "Draft accepted",
  rejected: "Review rejected",
  failed: "Failed",
  pending_unknown: "Needs review"
};

/**
 * Documented limits for the supported channels. They only gate the account they belong to:
 * a post that is too long for X can still be handed to Facebook, and Instagram alone requires an
 * image, so one failure never blocks the other accounts.
 */
export const PLATFORM_POST_RULES: Record<SocialPlatform, { maxCharacters: number; requiresImage: boolean }> = {
  x: { maxCharacters: 280, requiresImage: false },
  threads: { maxCharacters: 500, requiresImage: false },
  instagram: { maxCharacters: 2200, requiresImage: true },
  linkedin: { maxCharacters: 3000, requiresImage: false },
  facebook: { maxCharacters: 63206, requiresImage: false },
  tiktok: { maxCharacters: 2200, requiresImage: false },
  youtube: { maxCharacters: 5000, requiresImage: false }
};

export function platformRuleFor(platform: string): { maxCharacters: number; requiresImage: boolean } | null {
  const lowered = platform.trim().toLowerCase();
  const normalized = lowered === "twitter" ? "x"
    : lowered === "linkedin-page" ? "linkedin"
      : lowered === "instagram-standalone" ? "instagram"
        : lowered;
  return isSupportedPlatform(normalized) ? PLATFORM_POST_RULES[normalized] : null;
}

export function tiktokPostError(title: string | undefined, content: string, hasVideo: boolean): string {
  if (!hasVideo) return "TikTok requires an MP4 video.";
  if (!content.trim()) return "Add post text before submitting to Postiz.";
  const videoTitle = title?.trim() ?? "";
  if (videoTitle.length > 90) return "TikTok video titles cannot exceed 90 characters.";
  if (content.length > 2200) return "TikTok captions cannot exceed 2,200 characters.";
  return "";
}

export function youtubePostError(title: string | undefined, content: string, hasVideo: boolean): string {
  if (!hasVideo) return "YouTube requires an MP4 video.";
  const videoTitle = title?.trim() ?? "";
  if (Array.from(videoTitle).length < 2 || Array.from(videoTitle).length > 100 || /[<>]/.test(videoTitle)) {
    return "YouTube requires a video title of 2–100 characters without < or >.";
  }
  if (/[<>]/.test(content)) return "YouTube descriptions cannot contain < or >.";
  if (new TextEncoder().encode(content).byteLength > 5000) return "YouTube descriptions cannot exceed 5,000 UTF-8 bytes.";
  return "";
}
