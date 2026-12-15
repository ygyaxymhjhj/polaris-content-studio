import { createHash, randomUUID } from "node:crypto";
import type { ResultSetHeader, RowDataPacket } from "mysql2";
import { database } from "@/lib/project-db";
import { DEFAULT_POSTIZ_ENGINE_ID } from "@/lib/publishing-engines/types";
import { normalizeSocialPlatform } from "@/lib/social-account-platform";
import type { SocialAccount, SocialAccountAssignee } from "@/lib/types";

/**
 * MySQL DATETIME values are written and compared as explicit UTC strings. The pool sets timezone "Z",
 * but the database server's own timezone is unknown, so NOW() would disagree with a JavaScript-computed expiry.
 */
const utc = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ");

/** Authorisation attempts stop being trusted after the same 10 minutes as the connect cookie. */
export const CONNECT_ATTEMPT_TTL_MS = 600_000;

export type AccountOrigin = "connect" | "admin";

export interface SocialAccountRecord {
  integrationId: string;
  engineId: string;
  externalAccountId: string;
  provider: string;
  platform: string;
  rawProvider: string;
  accountName: string;
  accountHandle: string | null;
  nativeAccountId: string | null;
  accountGroupId: string | null;
  routingEnabled: boolean;
  channelType: string | null;
  requiresReminder: boolean;
  origin: AccountOrigin | null;
  /** Empty = unassigned (administrators only). */
  assignedUsers: SocialAccountAssignee[];
}

/**
 * Computes a deterministic Polaris-local integration ID for an upstream channel.
 * Legacy postiz-default channels preserve their raw ID unchanged; all other engines receive a
 * collision-free engine-scoped ID within VARCHAR(64) and /^[a-zA-Z0-9_-]{1,64}$/.
 */
export function makeLocalIntegrationId(engineId: string, externalAccountId: string): string {
  const normalizedEngine = (engineId || DEFAULT_POSTIZ_ENGINE_ID).trim().toLowerCase();
  const ext = externalAccountId.trim();
  if (normalizedEngine === DEFAULT_POSTIZ_ENGINE_ID && /^[a-zA-Z0-9_-]{1,64}$/.test(ext)) {
    return ext;
  }
  const prefixed = `${normalizedEngine}__${ext}`;
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(prefixed)) {
    return prefixed;
  }
  return `eng_${createHash("sha256").update(`${normalizedEngine}:${ext}`).digest("hex").slice(0, 32)}`;
}

const ACCOUNT_SELECT = `SELECT a.integration_id, a.engine_id, a.external_account_id, a.provider,
         a.platform, a.raw_provider, a.account_name, a.account_handle, a.native_account_id,
         a.account_group_id, a.routing_enabled, a.channel_type, a.requires_reminder, a.origin,
         u.id AS assigned_user_id, u.display_name AS assigned_user_name
    FROM social_accounts a
    LEFT JOIN social_account_assignments sa ON sa.integration_id = a.integration_id
    LEFT JOIN users u ON u.id = sa.user_id`;

function foldRecords(rows: RowDataPacket[]): Map<string, SocialAccountRecord> {
  const records = new Map<string, SocialAccountRecord>();
  for (const row of rows) {
    const integrationId = String(row.integration_id);
    let record = records.get(integrationId);
    if (!record) {
      const provider = String(row.provider || "");
      const rawProvider = String(row.raw_provider || provider || "");
      const platform = String(row.platform || normalizeSocialPlatform(rawProvider) || provider || "");
      record = {
        integrationId,
        engineId: typeof row.engine_id === "string" && row.engine_id.trim() ? row.engine_id.trim() : DEFAULT_POSTIZ_ENGINE_ID,
        externalAccountId: typeof row.external_account_id === "string" && row.external_account_id.trim()
          ? row.external_account_id.trim()
          : integrationId,
        provider,
        platform,
        rawProvider,
        accountName: String(row.account_name || ""),
        accountHandle: typeof row.account_handle === "string" && row.account_handle.trim() ? row.account_handle.trim() : null,
        nativeAccountId: typeof row.native_account_id === "string" && row.native_account_id.trim() ? row.native_account_id.trim() : null,
        accountGroupId: typeof row.account_group_id === "string" && row.account_group_id.trim() ? row.account_group_id.trim() : null,
        routingEnabled: row.routing_enabled === undefined || row.routing_enabled === null ? true : Number(row.routing_enabled) !== 0,
        channelType: typeof row.channel_type === "string" && row.channel_type.trim() ? row.channel_type.trim() : null,
        requiresReminder: Boolean(row.requires_reminder && Number(row.requires_reminder) !== 0),
        origin: row.origin === "connect" || row.origin === "admin" ? row.origin : null,
        assignedUsers: []
      };
      records.set(integrationId, record);
    }
    if (row.assigned_user_id) {
      record.assignedUsers.push({ id: String(row.assigned_user_id), name: String(row.assigned_user_name || "") });
    }
  }
  return records;
}

