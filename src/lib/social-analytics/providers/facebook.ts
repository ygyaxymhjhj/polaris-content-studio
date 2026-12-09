import { createHash } from "node:crypto";
import { TtlCache } from "../cache";
import {
  SocialAnalyticsError,
  type SocialAccountPostsResult,
  type SocialAnalyticsProvider,
  type SocialPostItem,
  type SocialPostsQuery
} from "../types";

const META_GRAPH_ORIGIN = "https://graph.facebook.com";
const DEFAULT_META_GRAPH_VERSION = "v25.0";
const META_GRAPH_VERSION_PATTERN = /^v\d+\.\d+$/;
const FACEBOOK_PAGE_ID_PATTERN = /^\d{1,64}$/;
const MAX_GRAPH_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_GRAPH_BATCH_SIZE = 50;
const MAX_ACCOUNTS_PAGES = 20;
const PAGE_FETCH_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 20_000;
const TRANSIENT_RETRY_DELAY_MS = 250;
const MAX_TRANSIENT_RETRIES = 1;
const PAGE_CACHE_TTL_MS = 30 * 60 * 1000;

interface MetaConfig {
  systemUserToken: string;
  version: string;
  cacheNamespace: string;
}

interface FacebookManagedPage {
  id: string;
  name: string;
  accessToken: string;
  canReadInsights: boolean;
}

interface RawGraphError {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
}

interface RawAccountNode {
  id?: unknown;
  name?: unknown;
  tasks?: unknown;
  access_token?: unknown;
}

interface RawAccountsResponse {
  data?: unknown;
  paging?: { next?: unknown };
  error?: RawGraphError;
}

interface RawPostAttachment {
  media_type?: unknown;
  type?: unknown;
  target?: { id?: unknown };
}

interface RawPostNode {
  id?: unknown;
  permalink_url?: unknown;
  created_time?: unknown;
  shares?: { count?: unknown };
  comments?: { summary?: { total_count?: unknown } };
  reactions?: { summary?: { total_count?: unknown } };
  attachments?: { data?: unknown };
}

interface RawPostsResponse {
  data?: unknown;
  paging?: {
    cursors?: { after?: unknown };
    next?: unknown;
  };
  error?: RawGraphError;
}

interface RawBatchResponseItem {
  code?: unknown;
  body?: unknown;
}

interface RawInsightMetric {
  name?: unknown;
  values?: Array<{ value?: unknown }>;
}

const pageDirectoryCache = new TtlCache<FacebookManagedPage[]>(PAGE_CACHE_TTL_MS, 16);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getMetaConfig(): MetaConfig | null {
  const systemUserToken = (process.env.META_SYSTEM_USER_TOKEN || "").trim();
  if (!systemUserToken) return null;
  const configuredVersion = (process.env.META_GRAPH_API_VERSION || "").trim();
  const version = configuredVersion || DEFAULT_META_GRAPH_VERSION;
  if (!META_GRAPH_VERSION_PATTERN.test(version)) {
    throw new SocialAnalyticsError(
      "META_GRAPH_API_VERSION is invalid. Expected format like v25.0.",
      503,
      "META_CONFIG_INVALID"
    );
  }
  const cacheNamespace = createHash("sha256")
    .update(`${version}:${systemUserToken}`)
    .digest("hex")
    .slice(0, 16);
  return { systemUserToken, version, cacheNamespace };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_GRAPH_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new SocialAnalyticsError("Meta Graph API returned an oversized response.", 502, "META_RESPONSE_TOO_LARGE");
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_GRAPH_RESPONSE_BYTES) {
      throw new SocialAnalyticsError("Meta Graph API returned an oversized response.", 502, "META_RESPONSE_TOO_LARGE");
    }
    return text ? JSON.parse(text) : null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_GRAPH_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new SocialAnalyticsError("Meta Graph API returned an oversized response.", 502, "META_RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (bytes === 0) return null;
  return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
}

