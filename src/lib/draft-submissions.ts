import { createHash, randomUUID } from "node:crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { database } from "@/lib/project-db";
import { ownerHashFor } from "@/lib/auth";
import { getSocialAccount, isAccountAssignedTo } from "@/lib/social-accounts";
import { claimPostTarget, readSubmissionTarget, type ClaimTargetRow, type SubmitOutcome } from "@/lib/post-submission";
import { databaseEpoch, getManualPost } from "@/lib/posts";
import { createStrictDraft, fetchPostizIntegrations, fetchPostizPostDetails } from "@/lib/postiz";
import { getPublishingEngine } from "@/lib/publishing-engines/registry";
import { DEFAULT_POSTIZ_ENGINE_ID, type EngineStrictDraftResult, type PublishingEngineAdapter } from "@/lib/publishing-engines/types";
import { ensureMediaOnEngine } from "@/lib/media-engine-uploads";
import { recordSocialSubmission } from "@/lib/social-notifications";
import { normalizeSocialPlatform } from "@/lib/social-account-platform";
import { getVideoUpload } from "@/lib/video-uploads";
import { getImageUploads } from "@/lib/image-uploads";
import { areImageMediaIds, imageSelectionError } from "./image-types";
import { publishScheduleError, tiktokPostError, type PostPublishMode } from "@/lib/post-types";
import type { DraftSubmissionState, DraftSubmissionTask } from "./draft-submission-types";

const utc = (date: Date) => date.toISOString().slice(0, 23).replace("T", " ");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const LEASE_MS = 300_000;
const LEASE_RENEW_INTERVAL_MS = 60_000;
const UNKNOWN_WARNING = "The submission result could not be confirmed. Check the publishing engine before submitting again.";
const AUDIT_WARNING = "The draft was accepted, but local tracking could not be saved. Do not submit again.";