/** One predicate for every account-visibility decision; admins bypass it at the call site. */
export function isAccountAssignedTo(
  account: { assignedUsers?: readonly SocialAccountAssignee[] } | null | undefined,
  userId: string
): boolean {
  return Boolean(account?.assignedUsers?.some(user => user.id === userId));
}

/**
 * Detects duplicate routing to the same real-world social account across engines in one post.
 * Hard-blocks matching explicit accountGroupId or matching (platform, nativeAccountId).
 */
export function findDuplicateTargetConflict(records: readonly SocialAccountRecord[]): string | null {
  const seenGroups = new Map<string, SocialAccountRecord>();
  const seenNativeIds = new Map<string, SocialAccountRecord>();
  for (const record of records) {
    if (record.accountGroupId) {
      const existing = seenGroups.get(record.accountGroupId);
      if (existing && existing.integrationId !== record.integrationId) {
        return `Selected accounts "${existing.accountName || existing.integrationId}" and "${record.accountName || record.integrationId}" belong to the same account group. Choose only one publishing route per post.`;
      }
      seenGroups.set(record.accountGroupId, record);
    }
    const platform = (record.platform || normalizeSocialPlatform(record.rawProvider || record.provider) || "").toLowerCase();
    if (platform && record.nativeAccountId) {
      const key = `${platform}:${record.nativeAccountId}`;
      const existing = seenNativeIds.get(key);
      if (existing && existing.integrationId !== record.integrationId) {
        return `Selected accounts "${existing.accountName || existing.integrationId}" and "${record.accountName || record.integrationId}" point to the same social profile. Choose only one publishing route per post.`;
      }
      seenNativeIds.set(key, record);
    }
  }
  return null;
}

/**
 * Registers every channel configured publishing engines currently report. Missing rows are inserted
 * as unassigned (administrators assign them); existing rows only have their display/engine snapshot
 * refreshed — ownership, group and routing columns are never touched here.
 */
export async function syncSocialAccounts(accounts: SocialAccount[]): Promise<void> {
  if (!accounts.length) return;
  const values = accounts.map((account) => {
    const engineId = account.engineId || DEFAULT_POSTIZ_ENGINE_ID;
    const externalAccountId = account.externalAccountId || account.id;
    const rawProvider = (account.identifier || "").toLowerCase();
    const platform = account.platform || normalizeSocialPlatform(rawProvider) || rawProvider;
    return [
      account.id,
      engineId,
      externalAccountId,
      rawProvider,
      platform,
      rawProvider,
      account.name,
      account.handle ?? null,
      account.nativeAccountId ?? null,
      account.requiresReminder ? 1 : 0
    ];
  });
  const placeholders = values.map(() => "(?,?,?,?,?,?,?,?,?,?)").join(",");
  await database().execute(
    `INSERT INTO social_accounts
       (integration_id, engine_id, external_account_id, provider, platform, raw_provider,
        account_name, account_handle, native_account_id, requires_reminder)
     VALUES ${placeholders}
     ON DUPLICATE KEY UPDATE
       provider=VALUES(provider),
       platform=VALUES(platform),
       raw_provider=VALUES(raw_provider),
       account_name=VALUES(account_name),
       account_handle=COALESCE(VALUES(account_handle), account_handle),
       native_account_id=COALESCE(VALUES(native_account_id), native_account_id),
       requires_reminder=VALUES(requires_reminder)`,
    values.flat()
  );
}

/** Every registered channel with its assigned users, keyed by local integration id. */
export async function listSocialAccounts(): Promise<Map<string, SocialAccountRecord>> {
  const [rows] = await database().execute<RowDataPacket[]>(
    `${ACCOUNT_SELECT} ORDER BY a.integration_id, u.display_name, u.id`
  );
  return foldRecords(rows);
}

/** Single registry row; null when the channel has never been synced (or does not exist). */
export async function getSocialAccount(integrationId: string): Promise<SocialAccountRecord | null> {
  const [rows] = await database().execute<RowDataPacket[]>(
    `${ACCOUNT_SELECT} WHERE a.integration_id = ?`,
    [integrationId]
  );
  return foldRecords(rows).get(integrationId) ?? null;
}

/**
 * Records who started an authorisation and which channels existed beforehand on the target engine,
 * so the return callback can tell exactly which channel this member just added.
 */