function summarizeGraphError(error: RawGraphError | undefined, fallbackStatus: number): SocialAnalyticsError {
  const code = typeof error?.code === "number" ? error.code : undefined;
  if (code === 190) {
    return new SocialAnalyticsError("Meta access token is invalid or expired.", 502, "META_TOKEN_INVALID");
  }
  if (code === 4 || code === 17 || code === 32 || code === 613) {
    return new SocialAnalyticsError("Meta Graph API rate limit reached. Retry later.", 429, "META_RATE_LIMITED");
  }
  if (code === 10 || code === 200 || code === 283) {
    return new SocialAnalyticsError(
      "Meta access token lacks required permissions for this Facebook Page.",
      502,
      "META_PERMISSION_DENIED"
    );
  }
  return new SocialAnalyticsError(
    `Meta Graph API request failed (HTTP ${fallbackStatus}${code !== undefined ? `, code ${code}` : ""}).`,
    502,
    "META_UPSTREAM_ERROR"
  );
}

function isTransientHttpStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTransientRetry(
  url: URL,
  init: Omit<RequestInit, "signal">
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
    try {
      const response = await fetch(url, {
        ...init,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      if (isTransientHttpStatus(response.status) && attempt < MAX_TRANSIENT_RETRIES) {
        await response.body?.cancel().catch(() => undefined);
        await delay(TRANSIENT_RETRY_DELAY_MS);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_TRANSIENT_RETRIES) {
        await delay(TRANSIENT_RETRY_DELAY_MS);
        continue;
      }
    }
  }
  throw lastError;
}

async function fetchGraphJson<T>(url: URL, bearerToken: string): Promise<T> {
  if (url.origin !== META_GRAPH_ORIGIN) {
    throw new SocialAnalyticsError("Refused unexpected Meta Graph API URL.", 502, "META_INVALID_URL");
  }

  let response: Response;
  try {
    response = await fetchWithTransientRetry(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: "application/json"
      }
    });
  } catch {
    throw new SocialAnalyticsError("Could not reach Meta Graph API. Please try again.", 502, "META_NETWORK_ERROR");
  }

  let parsed: unknown;
  try {
    parsed = await readBoundedJson(response);
  } catch (error) {
    if (error instanceof SocialAnalyticsError) throw error;
    throw new SocialAnalyticsError("Meta Graph API returned invalid JSON.", 502, "META_INVALID_JSON");
  }

  if (!response.ok || (isRecord(parsed) && isRecord(parsed.error))) {
    const graphError = isRecord(parsed) && isRecord(parsed.error) ? (parsed.error as RawGraphError) : undefined;
    throw summarizeGraphError(graphError, response.status);
  }

  return parsed as T;
}

async function fetchGraphBatch(
  version: string,
  pageAccessToken: string,
  relativeUrls: string[]
): Promise<Array<RawBatchResponseItem | null>> {
  if (relativeUrls.length === 0) return [];
  const results: Array<RawBatchResponseItem | null> = [];
  const endpoint = new URL(`${META_GRAPH_ORIGIN}/${version}/`);

  for (let offset = 0; offset < relativeUrls.length; offset += MAX_GRAPH_BATCH_SIZE) {
    const chunk = relativeUrls.slice(offset, offset + MAX_GRAPH_BATCH_SIZE);
    const body = new URLSearchParams();
    body.set(
      "batch",
      JSON.stringify(chunk.map((relativeUrl) => ({ method: "GET", relative_url: relativeUrl })))
    );
    body.set("include_headers", "false");

    let response: Response;
    try {
      response = await fetchWithTransientRetry(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${pageAccessToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: body.toString()
      });
    } catch {
      // Insights batch failures degrade per-post views to null rather than failing the whole page.
      for (let i = 0; i < chunk.length; i++) results.push(null);
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      for (let i = 0; i < chunk.length; i++) results.push(null);
      continue;
    }

    let parsed: unknown;
    try {
      parsed = await readBoundedJson(response);
    } catch {
      for (let i = 0; i < chunk.length; i++) results.push(null);
      continue;
    }

    if (!Array.isArray(parsed)) {
      for (let i = 0; i < chunk.length; i++) results.push(null);
      continue;
    }

    for (let i = 0; i < chunk.length; i++) {
      const item = parsed[i];
      results.push(isRecord(item) ? (item as RawBatchResponseItem) : null);
    }
  }

  return results;
}