type Snapshot = {
  title?: string;
  content: string;
  imageUrl: string | null;
  imageMediaIds?: string[];
  videoMediaId?: string;
  youtubeCategoryId?: string | null;
  publishMode?: PostPublishMode;
  /** ISO UTC; present only for a scheduled post. */
  scheduledAt?: string;
  engineId?: string;
  externalAccountId?: string;
  rawProvider?: string;
  channelType?: string | null;
  requiresReminder?: boolean;
  platform: string;
  accountName: string;
  version?: number;
  rejectedBinding: ClaimTargetRow | null;
};
interface TaskRow extends RowDataPacket {
  id: string;
  owner_user_id: string;
  kind: "asset" | "manual";
  source_id: string;
  project_id: string | null;
  integration_id: string;
  engine_id?: string | null;
  attempt_id: string | null;
  fingerprint: string;
  snapshot: Snapshot | string;
  state: DraftSubmissionState;
  lease_token: string | null;
  audit_id: string | null;
  postiz_post_id: string | null;
  warning: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

function projectTask(row: TaskRow): DraftSubmissionTask {
  const timestamp = (value: string) => new Date(databaseEpoch(value)).toISOString();
  return {
    id: row.id, kind: row.kind, sourceId: row.source_id, projectId: row.project_id,
    integrationId: row.integration_id, state: row.state, auditId: row.audit_id, postId: row.postiz_post_id,
    warning: row.warning, error: row.error, createdAt: timestamp(row.created_at), updatedAt: timestamp(row.updated_at),
    finishedAt: row.finished_at ? timestamp(row.finished_at) : null
  };
}

export async function listDraftSubmissions(ownerUserId: string, options: { ids?: string[]; sourceIds?: string[]; projectId?: string }): Promise<DraftSubmissionTask[]> {
  const identifiers = options.ids?.length ? options.ids : options.sourceIds;
  if (!identifiers?.length || identifiers.length > 64) return [];
  const fields = "id, kind, source_id, project_id, integration_id, state, audit_id, postiz_post_id, warning, error, created_at, updated_at, finished_at";
  const [rows] = await database().execute<TaskRow[]>(
    `SELECT * FROM (SELECT ${fields}, ROW_NUMBER() OVER (
        PARTITION BY source_id, integration_id ORDER BY created_at DESC, id DESC) AS task_rank
      FROM draft_submissions WHERE owner_user_id=?
        AND ${options.ids?.length ? "id" : "source_id"} IN (${identifiers.map(() => "?").join(",")})
        ${options.ids?.length ? "" : "AND kind='asset' AND project_id <=> ?"}) AS ranked_tasks
      ${options.ids?.length ? "" : "WHERE task_rank=1"} ORDER BY created_at DESC, id DESC`,
    [ownerUserId, ...identifiers, ...(options.ids?.length ? [] : [options.projectId || null])]
  );
  return rows.map(projectTask);
}

async function insertTask(connection: PoolConnection, input: {
  id: string; ownerUserId: string; kind: "asset" | "manual"; sourceId: string; projectId?: string;
  integrationId: string; engineId: string; attemptId?: string; requestKey: string; fingerprint: string; activeKey: string; snapshot: Snapshot;
}): Promise<void> {
  const now = utc(new Date());
  if (input.engineId === DEFAULT_POSTIZ_ENGINE_ID) {
    // Preserve exact column list for default Postiz so legacy DB schemas & test stubs work seamlessly.
    await connection.execute(
      `INSERT INTO draft_submissions
         (id, owner_user_id, kind, source_id, project_id, integration_id, attempt_id, request_key,
          fingerprint, active_key, snapshot, state, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`,
      [input.id, input.ownerUserId, input.kind, input.sourceId, input.projectId || null, input.integrationId,
        input.attemptId || null, input.requestKey, input.fingerprint, input.activeKey, JSON.stringify(input.snapshot), now, now]
    );
  } else {
    await connection.execute(
      `INSERT INTO draft_submissions
         (id, owner_user_id, kind, source_id, project_id, integration_id, engine_id, attempt_id, request_key,
          fingerprint, active_key, snapshot, state, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`,
      [input.id, input.ownerUserId, input.kind, input.sourceId, input.projectId || null, input.integrationId, input.engineId,
        input.attemptId || null, input.requestKey, input.fingerprint, input.activeKey, JSON.stringify(input.snapshot), now, now]
    );
  }
}

type EnqueueOutcome = Exclude<SubmitOutcome, { kind: "ok" }> | { kind: "queued"; task: DraftSubmissionTask; post?: Awaited<ReturnType<typeof getManualPost>> } | Extract<SubmitOutcome, { kind: "ok" }>;

export async function enqueueManualSubmission(options: {
  userId: string;
  isAdmin: boolean;
  postId: string;
  integrationId: string;
  expectedVersion: number;
  expectedAuditId?: string;
}): Promise<EnqueueOutcome> {
  const account = await getSocialAccount(options.integrationId);
  if (!options.isAdmin && (account?.routingEnabled === false || !isAccountAssignedTo(account, options.userId))) {
    return { kind: "forbidden", message: "This social account is not assigned to you." };
  }
  const current = await readSubmissionTarget(database(), options.userId, options.postId, options.integrationId);
  const rejectedBinding = current?.status === "rejected" ? current : null;
  if (rejectedBinding && (!options.expectedAuditId || options.expectedAuditId !== rejectedBinding.audit_id || !rejectedBinding.postiz_post_id)) {
    return { kind: "conflict" };
  }
  const engineId = account?.engineId || DEFAULT_POSTIZ_ENGINE_ID;
  const platform = account?.platform || normalizeSocialPlatform(account?.rawProvider || account?.provider) || account?.provider || "unknown";
  const taskId = randomUUID();
  const claim = await claimPostTarget({
    ...options, platform, accountName: account?.accountName || options.integrationId, rejectedBinding,
    enqueue: async (connection, frozen) => {
      const imageMediaIds = frozen.imageMediaIds?.map(id => id.toLowerCase());
      await insertTask(connection, {
        id: taskId, ownerUserId: options.userId, kind: "manual", sourceId: options.postId,
        integrationId: options.integrationId, engineId, attemptId: frozen.attemptId,
        requestKey: digest(["manual", frozen.attemptId]), fingerprint: digest([options.postId, options.integrationId, options.expectedVersion, options.expectedAuditId,
          ...(frozen.videoMediaId ? [{ videoMediaId: frozen.videoMediaId }] : []),
          ...(imageMediaIds?.length ? [{ imageMediaIds }] : [])]),
        activeKey: digest(["manual", options.userId, options.postId, options.integrationId]),
        snapshot: { title: frozen.title, content: frozen.content, imageUrl: frozen.imageDataUrl,
          ...(imageMediaIds !== undefined ? { imageMediaIds } : {}),
          ...(frozen.videoMediaId ? { videoMediaId: frozen.videoMediaId } : {}),
          ...(frozen.youtubeCategoryId ? { youtubeCategoryId: frozen.youtubeCategoryId } : {}),
          engineId,
          ...(account?.externalAccountId ? { externalAccountId: account.externalAccountId } : {}),
          ...(account?.rawProvider ? { rawProvider: account.rawProvider } : {}),
          ...(account?.channelType ? { channelType: account.channelType } : {}),
          ...(account?.requiresReminder ? { requiresReminder: true } : {}),
          platform,
          publishMode: frozen.publishMode, ...(frozen.scheduledAt ? { scheduledAt: frozen.scheduledAt } : {}),
          accountName: account?.accountName || options.integrationId, version: options.expectedVersion, rejectedBinding }
      });
    }
  });
  if (claim.kind === "accepted") {
    const post = await getManualPost(options.userId, options.postId);
    return post ? { kind: "ok", post } : { kind: "not_found" };
  }
  if (claim.kind !== "claimed") return claim;
  const [task] = await listDraftSubmissions(options.userId, { ids: [taskId] });
  return { kind: "queued", task, post: await getManualPost(options.userId, options.postId) };
}

export async function enqueueAssetSubmission(input: {
  userId: string; isAdmin: boolean; projectId?: string; assetId: string; integrationId: string;
  content: string; imageUrl?: string; imageMediaIds?: string[]; videoMediaId?: string; platform?: string; requestId: string; expectedAuditId?: string;
}): Promise<EnqueueOutcome> {
  if (input.imageMediaIds !== undefined && !areImageMediaIds(input.imageMediaIds)) return { kind: "validation", message: "The image attachments are invalid." };
  const imageMediaIds = input.imageMediaIds?.map(id => id.toLowerCase());
  if (imageMediaIds?.length && input.imageUrl) return { kind: "validation", message: "Choose uploaded images or an inline image, not both." };
  const imageUrl = imageMediaIds === undefined ? input.imageUrl || null : null;
  const account = await getSocialAccount(input.integrationId);
  if (!input.isAdmin && (account?.routingEnabled === false || !isAccountAssignedTo(account, input.userId))) {
    return { kind: "forbidden", message: "This social account is not assigned to you." };
  }
  const engineId = account?.engineId || DEFAULT_POSTIZ_ENGINE_ID;
  const platform = account?.platform || normalizeSocialPlatform(account?.rawProvider || account?.provider || input.platform) || account?.provider || input.platform || "unknown";
  const mediaError = imageSelectionError(platform, imageMediaIds?.length ?? Number(Boolean(imageUrl)), Boolean(input.videoMediaId));
  if (mediaError) return { kind: "validation", message: mediaError };
  if (platform.toLowerCase() === "tiktok") {
    const contentError = tiktokPostError(undefined, input.content, Boolean(input.videoMediaId));
    if (contentError) return { kind: "validation", message: contentError };
  }
  const scope = ["asset", input.userId, input.projectId || null, input.assetId, input.integrationId];
  // Keep the legacy image/text digest unchanged so successful pre-video snapshots still deduplicate.
  const fingerprint = digest([...scope, input.content, imageUrl, input.expectedAuditId || null,
    ...(input.videoMediaId ? [{ videoMediaId: input.videoMediaId }] : []),
    ...(imageMediaIds?.length ? [{ imageMediaIds }] : [])]);
  const requestKey = digest([input.userId, input.requestId]);
  const activeKey = digest(scope);
  const connection = await database().getConnection();
  try {
    await connection.beginTransaction();
    // This owner lock serializes short enqueue decisions, not external work; unique keys remain the backstop.
    await connection.execute("SELECT id FROM users WHERE id=? FOR UPDATE", [input.userId]);
    if (input.projectId) {
      const [projects] = await connection.execute<RowDataPacket[]>("SELECT id FROM projects WHERE id=? AND owner_hash=? FOR SHARE", [input.projectId, ownerHashFor(input.userId)]);
      if (!projects.length) { await connection.rollback(); return { kind: "forbidden", message: "This project does not belong to you." }; }
    }
    if (imageMediaIds !== undefined) {
      try { await getImageUploads(input.userId, imageMediaIds, connection); }
      catch { await connection.rollback(); return { kind: "validation", message: "The image attachments are unavailable in this account." }; }
    }
    if (input.videoMediaId !== undefined && !await getVideoUpload(input.userId, input.videoMediaId, connection)) {
      await connection.rollback();
      return { kind: "validation", message: "The video attachment is unavailable in this account." };
    }
    const [existing] = await connection.execute<TaskRow[]>(
      `SELECT * FROM draft_submissions WHERE owner_user_id=? AND
        (request_key=? OR active_key=? OR (fingerprint=? AND state='succeeded'))
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [input.userId, requestKey, activeKey, fingerprint]
    );
    if (existing.length) {
      await connection.rollback();
      if (existing[0].fingerprint !== fingerprint) return { kind: existing[0].state === "unknown" ? "unconfirmed" : "in_flight" };
      return { kind: "queued", task: projectTask(existing[0]) };
    }
    let rejectedBinding: ClaimTargetRow | null = null;
    if (input.expectedAuditId) {
      const [bindings] = await connection.execute<ClaimTargetRow[]>(
        `SELECT 'rejected' AS status, a.id AS audit_id, a.postiz_post_id, a.created_at AS submitted_at,
                tracking.postiz_publish_date
           FROM social_publishes a JOIN social_post_tracking tracking ON tracking.publish_audit_id=a.id
             AND CAST(tracking.postiz_post_id AS BINARY)=CAST(a.postiz_post_id AS BINARY)
          WHERE a.id=? AND a.asset_id=? AND a.integration_id=? AND a.published_by=? AND a.project_id <=> ?
            AND tracking.state='DRAFT' AND tracking.review_status='rejected'`,
        [input.expectedAuditId, input.assetId, input.integrationId, input.userId, input.projectId || null]
      );
      rejectedBinding = bindings[0] ?? null;
      if (!rejectedBinding) { await connection.rollback(); return { kind: "conflict" }; }
    }
    const taskId = randomUUID();
    await insertTask(connection, {
      id: taskId, ownerUserId: input.userId, kind: "asset", sourceId: input.assetId, projectId: input.projectId,
      integrationId: input.integrationId, engineId, requestKey, fingerprint, activeKey,
      snapshot: { content: input.content, imageUrl,
        ...(imageMediaIds !== undefined ? { imageMediaIds } : {}),
        ...(input.videoMediaId ? { videoMediaId: input.videoMediaId } : {}),
        engineId,
        ...(account?.externalAccountId ? { externalAccountId: account.externalAccountId } : {}),
        ...(account?.rawProvider ? { rawProvider: account.rawProvider } : {}),
        ...(account?.channelType ? { channelType: account.channelType } : {}),
        ...(account?.requiresReminder ? { requiresReminder: true } : {}),
        platform,
        accountName: account?.accountName || input.integrationId, rejectedBinding }
    });
    await connection.commit();
    const [tasks] = await connection.execute<TaskRow[]>(
      "SELECT * FROM draft_submissions WHERE id=? AND owner_user_id=?", [taskId, input.userId]
    );
    return { kind: "queued", task: projectTask(tasks[0]) };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

type Completion = { state: "succeeded" | "failed" | "unknown"; postId?: string; auditId?: string; warning?: string; error?: string };

async function completeTask(task: TaskRow, snapshot: Snapshot, result: Completion): Promise<void> {
  const connection = await database().getConnection();
  const now = utc(new Date());
  try {
    await connection.beginTransaction();
    const [updated] = await connection.execute<ResultSetHeader>(
      `UPDATE draft_submissions SET state=?, postiz_post_id=?, audit_id=?, warning=?, error=?,
          active_key=IF(?='unknown',active_key,NULL), finished_at=?, updated_at=?, lease_expires_at=NULL
        WHERE id=? AND lease_token=? AND state IN ('running','unknown')`,
      [result.state, result.postId || null, result.auditId || null, result.warning?.slice(0, 512) || null,
        result.error?.slice(0, 512) || null, result.state, now, now, task.id, task.lease_token]
    );
    if (updated.affectedRows && task.kind === "manual") {
      const restore = result.state === "failed" ? snapshot.rejectedBinding : null;
      await connection.execute(
        `UPDATE post_targets SET status=?, postiz_post_id=?, audit_id=?, warning=?, error=?, submitted_at=?, updated_at=?
          WHERE post_id=? AND integration_id=? AND attempt_id=? AND status IN ('submitting','pending_unknown')`,
        [restore || result.state === "succeeded" ? "accepted" : result.state === "unknown" ? "pending_unknown" : "failed",
          restore?.postiz_post_id || result.postId || null, restore?.audit_id || result.auditId || null,
          result.warning?.slice(0, 512) || null, result.error?.slice(0, 512) || null,
          restore?.submitted_at || (result.state === "unknown" ? null : now), now, task.source_id, task.integration_id, task.attempt_id]
      );
    }
    await connection.commit();
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function renewTaskLease(task: TaskRow): Promise<boolean> {
  if (!task.lease_token) return false;
  const now = new Date();
  const [updated] = await database().execute<ResultSetHeader>(
    "UPDATE draft_submissions SET lease_expires_at=?, updated_at=? WHERE id=? AND state='running' AND lease_token=? AND lease_expires_at>?",
    [utc(new Date(now.getTime() + LEASE_MS)), utc(now), task.id, task.lease_token, utc(now)]
  );
  return updated.affectedRows === 1;
}

export async function recoverDraftSubmissions(): Promise<void> {
  const [expired] = await database().execute<TaskRow[]>(
    "SELECT * FROM draft_submissions WHERE state='running' AND lease_expires_at<=? LIMIT 100", [utc(new Date())]
  );
  for (const task of expired) {
    await completeTask(task, typeof task.snapshot === "string" ? JSON.parse(task.snapshot) : task.snapshot,
      { state: "unknown", warning: UNKNOWN_WARNING });
  }
}

async function claimTask(): Promise<TaskRow | null> {
  const connection = await database().getConnection();
  try {
    await connection.beginTransaction();
    const [tasks] = await connection.execute<TaskRow[]>("SELECT * FROM draft_submissions WHERE state='queued' ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED");
    const task = tasks[0];
    if (!task) { await connection.rollback(); return null; }
    const leaseToken = randomUUID();
    const [updated] = await connection.execute<ResultSetHeader>(
      "UPDATE draft_submissions SET state='running', lease_token=?, lease_expires_at=?, updated_at=? WHERE id=? AND state='queued'",
      [leaseToken, utc(new Date(Date.now() + LEASE_MS)), utc(new Date()), task.id]
    );
    await connection.commit();
    return updated.affectedRows ? { ...task, state: "running", lease_token: leaseToken } : null;
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function verifyRejected(snapshot: Snapshot, engineId: string, adapter: PublishingEngineAdapter | null): Promise<boolean> {
  const binding = snapshot.rejectedBinding;
  if (!binding) return true;
  if (adapter && !adapter.capabilities.supportsRejectionStatus) return false;
  const submittedAt = databaseEpoch(binding.submitted_at);
  if (!submittedAt || !binding.postiz_post_id) return false;
  const publishDate = databaseEpoch(binding.postiz_publish_date);
  const dates = [submittedAt, ...(publishDate ? [publishDate] : [])];
  const range = {
    startDate: new Date(Math.min(...dates) - 86_400_000),
    endDate: new Date(Math.max(Date.now(), ...dates) + 86_400_000)
  };
  const details = engineId === DEFAULT_POSTIZ_ENGINE_ID
    ? await fetchPostizPostDetails([binding.postiz_post_id], range)
    : (await adapter!.fetchPostDetails([binding.postiz_post_id], range)).details;
  const upstream = details.get(binding.postiz_post_id);
  return upstream?.id === binding.postiz_post_id && upstream.state === "DRAFT" && upstream.saveAction === "pass";
}

interface VerifiedTargetAccount {
  externalId: string;
  name: string;
  rawProvider: string;
  platform: string;
  channelType?: string | null;
  requiresReminder?: boolean;
}

async function verifyLiveTargetAccount(
  engineId: string,
  externalAccountId: string,
  adapter: PublishingEngineAdapter | null
): Promise<VerifiedTargetAccount> {
  if (engineId === DEFAULT_POSTIZ_ENGINE_ID) {
    const live = await fetchPostizIntegrations();
    const liveAccount = live.accounts.find((candidate) => (candidate.externalAccountId || candidate.id) === externalAccountId || candidate.id === externalAccountId);
    if (!live.configured || live.error || !liveAccount || liveAccount.disabled) {
      throw new Error("The target account could not be verified. No draft was created.");
    }
    const rawProvider = liveAccount.identifier.toLowerCase();
    return {
      externalId: liveAccount.externalAccountId || liveAccount.id,
      name: liveAccount.name,
      rawProvider,
      platform: liveAccount.platform || normalizeSocialPlatform(rawProvider) || rawProvider
    };
  }
  if (!adapter) {
    throw new Error("The target publishing engine is not configured. No draft was created.");
  }
  if (adapter.getChannel) {
    const channel = await adapter.getChannel(externalAccountId).catch(() => null);
    if (channel && !channel.disabled) {
      return {
        externalId: channel.externalId,
        name: channel.name,
        rawProvider: channel.rawProvider,
        platform: channel.platform || channel.rawProvider,
        channelType: channel.channelType,
        requiresReminder: channel.requiresReminder
      };
    }
    if (channel && channel.disabled) {
      throw new Error("The target account is disconnected or locked. No draft was created.");
    }
  }
  const live = await adapter.listChannels();
  const channel = live.accounts.find((candidate) => candidate.externalId === externalAccountId);
  if (live.error || !channel || channel.disabled) {
    throw new Error("The target account could not be verified. No draft was created.");
  }
  return {
    externalId: channel.externalId,
    name: channel.name,
    rawProvider: channel.rawProvider,
    platform: channel.platform || channel.rawProvider,
    channelType: channel.channelType,
    requiresReminder: channel.requiresReminder
  };
}

async function executeTask(task: TaskRow): Promise<void> {
  const snapshot: Snapshot = typeof task.snapshot === "string" ? JSON.parse(task.snapshot) : task.snapshot;
  let createStarted = false;
  let completion: Completion | null = null;
  let relayLeaseTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const [users] = await database().execute<RowDataPacket[]>("SELECT role, disabled, display_name FROM users WHERE id=?", [task.owner_user_id]);
    const account = await getSocialAccount(task.integration_id);
    if (!users[0] || Number(users[0].disabled)
      || (users[0].role !== "admin" && (account?.routingEnabled === false || !isAccountAssignedTo(account, task.owner_user_id)))) {
      throw new Error("Submission permission changed. No draft was created.");
    }
    if (task.project_id) {
      const [projects] = await database().execute<RowDataPacket[]>("SELECT id FROM projects WHERE id=? AND owner_hash=?", [task.project_id, ownerHashFor(task.owner_user_id)]);
      if (!projects.length) throw new Error("The source project is no longer available. No draft was created.");
    }
    if (snapshot.imageMediaIds !== undefined && !areImageMediaIds(snapshot.imageMediaIds)) throw new Error("The frozen image references are invalid. No draft was created.");
    if (snapshot.imageMediaIds?.length && snapshot.imageUrl) throw new Error("The frozen snapshot contains mixed image sources. No draft was created.");
    const imageUrl = snapshot.imageMediaIds === undefined ? snapshot.imageUrl || undefined : undefined;
    if (snapshot.videoMediaId && (imageUrl || snapshot.imageMediaIds?.length)) throw new Error("The frozen snapshot contains both image and video. No draft was created.");
    const publishMode = snapshot.publishMode ?? "draft";
    const scheduleError = publishScheduleError(publishMode, snapshot.scheduledAt);
    if (scheduleError) throw new Error(`${scheduleError} No post was submitted.`);
    const images = snapshot.imageMediaIds !== undefined ? await getImageUploads(task.owner_user_id, snapshot.imageMediaIds) : undefined;
    const video = snapshot.videoMediaId ? await getVideoUpload(task.owner_user_id, snapshot.videoMediaId) : null;
    if (snapshot.videoMediaId && !video) throw new Error("The video attachment is unavailable in this account. No draft was created.");

    const engineId = task.engine_id || account?.engineId || snapshot.engineId || DEFAULT_POSTIZ_ENGINE_ID;
    const externalAccountId = account?.externalAccountId || snapshot.externalAccountId || task.integration_id;
    const adapter = getPublishingEngine(engineId);

    const liveAccount = await verifyLiveTargetAccount(engineId, externalAccountId, adapter);
    const canonicalPlatform = normalizeSocialPlatform(liveAccount.platform || snapshot.platform) || liveAccount.platform || snapshot.platform;
    const mediaError = imageSelectionError(canonicalPlatform, images?.length ?? Number(Boolean(imageUrl)), Boolean(video));
    if (mediaError) throw new Error(`${mediaError} No draft was created.`);
    if (!await verifyRejected(snapshot, engineId, adapter)) throw new Error("The publishing engine no longer confirms this draft as rejected. No retry was submitted.");
    if (snapshot.rejectedBinding) {
      const [bindings] = await database().execute<RowDataPacket[]>(
        `SELECT a.id FROM social_publishes a JOIN social_post_tracking tracking ON tracking.publish_audit_id=a.id
            AND CAST(tracking.postiz_post_id AS BINARY)=CAST(a.postiz_post_id AS BINARY)
          WHERE a.id=? AND a.asset_id=? AND a.integration_id=? AND a.published_by=? AND a.project_id <=> ?
            AND CAST(a.postiz_post_id AS BINARY)=CAST(? AS BINARY)
            AND tracking.state='DRAFT' AND tracking.review_status='rejected'`,
        [snapshot.rejectedBinding.audit_id, task.source_id, task.integration_id, task.owner_user_id,
          task.project_id, snapshot.rejectedBinding.postiz_post_id]
      );
      if (!bindings.length) throw new Error("The frozen submission binding changed. No draft was created.");
    }
    // Recheck the entire frozen attempt after external verification, never a stale tab's authorization.
    if (task.kind === "manual") {
      const [targets] = await database().execute<RowDataPacket[]>(
        `SELECT t.attempt_id FROM post_targets t JOIN posts p ON p.id=t.post_id
          WHERE t.post_id=? AND t.integration_id=? AND p.owner_user_id=? AND t.attempt_id=?
            AND t.status='submitting' AND p.version=? AND t.snapshot_version=?`,
        [task.source_id, task.integration_id, task.owner_user_id, task.attempt_id, snapshot.version ?? 0, snapshot.version ?? 0]
      );
      if (!targets.length) throw new Error("The frozen submission binding changed. No draft was created.");
    }

    // Ensure media exists on the target engine BEFORE createStarted=true so relay failures stay safely retryable.
    let resolvedImages: Array<{ id: string; path: string }> | undefined;
    let resolvedVideo: { id: string; path: string } | undefined;
    if (engineId === DEFAULT_POSTIZ_ENGINE_ID && !adapter) {
      // Pure mock fallback when POSTIZ_API_URL is unset in tests that stub @/lib/postiz directly.
      resolvedImages = images?.map((image) => ({ id: image.postizMediaId, path: image.postizPath }));
      resolvedVideo = video ? { id: video.postizMediaId, path: video.postizPath } : undefined;
    } else if (images !== undefined || video) {
      const relayAbort = new AbortController();
      relayLeaseTimer = setInterval(() => {
        void renewTaskLease(task).then((ok) => { if (!ok) relayAbort.abort(); }).catch(() => relayAbort.abort());
      }, LEASE_RENEW_INTERVAL_MS);
      relayLeaseTimer.unref?.();
      try {
        if (images !== undefined) {
          resolvedImages = [];
          for (const image of images) {
            const receipt = await ensureMediaOnEngine({
              ownerUserId: task.owner_user_id,
              mediaKind: "image",
              mediaId: image.id,
              targetEngineId: engineId,
              legacyReceipt: { postizMediaId: image.postizMediaId, postizPath: image.postizPath },
              filename: image.name,
              signal: relayAbort.signal
            });
            resolvedImages.push(receipt);
          }
        }
        if (video) {
          resolvedVideo = await ensureMediaOnEngine({
            ownerUserId: task.owner_user_id,
            mediaKind: "video",
            mediaId: video.id,
            targetEngineId: engineId,
            legacyReceipt: { postizMediaId: video.postizMediaId, postizPath: video.postizPath },
            filename: video.name,
            signal: relayAbort.signal
          });
        }
      } finally {
        clearInterval(relayLeaseTimer);
        relayLeaseTimer = null;
      }
    }

    const [lease] = await database().execute<RowDataPacket[]>(
      "SELECT id FROM draft_submissions WHERE id=? AND state='running' AND lease_token=? AND lease_expires_at>?",
      [task.id, task.lease_token, utc(new Date())]
    );
    if (!lease.length) return;
    createStarted = true;

    let result: EngineStrictDraftResult;
    if (engineId === DEFAULT_POSTIZ_ENGINE_ID) {
      result = await createStrictDraft({
        integrationId: liveAccount.externalId,
        title: snapshot.title,
        content: snapshot.content,
        imageUrl,
        ...(resolvedImages !== undefined ? { uploadedImages: resolvedImages } : {}),
        ...(resolvedVideo ? { uploadedMedia: resolvedVideo } : {}),
        publishMode,
        ...(snapshot.scheduledAt ? { scheduledAt: snapshot.scheduledAt } : {}),
        platform: liveAccount.rawProvider || snapshot.platform
      });
    } else {
      if (!adapter) throw new Error("The target publishing engine is not configured.");
      result = await adapter.createStrictDraft({
        externalAccountId: liveAccount.externalId,
        title: snapshot.title,
        content: snapshot.content,
        imageUrl,
        ...(resolvedImages !== undefined ? { uploadedImages: resolvedImages } : {}),
        ...(resolvedVideo ? { uploadedMedia: resolvedVideo } : {}),
        publishMode,
        ...(snapshot.scheduledAt ? { scheduledAt: snapshot.scheduledAt } : {}),
        platform: canonicalPlatform,
        rawProvider: liveAccount.rawProvider || snapshot.rawProvider,
        channelType: liveAccount.channelType ?? snapshot.channelType ?? null,
        requiresReminder: liveAccount.requiresReminder ?? snapshot.requiresReminder ?? false,
        youtubeCategoryId: snapshot.youtubeCategoryId ?? null
      });
    }

    if (result.success) {
      completion = { state: "succeeded", postId: result.postId, warning: result.warning };
      try {
        const registration = await recordSocialSubmission({
          projectId: task.project_id || undefined, assetId: task.source_id, platform: liveAccount.rawProvider || canonicalPlatform,
          integrationId: task.integration_id, engineId, accountName: liveAccount.name || snapshot.accountName,
          publishedBy: task.owner_user_id, publishedByName: String(users[0].display_name),
          contentPreview: snapshot.content.slice(0, 200), postizPostId: result.postId,
          status: publishMode === "draft" ? "drafted" : "queued",
          ...(publishMode === "schedule" && snapshot.scheduledAt ? { scheduledAt: snapshot.scheduledAt } : {})
        });
        completion.auditId = registration.auditId;
        completion.warning = [result.warning, registration.warning || (!registration.auditId ? AUDIT_WARNING : "")].filter(Boolean).join(" ") || undefined;
      } catch { completion.warning = [result.warning, AUDIT_WARNING].filter(Boolean).join(" "); }
    } else {
      completion = result.uncertain ? { state: "unknown", warning: UNKNOWN_WARNING }
        : { state: "failed", error: publishMode === "draft" ? "The publishing engine refused the draft. No draft was created." : "The publishing engine refused the post. Nothing was published." };
      if (!result.uncertain) {
        try {
          const registration = await recordSocialSubmission({ projectId: task.project_id || undefined,
            assetId: task.source_id, platform: liveAccount.rawProvider || canonicalPlatform, integrationId: task.integration_id,
            engineId, accountName: liveAccount.name || snapshot.accountName, publishedBy: task.owner_user_id,
            publishedByName: String(users[0].display_name), contentPreview: snapshot.content.slice(0, 200), status: "failed" });
          completion.auditId = registration.auditId;
        } catch { /* The task itself retains a definite failure even when supplementary auditing is unavailable. */ }
      }
    }
  } catch (error) {
    completion ??= createStarted ? { state: "unknown", warning: UNKNOWN_WARNING }
      : { state: "failed", error: error instanceof Error ? error.message : "Submission validation failed. No draft was created." };
  } finally {
    if (relayLeaseTimer) clearInterval(relayLeaseTimer);
  }
  if (completion) await completeTask(task, snapshot, completion);
}

export async function processDraftSubmissions(limit = 4): Promise<number> {
  await recoverDraftSubmissions();
  let processed = 0;
  for (let index = 0; index < limit; index++) {
    const task = await claimTask();
    if (!task) break;
    await executeTask(task);
    processed++;
  }
  return processed;
}
