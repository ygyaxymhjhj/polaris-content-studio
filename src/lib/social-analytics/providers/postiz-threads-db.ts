import { createDecipheriv, createHash } from "node:crypto";
import { Pool } from "pg";
import { SocialAnalyticsError } from "../types";
import { META_NUMERIC_ID_PATTERN } from "./meta-graph";

const POSTIZ_ENCRYPTED_PREFIX = "enc:v1:";
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

export const YOUTUBE_CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;

export interface PostizThreadsAccount {
  id: string;
  name: string;
  profile?: string | null;
  accessToken: string;
  refreshToken?: string | null;
  tokenExpiration?: string | null;
  canReadInsights: boolean;
}

interface RawPostizIntegrationRow {
  internal_id?: unknown;
  profile?: unknown;
  name?: unknown;
  custom_name?: unknown;
  token?: unknown;
  refresh_token?: unknown;
  token_expiration?: unknown;
}

interface GlobalPostizPoolState {
  signature: string;
  pool: Pool;
}

const globalPostizDb = globalThis as typeof globalThis & {
  polarisPostizThreadsPool?: GlobalPostizPoolState;
};

export function isPostizDatabaseConfigured(): boolean {
  return Boolean((process.env.POSTIZ_DATABASE_URL || "").trim());
}

export function getPostizDatabaseCacheNamespace(): string {
  const url = (process.env.POSTIZ_DATABASE_URL || "").trim();
  const ssl = (process.env.POSTIZ_DATABASE_SSL || "").trim().toLowerCase();
  const orgId = (process.env.POSTIZ_ORGANIZATION_ID || "").trim();
  const encKey = (process.env.POSTIZ_ENCRYPTION_KEY || "").trim();
  return createHash("sha256")
    .update(`${url}\n${ssl}\n${orgId}\n${encKey}`)
    .digest("hex")
    .slice(0, 16);
}

function parseSslOption(rawSsl: string): boolean | { rejectUnauthorized: boolean } | undefined {
  if (!rawSsl) return undefined;
  const normalized = rawSsl.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "require") {
    return true;
  }
  if (normalized === "no-verify" || normalized === "insecure") {
    return { rejectUnauthorized: false };
  }
  if (normalized === "false" || normalized === "0" || normalized === "disable") {
    return false;
  }
  throw new SocialAnalyticsError(
    "POSTIZ_DATABASE_SSL is invalid. Use true, false, or no-verify.",
    503,
    "POSTIZ_DB_CONFIG_INVALID"
  );
}

function getValidatedDatabaseUrl(): string {
  const raw = (process.env.POSTIZ_DATABASE_URL || "").trim();
  if (!raw) {
    throw new SocialAnalyticsError("POSTIZ_DATABASE_URL is not configured.", 503, "POSTIZ_DB_NOT_CONFIGURED");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SocialAnalyticsError(
      "POSTIZ_DATABASE_URL is invalid. Expected a postgresql:// connection URI.",
      503,
      "POSTIZ_DB_CONFIG_INVALID"
    );
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new SocialAnalyticsError(
      "POSTIZ_DATABASE_URL must use the postgres:// or postgresql:// scheme.",
      503,
      "POSTIZ_DB_CONFIG_INVALID"
    );
  }
  return raw;
}

function getPostizReadOnlyPool(): Pool {
  const connectionString = getValidatedDatabaseUrl();
  const ssl = parseSslOption(process.env.POSTIZ_DATABASE_SSL || "");
  const signature = createHash("sha256")
    .update(`${connectionString}\n${JSON.stringify(ssl ?? null)}`)
    .digest("hex");

  const existing = globalPostizDb.polarisPostizThreadsPool;
  if (existing && existing.signature === signature) {
    return existing.pool;
  }
  if (existing) {
    void existing.pool.end().catch(() => undefined);
  }

  const pool = new Pool({
    connectionString,
    ...(ssl !== undefined ? { ssl } : {}),
    max: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    // Enforce session-level read-only mode so Polaris can never mutate Postiz's database.
    options: "-c default_transaction_read_only=on"
  });

  globalPostizDb.polarisPostizThreadsPool = { signature, pool };
  return pool;
}