async function loadManagedPages(config: MetaConfig): Promise<FacebookManagedPage[]> {
  const pages: FacebookManagedPage[] = [];
  const seenIds = new Set<string>();
  let nextUrl: URL | null = new URL(`${META_GRAPH_ORIGIN}/${config.version}/me/accounts`);
  nextUrl.searchParams.set("fields", "id,name,tasks,access_token");
  nextUrl.searchParams.set("limit", "100");

  for (let pageIndex = 0; pageIndex < MAX_ACCOUNTS_PAGES && nextUrl; pageIndex++) {
    const payload = await fetchGraphJson<RawAccountsResponse>(nextUrl, config.systemUserToken);
    if (Array.isArray(payload.data)) {
      for (const raw of payload.data) {
        if (!isRecord(raw)) continue;
        const node = raw as RawAccountNode;
        const id = typeof node.id === "string" ? node.id.trim() : "";
        const accessToken = typeof node.access_token === "string" ? node.access_token.trim() : "";
        if (!id || !FACEBOOK_PAGE_ID_PATTERN.test(id) || !accessToken || seenIds.has(id)) continue;
        seenIds.add(id);
        const canReadInsights = Array.isArray(node.tasks)
          ? node.tasks.some((task) => typeof task === "string" && task.toUpperCase() === "ANALYZE")
          : true;
        pages.push({
          id,
          name: typeof node.name === "string" && node.name.trim() ? node.name.trim() : id,
          accessToken,
          canReadInsights
        });
      }
    }

    if (typeof payload.paging?.next === "string" && payload.paging.next.trim()) {
      let candidate: URL;
      try {
        candidate = new URL(payload.paging.next);
      } catch {
        break;
      }
      if (candidate.origin !== META_GRAPH_ORIGIN) break;
      // Strip access_token if Meta echoed it in paging.next; we always authenticate via Authorization header.
      candidate.searchParams.delete("access_token");
      nextUrl = candidate;
    } else {
      nextUrl = null;
    }
  }

  return pages;
}

async function getManagedPagesWithMeta(config: MetaConfig, bypassCache: boolean) {
  return pageDirectoryCache.getOrLoad(
    `fb:pages:${config.cacheNamespace}`,
    () => loadManagedPages(config),
    { bypassCache }
  );
}

async function getManagedPages(config: MetaConfig, bypassCache: boolean): Promise<FacebookManagedPage[]> {
  const result = await getManagedPagesWithMeta(config, bypassCache);
  return result.value;
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function normalizeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return null;
  try {
    const parsed = new URL(value.trim());
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function toNonNegativeInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function sumMetricValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (isRecord(value)) {
    let total = 0;
    let foundNumeric = false;
    for (const entry of Object.values(value)) {
      if (typeof entry === "number" && Number.isFinite(entry) && entry >= 0) {
        total += entry;
        foundNumeric = true;
      }
    }
    return foundNumeric ? Math.trunc(total) : null;
  }
  return null;
}

function extractInsightMetric(batchItem: RawBatchResponseItem | null, preferredNames: string[]): number | null {
  if (!batchItem || batchItem.code !== 200 || typeof batchItem.body !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(batchItem.body);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.data)) return null;

  const byName = new Map<string, number>();
  for (const item of parsed.data) {
    if (!isRecord(item)) continue;
    const metric = item as RawInsightMetric;
    if (typeof metric.name !== "string" || !Array.isArray(metric.values) || metric.values.length === 0) continue;
    const numeric = sumMetricValue(metric.values[0]?.value);
    if (numeric !== null) {
      byName.set(metric.name, numeric);
    }
  }

  for (const name of preferredNames) {
    const value = byName.get(name);
    if (value !== undefined) return value;
  }
  return null;
}

