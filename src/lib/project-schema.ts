import { z } from "zod";
import type { ContentAsset, Platform, ProjectConfig, RewriteMessage, SourceAnalysis } from "./types";
import type { ImportedSource } from "./source-config";
import { MAX_IMAGE_DATA_URL_LENGTH } from "./image-upload";
import { areImageMediaIds } from "./image-types";

const str = z.string().max(150000);
const imageUrl = z.string().max(MAX_IMAGE_DATA_URL_LENGTH);
const strings = z.array(str).max(1000);
const platform = z.enum(["facebook", "threads", "linkedin", "x", "instagram", "tiktok"]);
const config = z.object({ name: str, title: str, category: str, language: z.enum(["en", "vi", "zh", "th"]), audience: str, cta: str, websiteUrl: str, sourceUrl: str, tone: str, publishDate: str, imageUrl: imageUrl.optional() });
const fact = z.object({ id: str, type: z.enum(["claim", "number", "date", "entity", "quote"]), text: str, sourceExcerpt: str, sourceLocation: str, verified: z.boolean(), usableOnSocial: z.boolean(), riskLevel: z.enum(["low", "medium", "high"]) });
const metadata = z.record(z.string(), z.unknown());
const before = z.object({ title: str, content: str, cta: str.optional(), meta: metadata.optional(), factIds: strings });
const asset = z.object({
  id: str, platform, assetType: str, generationMode: z.enum(["ai", "local"]).optional(), variant: str.optional(),
  title: str, hook: str.optional(), content: str, cta: str.optional(), deepLink: str.optional(),
  imageUrl: imageUrl.optional(), imageMediaIds: z.custom<string[]>(areImageMediaIds).optional(), videoMediaId: z.string().uuid().optional(),
  publishStatus: z.enum(["unpublished", "publishing", "pending_unknown", "drafted", "queued", "published", "failed"]).optional(),
  reviewStatus: z.enum(["unknown", "pending", "rejected"]).optional(), rejectedDetectedAt: str.optional(),
  submission: z.object({ auditId: str.nullable(), postId: str.nullable(), submittedAt: str }).optional(),
  submissionTask: z.object({ id: z.string().uuid(), state: z.enum(["queued", "running", "succeeded", "failed", "unknown"]), createdAt: str, warning: str.nullable() }).optional(),
  publishedUrl: str.optional(), publishedAt: str.optional(), publishError: str.optional(), targetAccountId: str.optional(),
  factIds: strings, riskFlags: strings,
  meta: metadata.optional(), updatedAt: str, revisions: z.array(z.object({ at: str, instruction: str, before })).max(40).optional()
}).refine(value => !value.videoMediaId || !(value.imageMediaIds === undefined ? value.imageUrl : value.imageMediaIds.length), { message: "Attach either images or one MP4 video, not both.", path: ["videoMediaId"] });
export const projectSchema = z.object({
  schemaVersion: z.literal(1), config, sourceText: str, sourceName: str, sourcePending: z.boolean(),
  importedSource: z.object({ text: str, title: str.optional(), sourceUrl: str.optional(), canonical: str.optional(), imageUrl: imageUrl.optional() }).nullable(),
  editedConfig: z.array(z.enum(["name", "title", "category", "language", "audience", "cta", "websiteUrl", "sourceUrl", "tone", "publishDate", "imageUrl"])).max(20),
  analysis: z.object({ sourceReviewBasis: z.literal("team-reviewed-article").optional(), summaryShort: str, summaryLong: str, keyTerms: strings, riskFlags: strings, facts: z.array(fact).max(2000) }).nullable(),
  assets: z.array(asset).max(200), selectedPlatforms: z.array(platform).max(6),
  threads: z.record(z.string(), z.array(z.object({ role: z.enum(["user", "assistant"]), text: str, at: str })).max(100)),
  usedFallback: z.boolean(), generationRun: z.string().max(100)
});
export interface ProjectSnapshot {
  schemaVersion: 1; config: ProjectConfig; sourceText: string; sourceName: string; sourcePending: boolean;
  importedSource: ImportedSource | null; editedConfig: (keyof ProjectConfig)[]; analysis: SourceAnalysis | null;
  assets: ContentAsset[]; selectedPlatforms: Platform[]; threads: Record<string, RewriteMessage[]>;
  usedFallback: boolean; generationRun: string;
}

/**
 * Channels the product no longer publishes to. A project saved before a channel was retired still
 * names it in its asset list and its selection, and validation rejects the whole snapshot over that
 * one unknown value — a saved project would be unloadable because the product changed underneath it.
 * Retired entries are dropped before validation so everything else in the project still loads.
 */
const RETIRED_PLATFORMS = new Set(["website", "short_video", "community", "push", "kol_live", "faq"]);

/** Validated project snapshot, with any entries for retired channels removed first. */
export function parseSnapshot(value: unknown): ProjectSnapshot {
  if (!value || typeof value !== "object") return projectSchema.parse(value);
  const snapshot = value as { assets?: unknown; selectedPlatforms?: unknown };
  const retired = (item: unknown) => typeof item === "string" && RETIRED_PLATFORMS.has(item);
  const assetPlatform = (item: unknown) => item && typeof item === "object" ? (item as { platform?: unknown }).platform : undefined;
  return projectSchema.parse({
    ...snapshot,
    assets: Array.isArray(snapshot.assets) ? snapshot.assets.filter(item => !retired(assetPlatform(item))) : snapshot.assets,
    selectedPlatforms: Array.isArray(snapshot.selectedPlatforms) ? snapshot.selectedPlatforms.filter(item => !retired(item)) : snapshot.selectedPlatforms
  });
}
export interface SavedProject { id: string; name: string; version: number; updatedAt: string; assetCount: number; }
// Reject upstream media fields on writes without tightening historical snapshot reads.
const saveAsset = asset.safeExtend({
  uploadedMedia: z.never().optional(), uploadedImages: z.never().optional(), postizMediaId: z.never().optional(), postizPath: z.never().optional()
});
export const saveProjectSchema = z.object({
  id: z.uuid(), version: z.number().int().min(0).max(2147483646),
  snapshot: projectSchema.extend({ assets: z.array(saveAsset).max(200) })
});