export function decryptPostizToken(rawToken: string): string {
  if (!rawToken.startsWith(POSTIZ_ENCRYPTED_PREFIX)) {
    return rawToken;
  }

  const keyBase64 = (process.env.POSTIZ_ENCRYPTION_KEY || "").trim();
  if (!keyBase64) {
    throw new SocialAnalyticsError(
      "Postiz Integration tokens are encrypted (enc:v1:). Configure POSTIZ_ENCRYPTION_KEY on the server.",
      503,
      "POSTIZ_ENCRYPTION_KEY_REQUIRED"
    );
  }

  const keyBuffer = Buffer.from(keyBase64, "base64");
  if (keyBuffer.length !== 32) {
    throw new SocialAnalyticsError(
      "POSTIZ_ENCRYPTION_KEY must decode to a 32-byte AES-256 key.",
      503,
      "POSTIZ_ENCRYPTION_KEY_INVALID"
    );
  }

  const rest = rawToken.slice(POSTIZ_ENCRYPTED_PREFIX.length);
  const sepIndex = rest.indexOf(":");
  if (sepIndex <= 0) {
    throw new SocialAnalyticsError(
      "Postiz Integration token has an unrecognized encryption format.",
      502,
      "POSTIZ_TOKEN_DECRYPT_FAILED"
    );
  }

  const expectedKeyId = rest.slice(0, sepIndex);
  const encodedPayload = rest.slice(sepIndex + 1);
  const actualKeyId = createHash("sha256").update(keyBuffer).digest("hex").slice(0, 8);
  if (expectedKeyId !== actualKeyId) {
    throw new SocialAnalyticsError(
      "POSTIZ_ENCRYPTION_KEY does not match the key used to encrypt Postiz tokens.",
      503,
      "POSTIZ_ENCRYPTION_KEY_INVALID"
    );
  }

  try {
    const payload = Buffer.from(encodedPayload, "base64");
    if (payload.length <= AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES) {
      throw new Error("Encrypted payload is truncated");
    }
    const iv = payload.subarray(0, AES_GCM_IV_BYTES);
    const authTag = payload.subarray(payload.length - AES_GCM_TAG_BYTES);
    const ciphertext = payload.subarray(AES_GCM_IV_BYTES, payload.length - AES_GCM_TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", keyBuffer, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new SocialAnalyticsError(
      "Failed to decrypt a Postiz Threads token. Verify POSTIZ_ENCRYPTION_KEY.",
      502,
      "POSTIZ_TOKEN_DECRYPT_FAILED"
    );
  }
}

