import { isValidYoutubeCategoryId } from "../post-types";
import { BufferAdapter } from "./buffer-adapter";
import { PostizAdapter } from "./postiz-adapter";
import {
  DEFAULT_BUFFER_ENGINE_ID,
  DEFAULT_POSTIZ_ENGINE_ID,
  ENGINE_ID_PATTERN,
  PublishingEngineError,
  type BufferEngineConfig,
  type PostizEngineConfig,
  type PublishingEngineAdapter,
  type PublishingEngineConfig
} from "./types";

function parseOriginsList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const items = value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
    return items.length ? items : undefined;
  }
  if (typeof value === "string" && value.trim()) {
    const items = value.trim().split(/[\s,]+/).filter(Boolean);
    return items.length ? items : undefined;
  }
  return undefined;
}

function parseExtraEngineConfigs(): PublishingEngineConfig[] {
  const raw = (process.env.PUBLISHING_ENGINES_JSON || "").trim();
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("[publishing-engines] PUBLISHING_ENGINES_JSON is not valid JSON.");
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.error("[publishing-engines] PUBLISHING_ENGINES_JSON must be a JSON array.");
    return [];
  }
  const configs: PublishingEngineConfig[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
    const type = entry.type === "postiz" || entry.type === "buffer" ? entry.type : null;
    const apiKey = typeof entry.apiKey === "string" ? entry.apiKey.trim() : "";
    if (!id || !ENGINE_ID_PATTERN.test(id) || !type || !apiKey) continue;
    const label = typeof entry.label === "string" && entry.label.trim()
      ? entry.label.trim().slice(0, 64)
      : (type === "buffer" ? `Buffer (${id})` : `Engine (${id})`);
    if (type === "postiz") {
      const apiUrl = typeof entry.apiUrl === "string" ? entry.apiUrl.trim().replace(/\/+$/, "") : "";
      if (!apiUrl) continue;
      const config: PostizEngineConfig = {
        id,
        type: "postiz",
        label,
        apiUrl,
        apiKey,
        jwtSecret: typeof entry.jwtSecret === "string" ? entry.jwtSecret.trim() || undefined : undefined,
        uiUrl: typeof entry.uiUrl === "string" ? entry.uiUrl.trim().replace(/\/+$/, "") || undefined : undefined,
        mediaOrigins: parseOriginsList(entry.mediaOrigins)
      };
      configs.push(config);
    } else {
      const config: BufferEngineConfig = {
        id,
        type: "buffer",
        label,
        apiKey,
        organizationId: typeof entry.organizationId === "string" ? entry.organizationId.trim() || undefined : undefined,
        apiUrl: typeof entry.apiUrl === "string" ? entry.apiUrl.trim().replace(/\/+$/, "") || undefined : undefined,
        uploadUrl: typeof entry.uploadUrl === "string" ? entry.uploadUrl.trim().replace(/\/+$/, "") || undefined : undefined,
        uiUrl: typeof entry.uiUrl === "string" ? entry.uiUrl.trim().replace(/\/+$/, "") || undefined : undefined,
        mediaOrigins: parseOriginsList(entry.mediaOrigins),
        youtubeDefaultCategoryId: typeof entry.youtubeDefaultCategoryId === "string" && isValidYoutubeCategoryId(entry.youtubeDefaultCategoryId)
          ? entry.youtubeDefaultCategoryId.trim()
          : undefined
      };
      configs.push(config);
    }
  }
  return configs;
}

export function listConfiguredEngineConfigs(): PublishingEngineConfig[] {
  const configs: PublishingEngineConfig[] = [];
  const seen = new Set<string>();

  const postizApiUrl = (process.env.POSTIZ_API_URL || "").trim().replace(/\/+$/, "");
  const postizApiKey = (process.env.POSTIZ_API_KEY || "").trim();
  if (postizApiUrl && postizApiKey) {
    seen.add(DEFAULT_POSTIZ_ENGINE_ID);
    configs.push({
      id: DEFAULT_POSTIZ_ENGINE_ID,
      type: "postiz",
      // Neutral default label preserves the engine-neutral UI test contract while remaining customizable.
      label: (process.env.POSTIZ_ENGINE_LABEL || "").trim().slice(0, 64) || "Primary Console",
      apiUrl: postizApiUrl,
      apiKey: postizApiKey,
      jwtSecret: process.env.POSTIZ_JWT_SECRET?.trim() || undefined,
      uiUrl: (process.env.POSTIZ_UI_URL || "").trim().replace(/\/+$/, "") || undefined,
      mediaOrigins: parseOriginsList(process.env.POSTIZ_MEDIA_ORIGINS)
    });
  }

  const bufferApiKey = (process.env.BUFFER_API_KEY || "").trim();
  if (bufferApiKey) {
    seen.add(DEFAULT_BUFFER_ENGINE_ID);
    const defaultCategory = process.env.BUFFER_YOUTUBE_DEFAULT_CATEGORY_ID?.trim();
    configs.push({
      id: DEFAULT_BUFFER_ENGINE_ID,
      type: "buffer",
      label: (process.env.BUFFER_ENGINE_LABEL || "").trim().slice(0, 64) || "Buffer",
      apiKey: bufferApiKey,
      organizationId: (process.env.BUFFER_ORGANIZATION_ID || "").trim() || undefined,
      apiUrl: (process.env.BUFFER_API_URL || "").trim().replace(/\/+$/, "") || undefined,
      uploadUrl: (process.env.BUFFER_UPLOAD_URL || "").trim().replace(/\/+$/, "") || undefined,
      uiUrl: (process.env.BUFFER_UI_URL || "").trim().replace(/\/+$/, "") || undefined,
      mediaOrigins: parseOriginsList(process.env.BUFFER_MEDIA_ORIGINS),
      youtubeDefaultCategoryId: isValidYoutubeCategoryId(defaultCategory) ? defaultCategory : undefined
    });
  }

  for (const extra of parseExtraEngineConfigs()) {
    if (seen.has(extra.id)) continue;
    seen.add(extra.id);
    configs.push(extra);
  }

  return configs;
}

function instantiateAdapter(config: PublishingEngineConfig): PublishingEngineAdapter {
  return config.type === "postiz" ? new PostizAdapter(config) : new BufferAdapter(config);
}

export function listConfiguredEngines(): PublishingEngineAdapter[] {
  return listConfiguredEngineConfigs().map(instantiateAdapter);
}

export function getPublishingEngine(engineId: string | null | undefined): PublishingEngineAdapter | null {
  const normalized = (engineId || DEFAULT_POSTIZ_ENGINE_ID).trim().toLowerCase();
  const config = listConfiguredEngineConfigs().find((candidate) => candidate.id === normalized);
  return config ? instantiateAdapter(config) : null;
}

export function getDefaultMediaEngine(): PublishingEngineAdapter | null {
  const engines = listConfiguredEngines();
  if (!engines.length) return null;
  // Prefer persistent media engines (e.g. Postiz) over TTL-expiring engines (Buffer 7-day unattached TTL).
  return engines.find((engine) => engine.capabilities.unattachedMediaTtlMs === null) ?? engines[0];
}

export function getTrustedEngineMediaUrl(engineId: string, rawUrl: string): string {
  const engine = getPublishingEngine(engineId);
  if (!engine) {
    throw new PublishingEngineError("Publishing engine is not configured on the server.", 503);
  }
  return engine.getTrustedMediaUrl(rawUrl);
}