export async function createConnectAttempt(entry: {
  stateHash: string;
  userId: string;
  engineId?: string;
  provider: string;
  snapshotIds: string[] | null;
  returnView?: string;
}): Promise<void> {
  const engineId = entry.engineId || DEFAULT_POSTIZ_ENGINE_ID;
  await database().execute(
    "INSERT INTO social_connect_attempts (state_hash, user_id, engine_id, provider, snapshot_ids, return_view, expires_at) VALUES (?,?,?,?,?,?,?)",
    [
      entry.stateHash,
      entry.userId,
      engineId,
      entry.provider,
      entry.snapshotIds ? JSON.stringify(entry.snapshotIds) : null,
      entry.returnView || "accounts",
      utc(new Date(Date.now() + CONNECT_ATTEMPT_TTL_MS))
    ]
  );
  await database().execute("DELETE FROM social_connect_attempts WHERE expires_at < ?", [utc(new Date())]);
}

export async function getConnectAttemptEngine(stateHash: string): Promise<string> {
  const [rows] = await database().execute<RowDataPacket[]>(
    "SELECT engine_id FROM social_connect_attempts WHERE state_hash=?",
    [stateHash]
  );
  const engineId = rows[0]?.engine_id;
  return typeof engineId === "string" && engineId.trim() ? engineId.trim() : DEFAULT_POSTIZ_ENGINE_ID;
}