export async function loadPostizIntegrationAccountsFromDb(
  providerIdentifier: string,
  options?: {
    namePriority?: "profile_first" | "name_first";
    includeRefreshToken?: boolean;
    idPattern?: RegExp;
  }
): Promise<PostizThreadsAccount[]> {
  const pool = getPostizReadOnlyPool();
  const orgId = (process.env.POSTIZ_ORGANIZATION_ID || "").trim();
  const namePriority = options?.namePriority ?? "profile_first";
  const includeRefreshToken = Boolean(options?.includeRefreshToken);
  const idPattern = options?.idPattern ?? META_NUMERIC_ID_PATTERN;

  const extraColumns = includeRefreshToken
    ? `,
        "refreshToken" AS refresh_token,
        "tokenExpiration" AS token_expiration`
    : "";

  const sql = orgId
    ? `
      SELECT
        "internalId" AS internal_id,
        "profile",
        "name",
        "customName" AS custom_name,
        "token"${extraColumns}
      FROM "Integration"
      WHERE "providerIdentifier" = $1
        AND "deletedAt" IS NULL
        AND "disabled" = false
        AND "organizationId" = $2
      ORDER BY
        CASE WHEN "tokenExpiration" IS NULL OR "tokenExpiration" > NOW() THEN 0 ELSE 1 END ASC,
        "updatedAt" DESC NULLS LAST,
        "createdAt" DESC
    `
    : `
      SELECT
        "internalId" AS internal_id,
        "profile",
        "name",
        "customName" AS custom_name,
        "token"${extraColumns}
      FROM "Integration"
      WHERE "providerIdentifier" = $1
        AND "deletedAt" IS NULL
        AND "disabled" = false
      ORDER BY
        CASE WHEN "tokenExpiration" IS NULL OR "tokenExpiration" > NOW() THEN 0 ELSE 1 END ASC,
        "updatedAt" DESC NULLS LAST,
        "createdAt" DESC
    `;

  let rows: RawPostizIntegrationRow[];
  try {
    const result = orgId
      ? await pool.query(sql, [providerIdentifier, orgId])
      : await pool.query(sql, [providerIdentifier]);
    rows = Array.isArray(result.rows) ? (result.rows as RawPostizIntegrationRow[]) : [];
  } catch (error) {
    if (error instanceof SocialAnalyticsError) throw error;
    throw new SocialAnalyticsError(
      `Could not read ${providerIdentifier} accounts from the Postiz database.`,
      502,
      "POSTIZ_DB_ERROR"
    );
  }

  const accountsById = new Map<string, PostizThreadsAccount>();
  for (const row of rows) {
    const id = typeof row.internal_id === "string" ? row.internal_id.trim() : "";
    const rawToken = typeof row.token === "string" ? row.token.trim() : "";
    const rawRefreshToken = typeof row.refresh_token === "string" ? row.refresh_token.trim() : "";
    if (!id || !idPattern.test(id) || accountsById.has(id)) continue;

    const accessToken = rawToken ? decryptPostizToken(rawToken).trim() : "";
    const refreshToken = includeRefreshToken && rawRefreshToken ? decryptPostizToken(rawRefreshToken).trim() : null;
    if (!accessToken && !refreshToken) continue;

    let tokenExpiration: string | null = null;
    if (row.token_expiration instanceof Date && !Number.isNaN(row.token_expiration.getTime())) {
      tokenExpiration = row.token_expiration.toISOString();
    } else if (typeof row.token_expiration === "string" && row.token_expiration.trim()) {
      const parsed = Date.parse(row.token_expiration);
      if (Number.isFinite(parsed)) {
        tokenExpiration = new Date(parsed).toISOString();
      }
    }

    const profile = typeof row.profile === "string" && row.profile.trim() ? row.profile.trim() : null;
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : null;
    const customName = typeof row.custom_name === "string" && row.custom_name.trim() ? row.custom_name.trim() : null;
    const accountName = namePriority === "name_first"
      ? (name ?? customName ?? profile ?? id)
      : (profile ?? name ?? customName ?? id);

    accountsById.set(id, {
      id,
      name: accountName,
      profile,
      accessToken,
      ...(includeRefreshToken ? { refreshToken, tokenExpiration } : {}),
      canReadInsights: true
    });
  }

  return Array.from(accountsById.values());
}

export async function loadThreadsAccountsFromPostizDb(): Promise<PostizThreadsAccount[]> {
  return loadPostizIntegrationAccountsFromDb("threads", { namePriority: "profile_first" });
}

export async function loadLinkedInPageAccountsFromPostizDb(): Promise<PostizThreadsAccount[]> {
  return loadPostizIntegrationAccountsFromDb("linkedin-page", { namePriority: "name_first" });
}

export async function loadXAccountsFromPostizDb(): Promise<PostizThreadsAccount[]> {
  return loadPostizIntegrationAccountsFromDb("x", { namePriority: "profile_first" });
}

export async function loadYouTubeAccountsFromPostizDb(): Promise<PostizThreadsAccount[]> {
  return loadPostizIntegrationAccountsFromDb("youtube", {
    namePriority: "name_first",
    includeRefreshToken: true,
    idPattern: YOUTUBE_CHANNEL_ID_PATTERN
  });
}
