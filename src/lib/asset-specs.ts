import { channelVoice } from "./social-guidelines";
import { dominantSourceLanguage } from "./source-config";
import { PLATFORM_META } from "./types";
import type { ContentAsset, Platform, ProjectConfig } from "./types";

// Use UTF-16 length consistently with the editor; emoji therefore count conservatively.
export const INSTAGRAM_MAX_LENGTH = 2200;

export const ASSET_SPECS: Record<Platform, { count: number; brief: string; minLength: number; notes: string[] }> = {
  facebook: { count: 1, minLength: 250, notes: ["visualBrief", "imageText", "firstComment"], brief: "One complete, independently publishable Facebook post: rewrite the source into a short caption — clear, focused and easy to read. One caption carries one core message, so pick the most notable, information-rich part of the article instead of retelling everything. The first line states the point directly — what happened and what matters most — and carries the most striking sourced figure when the article has one; never invent or force a figure in. After the first line, add only the necessary information (a key figure, a development, essential context) in one or two short paragraphs; never one long block, and never a walk through background, cause, events, outcome and impact in source order. Do not apply a fixed “hook → body → CTA” template: when no question or CTA follows naturally, end once the information is complete. Every post must carry at least one emoji/icon chosen for this specific content and used in moderation, and end with hashtags directly relevant to the content — never piled on. Target roughly 60-150 English/Vietnamese words or 250-350 Chinese characters when the source supports it; a shorter honest draft beats padding. Do not output an outline, a teaser only, or instructions such as 'explain why it matters'. Include the real destination URL if provided; otherwise omit the link. meta: visualBrief (production direction, not evidence), imageText (short factual on-image headline), firstComment (optional publishable follow-up). Do NOT put visual directions into content." },
  threads: { count: 1, minLength: 120, notes: ["opening", "body"], brief: "One complete Threads post made of exactly two parts: 1 direct opening sentence + 1 brief main body paragraph. Focus on one core update and only essential supporting detail, not a retelling of the article. Maximum 350 characters using JavaScript string.length (UTF-16), including spaces, newlines, emoji, CTA, hashtags and URLs, in every output language. End the complete post with exactly one hashtag directly relevant to the content, after any CTA and URL; never omit it or add a second hashtag elsewhere in the post. This rule applies to every output language, and the hashtag counts toward the 350-character limit. This is a ceiling, not a length target: prefer a shorter complete post, cut repeated context and generic wrap-ups, and never pad. Before returning, check the complete content and shorten it if needed while preserving necessary attribution and qualifiers; never cut a fact or URL midway. meta.opening and meta.body hold the two parts exactly as published. Do not output numbered replies and do not invent audience opinions." },
  linkedin: { count: 1, minLength: 450, notes: ["visualBrief"], brief: "One professional post in English with a factual opening, context, 2-3 evidence-led points, implications explicitly framed as interpretation, and a closing question/CTA. 5-7 readable paragraphs; target 200-350 English words if supported. Avoid fake personal experience and generic business filler. meta.visualBrief describes an optional editorial graphic." },
  x: { count: 1, minLength: 120, notes: ["post"], brief: "One single X post in fast-news style, <=280 characters including any link (conservative raw count). Lead with the most important information; keep sentences short and information-dense. If the real article link is included, the post alone must still tell readers what the news is. meta.post holds the exact publishable text. Do not write a multi-post thread." },
  instagram: { count: 1, minLength: 80, notes: ["caption", "visualBrief"], brief: `Write one standalone finished post for Instagram, not a carousel, slides, storyboard or six outputs. content is the complete directly publishable caption, without a "caption" label or production instructions. Maximum ${INSTAGRAM_MAX_LENGTH} characters using JavaScript string.length (UTF-16), counting all spaces, newlines, emoji, CTA, hashtags and URLs. Focus on one factual angle, with a sourced hook and usually 2-4 short paragraphs when useful; for English, follow the shorter length and paragraph targets in PLATFORM VOICE RULES. No fixed template or padding when the source is short. Use a natural CTA only when appropriate, never a forced question. Do not invent facts, advice or claims. assetType="short_post"; meta.caption must equal content exactly. meta.visualBrief is production direction only, never published content or fabricated documentary evidence. Do not return meta.slides, slideCount or visualDirections.` },
  tiktok: { count: 1, minLength: 80, notes: ["visualBrief"], brief: "Write one complete TikTok video caption for a short factual video. Keep the caption concise, natural and directly tied to the source facts. Use a strong first line, short paragraphs where useful, relevant hashtags and a natural CTA only when appropriate. Do not write a storyboard, shot list, voice-over script or production instructions inside content. The accompanying MP4 video is added by the editor before publishing. meta.visualBrief describes the video direction and must not contain fabricated screenshots, testimony or performance charts." }
};