function extractVideoTargetId(node: RawPostNode): string | null {
  const attachments = isRecord(node.attachments) && Array.isArray(node.attachments.data)
    ? node.attachments.data
    : [];
  for (const raw of attachments) {
    if (!isRecord(raw)) continue;
    const attachment = raw as RawPostAttachment;
    const mediaType = typeof attachment.media_type === "string"
      ? attachment.media_type.toLowerCase()
      : typeof attachment.type === "string"
        ? attachment.type.toLowerCase()
        : "";
    const targetId = isRecord(attachment.target) && typeof attachment.target.id === "string"
      ? attachment.target.id.trim()
      : "";
    if (!targetId || !FACEBOOK_PAGE_ID_PATTERN.test(targetId)) continue;
    if (mediaType.includes("video") || mediaType.includes("reel")) {
      return targetId;
    }
  }
  return null;
}

async function fetchSinglePagePosts(
  config: MetaConfig,
  page: FacebookManagedPage,
  query: SocialPostsQuery
): Promise<SocialAccountPostsResult> {
  const postsUrl = new URL(`${META_GRAPH_ORIGIN}/${config.version}/${encodeURIComponent(page.id)}/posts`);
  postsUrl.searchParams.set(
    "fields",
    "id,permalink_url,created_time,shares,comments.limit(0).summary(true),reactions.limit(0).summary(true),attachments{media_type,type,target{id}}"
  );
  postsUrl.searchParams.set("since", String(Math.floor(query.since.getTime() / 1000)));
  postsUrl.searchParams.set("until", String(Math.floor(query.until.getTime() / 1000)));
  postsUrl.searchParams.set("limit", String(query.limit));
  if (query.cursor) {
    postsUrl.searchParams.set("after", query.cursor);
  }

  const payload = await fetchGraphJson<RawPostsResponse>(postsUrl, page.accessToken);
  const rawPosts = Array.isArray(payload.data)
    ? payload.data.filter((item): item is RawPostNode => isRecord(item) && typeof item.id === "string" && Boolean(item.id.trim()))
    : [];

  const posts: SocialPostItem[] = rawPosts.map((node) => {
    const id = String(node.id).trim();
    const likes = toNonNegativeInteger(node.reactions?.summary?.total_count);
    const comments = toNonNegativeInteger(node.comments?.summary?.total_count);
    const shares = node.shares === undefined ? 0 : (toNonNegativeInteger(node.shares?.count) ?? 0);
    return {
      postId: id,
      url: normalizeHttpUrl(node.permalink_url),
      publishedAt: normalizeIsoTimestamp(node.created_time),
      metrics: {
        views: null,
        likes,
        comments,
        shares
      }
    };
  });

  if (posts.length > 0 && page.canReadInsights) {
    // Fetch post_media_view via Graph Batch API so one unmeasurable post cannot break the page.
    const postInsightsResponses = await fetchGraphBatch(
      config.version,
      page.accessToken,
      posts.map((post) => `${encodeURIComponent(post.postId)}/insights?metric=post_media_view&period=lifetime`)
    );

    const videoFallbackTargets: Array<{ index: number; videoId: string }> = [];
    for (let i = 0; i < posts.length; i++) {
      const views = extractInsightMetric(postInsightsResponses[i] ?? null, ["post_media_view"]);
      if (views !== null) {
        posts[i].metrics.views = views;
      } else {
        const videoId = extractVideoTargetId(rawPosts[i]);
        if (videoId) {
          videoFallbackTargets.push({ index: i, videoId });
        }
      }
    }

    if (videoFallbackTargets.length > 0) {
      const videoResponses = await fetchGraphBatch(
        config.version,
        page.accessToken,
        videoFallbackTargets.map(
          ({ videoId }) => `${encodeURIComponent(videoId)}/video_insights?metric=total_video_views,fb_reels_total_plays`
        )
      );
      for (let i = 0; i < videoFallbackTargets.length; i++) {
        const views = extractInsightMetric(videoResponses[i] ?? null, ["fb_reels_total_plays", "total_video_views"]);
        if (views !== null) {
          posts[videoFallbackTargets[i].index].metrics.views = views;
        }
      }
    }
  }

  const hasNextPage = typeof payload.paging?.next === "string" && Boolean(payload.paging.next.trim());
  const nextCursor = hasNextPage && typeof payload.paging?.cursors?.after === "string" && payload.paging.cursors.after.trim()
    ? payload.paging.cursors.after.trim()
    : null;

  return {
    accountId: page.id,
    accountName: page.name,
    platform: "facebook",
    posts,
    pagination: {
      nextCursor,
      hasMore: Boolean(nextCursor)
    }
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await worker(items[current]);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export const facebookAnalyticsProvider: SocialAnalyticsProvider = {
  platform: "facebook",

  isConfigured(): boolean {
    return Boolean((process.env.META_SYSTEM_USER_TOKEN || "").trim());
  },

  validateAccountId(accountId: string): boolean {
    return FACEBOOK_PAGE_ID_PATTERN.test(accountId);
  },

  async listAccounts(options?: { refresh?: boolean }) {
    const config = getMetaConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "Facebook analytics is not configured. Set META_SYSTEM_USER_TOKEN on the server.",
        503,
        "META_NOT_CONFIGURED"
      );
    }
    const loaded = await getManagedPagesWithMeta(config, Boolean(options?.refresh));
    return {
      fetchedAt: loaded.fetchedAt,
      cached: loaded.cached,
      accounts: loaded.value.map((page) => ({
        accountId: page.id,
        accountName: page.name,
        platform: "facebook" as const,
        canReadInsights: page.canReadInsights
      }))
    };
  },

  async fetchAccountPosts(query: SocialPostsQuery): Promise<SocialAccountPostsResult[]> {
    const config = getMetaConfig();
    if (!config) {
      throw new SocialAnalyticsError(
        "Facebook analytics is not configured. Set META_SYSTEM_USER_TOKEN on the server.",
        503,
        "META_NOT_CONFIGURED"
      );
    }

    let pages = await getManagedPages(config, Boolean(query.refresh));
    if (query.accountId) {
      let targetPage = pages.find((page) => page.id === query.accountId);
      if (!targetPage && !query.refresh) {
        // Reload once in case the Page was recently assigned to the Business Manager System User.
        pages = await getManagedPages(config, true);
        targetPage = pages.find((page) => page.id === query.accountId);
      }
      if (!targetPage) {
        throw new SocialAnalyticsError(
          "The requested Facebook account was not found under the configured Meta Business Manager token.",
          404,
          "ACCOUNT_NOT_FOUND"
        );
      }
      return [await fetchSinglePagePosts(config, targetPage, query)];
    }

    if (pages.length === 0) return [];

    return mapWithConcurrency(pages, PAGE_FETCH_CONCURRENCY, async (page) => {
      try {
        return await fetchSinglePagePosts(config, page, query);
      } catch (error) {
        const message = error instanceof SocialAnalyticsError
          ? error.message
          : "Could not load posts for this Facebook Page.";
        return {
          accountId: page.id,
          accountName: page.name,
          platform: "facebook" as const,
          posts: [],
          pagination: { nextCursor: null, hasMore: false },
          error: message
        };
      }
    });
  },

  clearCache(): void {
    pageDirectoryCache.clear();
  }
};