function parseSnapshot(value: unknown): string[] | null {
  if (value == null) return null;
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

export interface ConnectCompletion {
  outcome: "returned" | "invalid" | "unconfirmed" | "conflict";
  returnView: string;
}

/** Claims one new integration and consumes its browser attempt in the same short transaction. */
export async function completeConnectAttempt(
  stateHash: string,
  userId: string,
  liveAccounts: SocialAccount[]
): Promise<ConnectCompletion> {
  const connection = await database().getConnection();
  try {
    await connection.beginTransaction();
    const [attempts] = await connection.execute<RowDataPacket[]>(
      "SELECT user_id, engine_id, provider, snapshot_ids, return_view, expires_at, consumed_at FROM social_connect_attempts WHERE state_hash=? FOR UPDATE",
      [stateHash]
    );
    const attempt = attempts[0];
    const now = utc(new Date());
    if (!attempt || String(attempt.user_id) !== userId || attempt.consumed_at != null || String(attempt.expires_at) <= now) {
      await connection.rollback();
      return { outcome: "invalid", returnView: "accounts" };
    }
    const returnView = String(attempt.return_view || "accounts");
    const engineId = typeof attempt.engine_id === "string" && attempt.engine_id.trim()
      ? attempt.engine_id.trim()
      : DEFAULT_POSTIZ_ENGINE_ID;
    const snapshotIds = parseSnapshot(attempt.snapshot_ids);
    const provider = String(attempt.provider).toLowerCase();
    const existedBefore = new Set(snapshotIds ?? []);
    const candidates = liveAccounts.filter((account) => {
      const externalId = (account.externalAccountId || account.id).trim();
      return externalId !== "" && externalId.toLowerCase() !== provider
        && !existedBefore.has(externalId) && !existedBefore.has(account.id)
        && account.identifier.toLowerCase() === provider;
    });
    // A provider-only fallback id is not an integration; ambiguous differences must stay unclaimed.
    if (!snapshotIds || candidates.length !== 1) {
      await connection.rollback();
      return { outcome: "unconfirmed", returnView };
    }
    const candidate = candidates[0];
    const externalAccountId = (candidate.externalAccountId || candidate.id).trim();
    const localIntegrationId = makeLocalIntegrationId(engineId, externalAccountId);
    const rawProvider = candidate.identifier.toLowerCase();
    const platform = candidate.platform || normalizeSocialPlatform(rawProvider) || rawProvider;

    await connection.execute(
      `INSERT INTO social_accounts
         (integration_id, engine_id, external_account_id, provider, platform, raw_provider,
          account_name, account_handle, native_account_id, requires_reminder)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE
         provider=VALUES(provider),
         platform=VALUES(platform),
         raw_provider=VALUES(raw_provider),
         account_name=VALUES(account_name),
         account_handle=COALESCE(VALUES(account_handle), account_handle),
         native_account_id=COALESCE(VALUES(native_account_id), native_account_id),
         requires_reminder=VALUES(requires_reminder)`,
      [
        localIntegrationId, engineId, externalAccountId, rawProvider, platform, rawProvider,
        candidate.name, candidate.handle ?? null, candidate.nativeAccountId ?? null, candidate.requiresReminder ? 1 : 0
      ]
    );
    // Connect and the admin replace-set serialize on this row.
    await connection.execute("SELECT integration_id FROM social_accounts WHERE integration_id=? FOR UPDATE", [localIntegrationId]);
    const [assignmentRows] = await connection.execute<RowDataPacket[]>(
      "SELECT user_id FROM social_account_assignments WHERE integration_id=? FOR UPDATE", [localIntegrationId]
    );
    const assignedUserIds = assignmentRows.map(row => String(row.user_id));
    if (!assignedUserIds.length) {
      await connection.execute(
        "INSERT INTO social_account_assignments (integration_id, user_id, created_at) VALUES (?,?,?)",
        [localIntegrationId, userId, utc(new Date())]
      );
      await connection.execute(
        "UPDATE social_accounts SET assigned_by_user_id=?, origin='connect' WHERE integration_id=?",
        [userId, localIntegrationId]
      );
    } else if (!assignedUserIds.includes(userId)) {
      // An existing assignment set is never extended by re-authorisation.
      await connection.rollback();
      return { outcome: "conflict", returnView };
    }
    // Check TTL again after SQL writes; crossing it must roll back the ownership change too.
    const consumedAt = utc(new Date());
    const [consumed] = await connection.execute<ResultSetHeader>(
      "UPDATE social_connect_attempts SET consumed_at=? WHERE state_hash=? AND user_id=? AND consumed_at IS NULL AND expires_at>?",
      [consumedAt, stateHash, userId, consumedAt]
    );
    if (consumed.affectedRows !== 1) {
      await connection.rollback();
      return { outcome: "invalid", returnView: "accounts" };
    }
    await connection.commit();
    return { outcome: "returned", returnView };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Administrator assignment: replaces the complete user set. An empty list returns the channel to
 * the unassigned pool (administrators only).
 */
export async function replaceAccountAssignments(
  integrationId: string,
  userIds: string[],
  adminUserId: string
): Promise<boolean> {
  const ids = [...new Set(userIds)];
  const connection = await database().getConnection();
  try {
    await connection.beginTransaction();
    const [accounts] = await connection.execute<RowDataPacket[]>(
      "SELECT integration_id FROM social_accounts WHERE integration_id=? FOR UPDATE",
      [integrationId]
    );
    if (!accounts.length) {
      await connection.rollback();
      return false;
    }
    await connection.execute("DELETE FROM social_account_assignments WHERE integration_id=?", [integrationId]);
    if (ids.length) {
      const now = utc(new Date());
      await connection.execute(
        `INSERT INTO social_account_assignments (integration_id, user_id, created_at)
         VALUES ${ids.map(() => "(?,?,?)").join(",")}`,
        ids.flatMap(userId => [integrationId, userId, now])
      );
      await connection.execute(
        "UPDATE social_accounts SET assigned_by_user_id=?, origin='admin' WHERE integration_id=?",
        [adminUserId, integrationId]
      );
    } else {
      await connection.execute(
        "UPDATE social_accounts SET assigned_by_user_id=NULL, origin=NULL WHERE integration_id=?",
        [integrationId]
      );
    }
    await connection.commit();
    return true;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** Join an ungrouped account to a peer without overwriting a concurrent grouping. */
export async function linkAccountGroup(integrationId: string, peerId: string): Promise<boolean> {
  const groupId = randomUUID();
  const [result] = await database().execute<ResultSetHeader>(
    `UPDATE social_accounts AS target JOIN social_accounts AS peer ON peer.integration_id=?
        SET target.account_group_id=COALESCE(peer.account_group_id, ?),
            peer.account_group_id=COALESCE(peer.account_group_id, ?)
      WHERE target.integration_id=? AND target.account_group_id IS NULL
        AND target.engine_id<>peer.engine_id AND target.platform=peer.platform AND target.platform<>''`,
    [peerId, groupId, groupId, integrationId]
  );
  return result.affectedRows > 0;
}

/** Administrator control for account routing (active vs backup route) and cross-engine grouping. */
export async function updateAccountRouting(
  integrationId: string,
  patch: { routingEnabled?: boolean; accountGroupId?: string | null }
): Promise<boolean> {
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  if (patch.routingEnabled !== undefined) {
    sets.push("routing_enabled=?");
    params.push(patch.routingEnabled ? 1 : 0);
  }
  if (patch.accountGroupId !== undefined) {
    sets.push("account_group_id=?");
    params.push(patch.accountGroupId);
  }
  if (!sets.length) return true;
  const [result] = await database().execute<ResultSetHeader>(
    `UPDATE social_accounts SET ${sets.join(", ")} WHERE integration_id=?`,
    [...params, integrationId]
  );
  return result.affectedRows > 0;
}
