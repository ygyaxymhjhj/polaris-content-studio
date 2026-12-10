import { createHash } from "node:crypto";
import { SocialAnalyticsError } from "../types";

export const META_GRAPH_ORIGIN = "https://graph.facebook.com";
export const DEFAULT_META_GRAPH_VERSION = "v25.0";
export const META_GRAPH_VERSION_PATTERN = /^v\d+\.\d+$/;
export const META_NUMERIC_ID_PATTERN = /^\d{1,64}$/;
export const MAX_GRAPH_RESPONSE_BYTES = 10 * 1024 * 1024;
export const MAX_GRAPH_BATCH_SIZE = 50;
export const MAX_ACCOUNTS_PAGES = 20;
export const ACCOUNT_FETCH_CONCURRENCY = 4;
export const REQUEST_TIMEOUT_MS = 20_000;
export const TRANSIENT_RETRY_DELAY_MS = 250;
export const MAX_TRANSIENT_RETRIES = 1;
export const ACCOUNT_DIRECTORY_CACHE_TTL_MS = 30 * 60 * 1000;

export interface MetaConfig {
  systemUserToken: string;
  version: string;
  cacheNamespace: string;
}

export interface RawGraphError {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
}

export interface RawBatchResponseItem {
  code?: unknown;
  body?: unknown;
}

interface RawInsightMetric {
  name?: unknown;
  values?: Array<{ value?: unknown }>;
  total_value?: { value?: unknown };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMetaConfigured(): boolean {
  return Boolean((process.env.META_SYSTEM_USER_TOKEN || "").trim());
}

export function getMetaConfig(): MetaConfig | null {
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

export async function readBoundedJson(response: Response): Promise<unknown> {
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

export function summarizeGraphError(
  error: RawGraphError | undefined,
  fallbackStatus: number,
  resourceLabel: string = "this Meta account"
): SocialAnalyticsError {
  const code = typeof error?.code === "number" ? error.code : undefined;
  if (code === 190) {
    return new SocialAnalyticsError("Meta access token is invalid or expired.", 502, "META_TOKEN_INVALID");
  }
  if (code === 4 || code === 17 || code === 32 || code === 613) {
    return new SocialAnalyticsError("Meta Graph API rate limit reached. Retry later.", 429, "META_RATE_LIMITED");
  }
  if (code === 10 || code === 200 || code === 283) {
    return new SocialAnalyticsError(
      `Meta access token lacks required permissions for ${resourceLabel}.`,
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

export async function fetchWithTransientRetry(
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

export async function fetchGraphJson<T>(
  url: URL,
  bearerToken: string,
  resourceLabel: string = "this Meta account",
  expectedOrigin: string = META_GRAPH_ORIGIN
): Promise<T> {
  if (url.origin !== expectedOrigin) {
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
    throw summarizeGraphError(graphError, response.status, resourceLabel);
  }

  return parsed as T;
}

export async function fetchGraphBatch(
  version: string,
  bearerToken: string,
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
          Authorization: `Bearer ${bearerToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: body.toString()
      });
    } catch {
      // Insights batch failures degrade per-post metrics to null rather than failing the whole account.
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

export function resolveSafeNextGraphUrl(rawNext: unknown): URL | null {
  if (typeof rawNext !== "string" || !rawNext.trim()) return null;
  let candidate: URL;
  try {
    candidate = new URL(rawNext);
  } catch {
    return null;
  }
  if (candidate.origin !== META_GRAPH_ORIGIN) return null;
  // Strip access_token if Meta echoed it in paging.next; we always authenticate via Authorization header.
  candidate.searchParams.delete("access_token");
  return candidate;
}

export function hasAnalyzeTask(tasks: unknown): boolean {
  return Array.isArray(tasks)
    ? tasks.some((task) => typeof task === "string" && task.toUpperCase() === "ANALYZE")
    : true;
}

export function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function normalizeHttpUrl(value: unknown): string | null {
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

export function toNonNegativeInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

export function sumMetricValue(value: unknown): number | null {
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

export function extractInsightMetricsFromPayload(parsed: unknown): Map<string, number> | null {
  if (!isRecord(parsed) || !Array.isArray(parsed.data)) return null;

  const byName = new Map<string, number>();
  for (const item of parsed.data) {
    if (!isRecord(item)) continue;
    const metric = item as RawInsightMetric;
    if (typeof metric.name !== "string") continue;

    let numeric: number | null = null;
    if (Array.isArray(metric.values) && metric.values.length > 0) {
      numeric = sumMetricValue(metric.values[0]?.value);
    } else if (isRecord(metric.total_value)) {
      numeric = sumMetricValue(metric.total_value.value);
    }
    if (numeric !== null) {
      byName.set(metric.name, numeric);
    }
  }

  return byName;
}

export function extractInsightMetricsMap(batchItem: RawBatchResponseItem | null): Map<string, number> | null {
  if (!batchItem || batchItem.code !== 200 || typeof batchItem.body !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(batchItem.body);
  } catch {
    return null;
  }
  return extractInsightMetricsFromPayload(parsed);
}

export function extractInsightMetric(batchItem: RawBatchResponseItem | null, preferredNames: string[]): number | null {
  const byName = extractInsightMetricsMap(batchItem);
  if (!byName) return null;
  for (const name of preferredNames) {
    const value = byName.get(name);
    if (value !== undefined) return value;
  }
  return null;
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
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