/**
 * The one canonical asset type per platform, used by the AI normalisation and kept in sync with the
 * offline template by the test suite. The model cannot know this taxonomy, so its guess is never
 * trusted: model labels must not change the internal delivery format.
 */
export const ASSET_TYPES: Record<Platform, string> = {
  facebook: "short_post",
  threads: "discussion_thread",
  linkedin: "professional_insight",
  x: "short_post",
  instagram: "short_post",
  tiktok: "short_post"
};

export function instagramFormatIssues(asset: ContentAsset): string[] {
  if (asset.platform !== "instagram") return [];
  const issues: string[] = [];
  if (asset.content.length > INSTAGRAM_MAX_LENGTH) issues.push(`Instagram post exceeds ${INSTAGRAM_MAX_LENGTH} characters including CTA, hashtags, links and newlines`);
  const hasSlideMetadata = ["slides", "slideCount", "visualDirections"].some(key => Object.hasOwn(asset.meta || {}, key) || Object.hasOwn(asset, key));
  const hasSlideCopy = /^\s*[1-6]\s*\/\s*6\s*(?:[—–:-]|$)/m.test(asset.content) || (/^\s*1\s*\/\s*6\b/m.test(asset.content) && /^\s*2\s*\/\s*6\b/m.test(asset.content));
  if (asset.assetType !== "short_post" || hasSlideMetadata || hasSlideCopy) {
    issues.push("Instagram requires a single finished post, not carousel or slide payloads");
  }
  if (typeof asset.meta?.caption === "string" && asset.meta.caption !== asset.content) issues.push("Instagram meta.caption must equal the complete content exactly");
  if (/^\s*(?:caption|posting caption|发布配文|Chú thích bài đăng|คำบรรยายโพสต์)(?:\s*[:：]|\s*$)/im.test(asset.content)) issues.push("Instagram content must be publishable copy without a caption label");
  return issues;
}

export function assetQualityIssues(asset: ContentAsset, configured?: ProjectConfig["language"]): string[] {
  const spec = ASSET_SPECS[asset.platform];
  const issues: string[] = [];
  if (asset.content.length < spec.minLength) issues.push("Draft may be too brief for this format; check source coverage");
  for (const key of spec.notes) {
    const value = asset.meta?.[key];
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length)) issues.push(`Missing delivery field: ${key}`);
  }
  issues.push(...instagramFormatIssues(asset));
  if (asset.platform === "x" && typeof asset.meta?.post === "string" && asset.meta.post.length > 280) issues.push("Check X post character limit");
  if (asset.platform === "tiktok" && !asset.videoMediaId) issues.push("TikTok requires an MP4 video attachment before publishing");
  // A channel with one fixed output language cannot be corrected by changing the project language, so
  // copy that came back in another one is reported: generation retries on these issues, and the editor
  // sees the mismatch when the model insists. Channels that follow config.language are left alone,
  // because a draft written before a language change is not a defect worth flagging on every asset.
  // Offline drafts are skipped too: the template cannot translate at all and reports that itself.
  const voice = configured && asset.generationMode !== "local" ? channelVoice(asset.platform, configured) : undefined;
  if (voice?.fixed) {
    const detected = dominantSourceLanguage(asset.content);
    if (detected !== voice.language) issues.push(`${PLATFORM_META[asset.platform].label} publishes in ${voice.language}; this draft reads as ${detected}. Rewrite it in ${voice.language} before publishing`);
  }
  return issues;
}
