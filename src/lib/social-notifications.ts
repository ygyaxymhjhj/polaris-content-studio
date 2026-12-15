import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ResultSetHeader, RowDataPacket } from "mysql2";
import type { PoolConnection } from "mysql2/promise";
import { database } from "@/lib/project-db";
import { readFeishuConfig, sendFeishuMessage } from "@/lib/feishu";
import { fetchPostizPostDetails, getPostizUiUrl, type PostizPostDetails as PostDetails } from "@/lib/postiz";
import { getPublishingEngine } from "@/lib/publishing-engines/registry";
import { DEFAULT_POSTIZ_ENGINE_ID, PublishingEngineError } from "@/lib/publishing-engines/types";

export type SocialSubmissionEntry = {
  projectId?: string;
  assetId: string;
  platform: string;
  integrationId: string;
  engineId?: string;
  accountName: string;
  publishedBy: string;
  publishedByName: string;
  contentPreview: string;
  postizPostId?: string;
  /** "queued" is a scheduled or now-publish hand-off; only "drafted" enters the review flow. */
  status: "drafted" | "queued" | "failed";
  /** ISO UTC publish time for a scheduled post. */
  scheduledAt?: string;
  error?: string;
};

export type SocialDeliverySummary = { sent: number; failed: number; skipped: number };
export type SocialWorkerSummary = SocialDeliverySummary & {
  checked: number;
  confirmed: number;
  locked: boolean;
  warning?: string;
};

type FeishuConfig = NonNullable<Awaited<ReturnType<typeof readFeishuConfig>>>;
type NotificationEvent = "draft_submitted" | "draft_rejected" | "published" | "publish_failed";
type PostState = "DRAFT" | "QUEUE" | "PUBLISHED" | "ERROR";
type SaveAction = "pass" | "update" | "draft" | "schedule" | "now";
type NotificationPayload = {
  applicantId: string;
  applicantName: string;
  platform: string;
  accountName: string;
  summary: string;
  assetId: string;
  integrationId: string;
  engineId?: string;
  projectId?: string;
  postizPostId?: string;
  occurredAt: string;
  timeKind: "submission" | "publication" | "confirmation" | "detection";
  releaseUrl?: string;
  failureReason?: string;
  failureDetail?: string;
};

const MAX_DELIVERY_ATTEMPTS = 5;
const DELIVERY_BACKOFF_SECONDS = [60, 300, 900, 3600];
const LEASE_DURATION_MS = 300_000;
const WORKER_BUDGET_MS = 45_000;
const WORKER_TASK_RESERVE_MS = 5_000;
// The list API filters publishDate, not creation time. Unknown moves beyond this horizon need operator review.
const UNKNOWN_PUBLISH_HORIZON_MS = 365 * 86_400_000;
const BUFFER_DRAFT_POLL_INTERVAL_MS = 10 * 60_000;
const BUFFER_MAX_SCHEDULE_SKIP_MS = 6 * 60 * 60_000;
const LOCAL_SAVE_WARNING = "Postiz 已收到投稿，但本地审计或通知记录保存失败；请勿重复投稿。";
const CONFIG_READ_ERROR = "飞书通知配置暂不可用。";
const DELIVERY_ERROR = "飞书通知发送失败，系统将按重试策略处理。";

// DATETIME has no timezone: never mix server NOW() with application-computed deadlines.
function formatUtc(date: Date): string {
  return date.toISOString().slice(0, 23).replace("T", " ");
}

function parseDatabaseUtc(value: unknown): Date {
  if (value instanceof Date) return value;
  return new Date(String(value).replace(" ", "T") + "Z");
}

function parsePublishDate(value: unknown): Date | null {
  if (typeof value !== "string" || !/(Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function parseSaveAction(value: unknown): SaveAction | null {
  return typeof value === "string" && ["pass", "update", "draft", "schedule", "now"].includes(value)
    ? value as SaveAction : null;
}

function shortenText(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join("");
}

function resolveEngineUiUrl(engineId?: string): string | null {
  const normalized = engineId || DEFAULT_POSTIZ_ENGINE_ID;
  if (normalized === DEFAULT_POSTIZ_ENGINE_ID) return getPostizUiUrl();
  return getPublishingEngine(normalized)?.getUiUrl() ?? null;
}

function describePublishFailure(value: string | null | undefined, engineLabel = "Postiz"): string {
  if (!value?.trim()) return `${engineLabel} 未返回具体原因。`;
  if (/aspect ratio/i.test(value)) return "视频宽高比不符合平台要求。";
  if (/(?:user|account) is restricted|restricted from posting|banned from posting/i.test(value)) return "社交账号受到平台发布限制。";
  if (/\breconnect\b|refresh channel needed|re-?authoriz|(?:access token|authorization).{0,40}expir/i.test(value)) return "社交账号需要重新授权。";
  if (/too large|file size.{0,30}(?:limit|exceed)/i.test(value)) return "媒体文件大小超过平台限制。";
  if (/unsupported (?:media|video|file) (?:format|type)|unsupported codec/i.test(value)) return "平台不支持该媒体格式或编码。";
  if (/rate limit|too many requests/i.test(value)) return "平台限制了发布请求频率。";
  return `${engineLabel} 返回了平台错误。`;
}

function summarizePostizError(value: string | undefined): string | undefined {
  let message = value?.trim();
  if (!message) return;
  if (/^(?:\{|\[\s*\{)/.test(message)) {
    try {
      const parsed = JSON.parse(message);
      const body = Array.isArray(parsed) ? parsed[0] : parsed;
      // Only read diagnostic fields, never serialize a whole response into the group.
      const fields: unknown[] = [body?.detail, body?.error?.message, body?.errors?.[0]?.message,
        body?.errors?.[0]?.detail, body?.message, body?.error, body?.title];
      message = fields.find((field): field is string => typeof field === "string" && Boolean(field.trim()));
    } catch {
      return;
    }
    if (!message) return;
  }

  // Keep one diagnostic line. Drop credential/header dumps rather than guessing where their values end.
  const line = message.replace(/\p{Cf}/gu, "").trim().split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/\p{Cc}/gu, " ")
    .replace(/(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s<>"']+|\bwww\.[^\s<>"']+/gi, "[链接已隐藏]")
    .replace(/(?:^|[\s([,;])["']?(?:[\w-]*[_-]|access|refresh|oauth|id|client|session|bot|signing)?(?:authorization|headers?|cookies?|tokens?|secrets?|credentials?|api[ _-]?keys?|pass(?:word|phrase)|signatures?|private[ _-]?(?:data|key)|webhook)\s*["']?\s*[:=].*|\b(?:bearer|basic)\s+\S.*|-----BEGIN\b.*|[{}<>].*/i, "")
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}|[a-z0-9_+/=.-]{32,}/gi, "[已隐藏]")
    .trim().replace(/[;,\s]+$/, "");
  if (!line || !/[\p{L}\p{N}]/u.test(line.replace(/\[(?:链接)?已隐藏\]/g, ""))) return;
  const excerpt = shortenText(line, 300);
  return excerpt.length < line.length ? `${shortenText(excerpt, 299)}…` : excerpt;
}

function validateHttpUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

async function runTransaction<Result>(operation: (connection: PoolConnection) => Promise<Result>): Promise<Result> {
  const connection = await database().getConnection();
  try {
    await connection.beginTransaction();
    const result = await operation(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function createPayload(entry: SocialSubmissionEntry, occurredAt: Date): NotificationPayload {
  return {
    applicantId: entry.publishedBy, applicantName: entry.publishedByName,
    platform: entry.platform, accountName: entry.accountName,
    summary: shortenText(entry.contentPreview, 200), assetId: entry.assetId, integrationId: entry.integrationId,
    ...(entry.engineId && entry.engineId !== DEFAULT_POSTIZ_ENGINE_ID ? { engineId: entry.engineId } : {}),
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.postizPostId ? { postizPostId: entry.postizPostId } : {}),
    occurredAt: occurredAt.toISOString(), timeKind: "submission"
  };
}

async function insertNotification(
  connection: PoolConnection, auditId: string, eventType: NotificationEvent,
  eventTime: Date, version: number, payload: NotificationPayload
): Promise<void> {
  const failurePostId = eventType === "publish_failed" ? payload.postizPostId ?? null : null;
  if (eventType === "publish_failed" && !failurePostId) throw new Error("Missing failed Postiz post ID");
  const failureEngineId = failurePostId ? payload.engineId || DEFAULT_POSTIZ_ENGINE_ID : null;
  await connection.execute(
    `INSERT INTO social_notification_outbox
      (id, publish_audit_id, event_type, event_time, next_attempt_at, config_version, payload, failure_engine_id, failure_postiz_post_id)
     VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id`,
    [randomUUID(), auditId, eventType, formatUtc(eventTime), formatUtc(new Date()), version, JSON.stringify(payload), failureEngineId, failurePostId]
  );
}

/** Call only after the publishing engine has completed. Identity must be supplied by the authenticated server route. */
export async function recordSocialSubmission(entry: SocialSubmissionEntry): Promise<{ auditId?: string; warning?: string }> {
  let config: FeishuConfig | null = null;
  let warning: string | undefined;
  try {
    config = await readFeishuConfig();
  } catch {
    warning = CONFIG_READ_ERROR;
  }
  const submittedAt = new Date();
  const scheduledAt = entry.scheduledAt && Number.isFinite(Date.parse(entry.scheduledAt)) ? formatUtc(new Date(entry.scheduledAt)) : null;
  const auditId = randomUUID();
  const engineId = entry.engineId || DEFAULT_POSTIZ_ENGINE_ID;
  // Only preserve a genuine upstream id. A missing id is not an upstream submission failure.
  const postId = entry.postizPostId?.trim();
  const realPostId = postId && postId.length <= 128 && !/[\u0000-\u001f]/.test(postId) ? postId : null;
  if (entry.status === "drafted" && !realPostId) {
    warning = "Postiz 已收到草稿，但未返回有效帖子 ID；无法跟踪发布，请勿重复投稿。";
  }
  try {
    await runTransaction(async connection => {
      if (engineId === DEFAULT_POSTIZ_ENGINE_ID) {
        await connection.execute(
          `INSERT INTO social_publishes
           (id, project_id, asset_id, platform, integration_id, account_name, published_by,
            published_by_name, content_preview, postiz_post_id, status, error, scheduled_at, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [auditId, entry.projectId || null, entry.assetId, entry.platform, entry.integrationId,
            entry.accountName, entry.publishedBy, entry.publishedByName, shortenText(entry.contentPreview, 200),
            realPostId, entry.status, entry.status === "failed" ? "Postiz 投稿失败。" : null, scheduledAt, formatUtc(submittedAt)]
        );
      } else {
        await connection.execute(
          `INSERT INTO social_publishes
           (id, project_id, asset_id, platform, integration_id, engine_id, account_name, published_by,
            published_by_name, content_preview, postiz_post_id, status, error, scheduled_at, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [auditId, entry.projectId || null, entry.assetId, entry.platform, entry.integrationId, engineId,
            entry.accountName, entry.publishedBy, entry.publishedByName, shortenText(entry.contentPreview, 200),
            realPostId, entry.status, entry.status === "failed" ? "发布引擎投稿失败。" : null, scheduledAt, formatUtc(submittedAt)]
        );
      }
      if (entry.status === "failed") return;
      if (realPostId) {
        // Serialize insertion with configuration disable/cleanup without decrypting or doing network I/O.
        const [currentConfigs] = await connection.execute<RowDataPacket[]>(
          "SELECT enabled, notify_rejected, notify_publish_failed, version FROM workspace_feishu_config WHERE id=1 FOR SHARE"
        );
        const currentConfig = currentConfigs[0];
        const eligible = config?.enabled && currentConfig && Number(currentConfig.enabled) === 1 &&
          Number(currentConfig.version) === config.version;
        const rejectionEligible = eligible && config?.notifyRejected && Number(currentConfig.notify_rejected) === 1;
        const failureEligible = eligible && config?.notifyPublishFailed && Number(currentConfig.notify_publish_failed) === 1;
        if (engineId === DEFAULT_POSTIZ_ENGINE_ID) {
          await connection.execute(
            `INSERT INTO social_post_tracking
              (publish_audit_id, postiz_post_id, submitted_at, next_check_at, notify_published, config_version,
               notify_rejected, notify_publish_failed, review_status)
             VALUES (?,?,?,?,?,?,?,?,'pending')`,
            [auditId, realPostId, formatUtc(submittedAt), formatUtc(submittedAt),
              config?.enabled && config.notifyPublished ? 1 : 0, config?.version ?? 1,
              rejectionEligible ? 1 : 0, failureEligible ? 1 : 0]
          );
        } else {
          await connection.execute(
            `INSERT INTO social_post_tracking
              (publish_audit_id, engine_id, postiz_post_id, submitted_at, next_check_at, notify_published, config_version,
               notify_rejected, notify_publish_failed, review_status)
             VALUES (?,?,?,?,?,?,?,?,?,'pending')`,
            [auditId, engineId, realPostId, formatUtc(submittedAt), formatUtc(submittedAt),
              config?.enabled && config.notifyPublished ? 1 : 0, config?.version ?? 1,
              rejectionEligible ? 1 : 0, failureEligible ? 1 : 0]
          );
        }
      }
      if (entry.status === "drafted" && config?.enabled && config.notifyDrafts) {
        await insertNotification(connection, auditId, "draft_submitted", submittedAt, config.version,
          createPayload({ ...entry, engineId, postizPostId: realPostId ?? undefined }, submittedAt));
      }
    });
    return { auditId, ...(warning ? { warning } : {}) };
  } catch {
    // No fallback INSERT: a committed-but-unacknowledged transaction must not produce duplicate audits.
    return { warning: LOCAL_SAVE_WARNING };
  }
}

async function claimNotification(auditId?: string): Promise<RowDataPacket | null> {
  return runTransaction(async connection => {
    const now = new Date();
    await connection.execute(
      `UPDATE social_notification_outbox
          SET status=IF(attempts>=5,'failed','pending'), lease_token=NULL, lease_expires_at=NULL
        WHERE status='sending' AND lease_expires_at <= ?`, [formatUtc(now)]
    );
    const [notifications] = await connection.execute<RowDataPacket[]>(
      `SELECT notification.* FROM social_notification_outbox AS notification
        WHERE notification.status='pending' AND notification.next_attempt_at<=? AND notification.attempts<5
          ${auditId ? "AND notification.publish_audit_id=?" : ""}
          AND (notification.event_type='draft_submitted' OR NOT EXISTS (
            SELECT 1 FROM social_notification_outbox AS draft
              WHERE draft.publish_audit_id=notification.publish_audit_id AND draft.event_type='draft_submitted'
                AND draft.status IN ('pending','sending')))
        ORDER BY notification.event_time, notification.event_type, notification.id
        LIMIT 1 FOR UPDATE SKIP LOCKED`, [formatUtc(now), ...(auditId ? [auditId] : [])]
    );
    const notification = notifications[0];
    if (!notification) return null;
    const leaseToken = randomUUID();
    const [claimed] = await connection.execute<ResultSetHeader>(
      `UPDATE social_notification_outbox
          SET status='sending', attempts=attempts+1, lease_token=?, lease_expires_at=?
        WHERE id=? AND status='pending'`,
      [leaseToken, formatUtc(new Date(now.getTime() + LEASE_DURATION_MS)), notification.id]
    );
    return claimed.affectedRows === 1 ? { ...notification, attempts: Number(notification.attempts) + 1, lease_token: leaseToken } : null;
  });
}

async function finishNotification(
  notification: RowDataPacket, status: "pending" | "sent" | "failed" | "cancelled", error: string | null = null
): Promise<boolean> {
  const now = new Date();
  const retrySeconds = DELIVERY_BACKOFF_SECONDS[Math.min(Number(notification.attempts) - 1, 3)];
  const [updated] = await database().execute<ResultSetHeader>(
    `UPDATE social_notification_outbox
        SET status=?, sent_at=?, next_attempt_at=?, last_error=?, lease_token=NULL, lease_expires_at=NULL
      WHERE id=? AND status='sending' AND lease_token=?`,
    [status, status === "sent" ? formatUtc(now) : null,
      formatUtc(new Date(now.getTime() + (status === "pending" ? retrySeconds * 1000 : 0))),
      error, notification.id, notification.lease_token]
  );
  return updated.affectedRows === 1;
}

async function deferUnsentNotification(notification: RowDataPacket): Promise<void> {
  // Budget deferral is not a delivery attempt; only the current lease owner may return it.
  await database().execute(
    `UPDATE social_notification_outbox
        SET status='pending', attempts=GREATEST(attempts-1,0), next_attempt_at=?,
            lease_token=NULL, lease_expires_at=NULL
      WHERE id=? AND status='sending' AND lease_token=?`,
    [formatUtc(new Date(Date.now() + 60_000)), notification.id, notification.lease_token]
  );
}

function formatMessage(notification: RowDataPacket): string {
  const payload = (typeof notification.payload === "string" ? JSON.parse(notification.payload) : notification.payload) as NotificationPayload;
  if (!payload || typeof payload.applicantName !== "string" || typeof payload.platform !== "string" ||
      typeof payload.accountName !== "string" || typeof payload.summary !== "string") throw new Error("Invalid notification payload");
  const occurredAt = parsePublishDate(payload.occurredAt);
  if (!occurredAt) throw new Error("Invalid notification time");
  const singleLine = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, " ");
  let title: string;
  let timeLabel: string;
  switch (notification.event_type as NotificationEvent) {
    case "draft_submitted": title = "[Polaris] 新草稿待审核"; timeLabel = "提交时间"; break;
    case "draft_rejected": title = "[Polaris] 草稿审核不通过"; timeLabel = "首次检测时间"; break;
    case "publish_failed": title = "⚠️❗ [Polaris] 内容发布失败"; timeLabel = "检测时间"; break;
    case "published": title = "[Polaris] 内容已发布"; timeLabel = payload.timeKind === "publication" ? "发布时间" : "确认时间"; break;
    default: throw new Error("Unknown notification event");
  }
  const engine = payload.engineId ? getPublishingEngine(payload.engineId) : null;
  const lines = [title,
    `申请人：${singleLine(payload.applicantName)}`,
    `平台 / 账号：${singleLine(payload.platform)} / ${singleLine(payload.accountName)}`,
    ...(engine ? [`发布引擎：${singleLine(engine.label)}`] : []),
    `摘要：${singleLine(shortenText(payload.summary, 200))}`,
    `${timeLabel}：${occurredAt.toISOString().replace("T", " ").replace("Z", " UTC")}`];
  if (notification.event_type === "publish_failed") {
    if (typeof payload.postizPostId === "string") {
      const idLabel = engine && engine.type === "buffer" ? "Buffer 帖子 ID" : "Postiz 帖子 ID";
      lines.push(`${idLabel}：${singleLine(payload.postizPostId)}`);
    }
    lines.push(`失败原因：${singleLine(payload.failureReason ?? describePublishFailure(null, engine?.type === "buffer" ? "Buffer" : "Postiz"))}`);
    if (payload.failureDetail) lines.push(`错误详情：${singleLine(payload.failureDetail)}`);
  }
  const engineUrl = validateHttpUrl(resolveEngineUiUrl(payload.engineId));
  if (notification.event_type !== "published") {
    // The configured engine origin is a known entry point; never invent a post deep-link.
    if (engineUrl) lines.push(`${notification.event_type === "draft_submitted" ? "审核入口" : "处理入口"}：${new URL(engineUrl).origin}`);
  } else {
    const releaseUrl = validateHttpUrl(payload.releaseUrl);
    if (releaseUrl) lines.push(`发布链接：${releaseUrl}`);
    else if (engineUrl) lines.push(`管理入口：${new URL(engineUrl).origin}`);
  }
  return lines.join("\n");
}

async function recordDeliveryHealth(error: string | null): Promise<void> {
  await database().execute("UPDATE workspace_feishu_config SET last_delivery_error=? WHERE id=1", [error]);
}

async function renewDeliveryLease(notification: RowDataPacket): Promise<boolean> {
  const now = new Date();
  const [renewed] = await database().execute<ResultSetHeader>(
    `UPDATE social_notification_outbox SET lease_expires_at=?
      WHERE id=? AND status='sending' AND lease_token=? AND lease_expires_at>?`,
    [formatUtc(new Date(now.getTime() + LEASE_DURATION_MS + 1000)), notification.id,
      notification.lease_token, formatUtc(now)]
  );
  return renewed.affectedRows === 1;
}

/** Atomic SQL leases guard immediate route delivery and the worker; network runs after commit. */
export async function deliverSocialNotifications(options?: { auditId?: string; limit?: number }): Promise<SocialDeliverySummary> {
  return deliverWithinBudget(options);
}

function hasTaskBudget(deadline?: number): boolean {
  return deadline === undefined || Date.now() + WORKER_TASK_RESERVE_MS < deadline;
}

async function deliverWithinBudget(
  options?: { auditId?: string; limit?: number }, deadline?: number
): Promise<SocialDeliverySummary> {
  const summary: SocialDeliverySummary = { sent: 0, failed: 0, skipped: 0 };
  const requestedLimit = options?.limit ?? 20;
  const limit = Number.isFinite(requestedLimit) ? Math.max(0, Math.min(20, Math.floor(requestedLimit))) : 20;
  let previousSendAt: number | null = null;
  let latestDeliveryError: string | null | undefined;
  try {
    for (let processed = 0; processed < limit; processed++) {
      if (!hasTaskBudget(deadline)) break;
      const notification = await claimNotification(options?.auditId);
      if (!notification) break;
      let deliveryError = DELIVERY_ERROR;
      try {
        if (previousSendAt !== null) {
          const remainingDelay = 1000 - (Date.now() - previousSendAt);
          if (remainingDelay > 0) await delay(remainingDelay);
        }
        // Read after any rate-limit wait, so a queued message never uses an obsolete destination snapshot.
        const config = await readFeishuConfig().catch(() => { throw new Error(CONFIG_READ_ERROR); });
        let eventEnabled = false;
        switch (notification.event_type as NotificationEvent) {
          case "draft_submitted": eventEnabled = config?.notifyDrafts === true; break;
          case "draft_rejected": eventEnabled = config?.notifyRejected === true; break;
          case "publish_failed": eventEnabled = config?.notifyPublishFailed === true; break;
          case "published": eventEnabled = config?.notifyPublished === true; break;
        }
        if (!config?.enabled || !eventEnabled || config.version !== Number(notification.config_version)) {
          await finishNotification(notification, "cancelled");
          summary.skipped++;
          continue;
        }
        const message = formatMessage(notification);
        // A configuration read may stall beyond the lease. An obsolete owner must not start a send.
        if (!await renewDeliveryLease(notification)) { summary.skipped++; continue; }
        if (!hasTaskBudget(deadline)) {
          await deferUnsentNotification(notification);
          summary.skipped++;
          break;
        }
        previousSendAt = Date.now();
        await sendFeishuMessage(config, message);
        if (await finishNotification(notification, "sent")) summary.sent++;
        else summary.skipped++;
        latestDeliveryError = null;
      } catch (error) {
        if (error instanceof Error && error.message === CONFIG_READ_ERROR) deliveryError = CONFIG_READ_ERROR;
        const nextStatus = Number(notification.attempts) >= MAX_DELIVERY_ATTEMPTS ? "failed" : "pending";
        if (await finishNotification(notification, nextStatus, deliveryError)) summary.failed++;
        else summary.skipped++;
        latestDeliveryError = deliveryError;
      }
    }
  } catch {
    summary.failed++;
    latestDeliveryError = DELIVERY_ERROR;
  }
  if (latestDeliveryError !== undefined) {
    // Monitoring failures must not requeue an acknowledged message or distort delivery counts.
    try { await recordDeliveryHealth(latestDeliveryError); } catch { /* The worker also checks health storage. */ }
  }
  return summary;
}

function calculateCheckDelay(attempts: number): number {
  return Math.min(3600, 60 * 2 ** Math.min(attempts, 6)) * 1000;
}

function nextObservedCheckDelayMs(
  engineType: "postiz" | "buffer",
  state: PostState,
  checkAttempts: number,
  publishDate: Date | null,
  scheduledAt: Date | null,
  hasError: boolean,
  retryAfterSeconds?: number
): number {
  if (retryAfterSeconds && retryAfterSeconds > 0) {
    return Math.max(60_000, retryAfterSeconds * 1000);
  }
  if (hasError) return calculateCheckDelay(checkAttempts);
  if (engineType !== "buffer") return 60_000;
  if (state === "DRAFT") return BUFFER_DRAFT_POLL_INTERVAL_MS;
  if (state === "QUEUE") {
    const targetTime = publishDate ?? scheduledAt;
    if (targetTime) {
      const msUntilDue = targetTime.getTime() - Date.now();
      if (msUntilDue > 120_000) {
        return Math.min(msUntilDue + 60_000, BUFFER_MAX_SCHEDULE_SKIP_MS);
      }
    }
  }
  return 60_000;
}

async function postponeTracking(
  row: RowDataPacket,
  state: PostState,
  error: string | null,
  retryAfterSeconds?: number
): Promise<void> {
  const now = new Date();
  const delayMs = retryAfterSeconds && retryAfterSeconds > 0
    ? Math.max(60_000, retryAfterSeconds * 1000)
    : error === null && (state === "DRAFT" || state === "QUEUE")
      ? 60_000
      : calculateCheckDelay(Number(row.check_attempts));
  await database().execute(
    `UPDATE social_post_tracking SET state=?, next_check_at=?, last_checked_at=?, last_error=?, check_attempts=check_attempts+1
      WHERE publish_audit_id=? AND confirmed_at IS NULL`,
    [state, formatUtc(new Date(now.getTime() + delayMs)), formatUtc(now), error, row.publish_audit_id]
  );
  if (error !== null) {
    await database().execute(
      "UPDATE social_post_tracking SET last_error_kind='polling' WHERE publish_audit_id=? AND confirmed_at IS NULL",
      [row.publish_audit_id]
    ).catch(() => undefined);
  }
}

function createTrackingPayload(row: RowDataPacket, occurredAt: Date): NotificationPayload {
  const engineId = typeof row.engine_id === "string" && row.engine_id.trim()
    ? row.engine_id.trim()
    : typeof row.audit_engine_id === "string" && row.audit_engine_id.trim()
      ? row.audit_engine_id.trim()
      : DEFAULT_POSTIZ_ENGINE_ID;
  return createPayload({
    assetId: String(row.asset_id), platform: String(row.platform), integrationId: String(row.integration_id),
    engineId, accountName: String(row.account_name), publishedBy: String(row.published_by), publishedByName: String(row.published_by_name),
    contentPreview: String(row.content_preview), postizPostId: String(row.postiz_post_id), status: "drafted",
    ...(row.project_id ? { projectId: String(row.project_id) } : {})
  }, occurredAt);
}

async function recordObservedPost(
  row: RowDataPacket,
  details: PostDetails,
  engineType: "postiz" | "buffer",
  retryAfterSeconds?: number
): Promise<void> {
  await runTransaction(async connection => {
    const [currentRows] = await connection.execute<RowDataPacket[]>(
      "SELECT * FROM social_post_tracking WHERE publish_audit_id=? FOR UPDATE", [row.publish_audit_id]
    );
    const current = currentRows[0];
    if (!current || current.confirmed_at) return;
    const observedAt = new Date();
    const saveAction = parseSaveAction(details.saveAction);
    const isRejected = details.state === "DRAFT" && saveAction === "pass";
    let reviewStatus = current.review_status ?? "unknown";
    if (details.state !== "DRAFT") reviewStatus = "unknown";
    else if (isRejected) reviewStatus = "rejected";
    else if (saveAction === "draft" || saveAction === "update") reviewStatus = "pending";
    else if (saveAction === "schedule" || saveAction === "now") reviewStatus = "unknown";
    // Missing or unrecognized actions cannot prove approval or erase an observed rejection.
    const firstDetectedAt = isRejected
      ? current.rejected_detected_at ? parseDatabaseUtc(current.rejected_detected_at) : observedAt
      : null;
    if (isRejected && Number(current.notify_rejected) === 1) {
      const payload = createTrackingPayload(row, firstDetectedAt!);
      payload.timeKind = "detection";
      await insertNotification(connection, String(row.publish_audit_id), "draft_rejected", firstDetectedAt!,
        Number(current.config_version), payload);
    }
    const publishDate = parsePublishDate(details.publishDate);
    const scheduledAt = row.scheduled_at ? parseDatabaseUtc(row.scheduled_at) : null;
    const validScheduledAt = scheduledAt && Number.isFinite(scheduledAt.getTime()) ? scheduledAt : null;
    const postizError = details.state === "ERROR" && typeof details.error === "string" ? details.error : undefined;
    const engineLabel = engineType === "buffer" ? "Buffer" : "Postiz";
    const error = details.state === "ERROR" ? describePublishFailure(postizError, engineLabel) : null;
    if (error && current.state !== "ERROR" && Number(current.notify_publish_failed) === 1) {
      const payload = createTrackingPayload(row, observedAt);
      payload.timeKind = "detection";
      payload.failureReason = error;
      const errorDetail = summarizePostizError(postizError);
      if (errorDetail) payload.failureDetail = errorDetail;
      await insertNotification(connection, String(row.publish_audit_id), "publish_failed", observedAt,
        Number(current.config_version), payload);
    }
    const delayMs = nextObservedCheckDelayMs(
      engineType,
      details.state,
      Number(current.check_attempts),
      publishDate,
      validScheduledAt,
      Boolean(error),
      retryAfterSeconds
    );
    await connection.execute(
      `UPDATE social_post_tracking SET state=?, save_action=?, review_status=?,
         rejected_detected_at=COALESCE(rejected_detected_at,?), postiz_publish_date=COALESCE(?,postiz_publish_date),
         next_check_at=?, last_checked_at=?, last_error=?, check_attempts=check_attempts+1
       WHERE publish_audit_id=? AND confirmed_at IS NULL`,
      [details.state, saveAction, reviewStatus, firstDetectedAt ? formatUtc(firstDetectedAt) : null,
        publishDate ? formatUtc(publishDate) : null,
        formatUtc(new Date(observedAt.getTime() + delayMs)),
        formatUtc(observedAt), error, row.publish_audit_id]
    );
    await connection.execute(
      "UPDATE social_post_tracking SET last_error_kind=? WHERE publish_audit_id=? AND confirmed_at IS NULL",
      [error ? "publish" : "none", row.publish_audit_id]
    ).catch(() => undefined);
  });
}

async function confirmPublished(row: RowDataPacket, details: PostDetails): Promise<boolean> {
  return runTransaction(async connection => {
    const [currentRows] = await connection.execute<RowDataPacket[]>(
      "SELECT * FROM social_post_tracking WHERE publish_audit_id=? FOR UPDATE", [row.publish_audit_id]
    );
    const current = currentRows[0];
    if (!current || current.confirmed_at) return false;
    const confirmedAt = new Date();
    const publishDate = parsePublishDate(details.publishDate);
    const releaseUrl = validateHttpUrl(details.releaseUrl);
    const payload = createTrackingPayload(row, publishDate ?? confirmedAt);
    payload.timeKind = publishDate ? "publication" : "confirmation";
    if (releaseUrl) payload.releaseUrl = releaseUrl;
    if (Number(current.notify_published) === 1) {
      await insertNotification(connection, String(row.publish_audit_id), "published", publishDate ?? confirmedAt,
        Number(current.config_version), payload);
    }
    await connection.execute(
      `UPDATE social_post_tracking SET state='PUBLISHED', release_url=?, postiz_publish_date=?, confirmed_at=?,
         last_checked_at=?, next_check_at=?, save_action=?, review_status='unknown',
         last_error=NULL, check_attempts=check_attempts+1 WHERE publish_audit_id=?`,
      [releaseUrl, publishDate ? formatUtc(publishDate) : null, formatUtc(confirmedAt), formatUtc(confirmedAt),
        formatUtc(confirmedAt), parseSaveAction(details.saveAction), row.publish_audit_id]
    );
    await connection.execute(
      "UPDATE social_post_tracking SET last_error_kind='none' WHERE publish_audit_id=?",
      [row.publish_audit_id]
    ).catch(() => undefined);
    return true;
  });
}

async function pollTrackedPosts(deadline: number): Promise<{ checked: number; confirmed: number; warning?: string }> {
  if (!hasTaskBudget(deadline)) return { checked: 0, confirmed: 0 };
  // Read eligibility in the UPDATE itself: an old worker snapshot must not retire newer submissions.
  await database().execute(
    `UPDATE social_post_tracking AS tracking
       LEFT JOIN workspace_feishu_config AS config ON config.id=1
       SET tracking.notify_published=IF(tracking.config_version<>COALESCE(config.version,0)
             OR COALESCE(config.enabled,0)=0 OR COALESCE(config.notify_published,0)=0,0,tracking.notify_published),
           tracking.notify_rejected=IF(tracking.config_version<>COALESCE(config.version,0)
             OR COALESCE(config.enabled,0)=0 OR COALESCE(config.notify_rejected,0)=0,0,tracking.notify_rejected),
           tracking.notify_publish_failed=IF(tracking.config_version<>COALESCE(config.version,0)
             OR COALESCE(config.enabled,0)=0 OR COALESCE(config.notify_publish_failed,0)=0,0,tracking.notify_publish_failed)
       WHERE tracking.notify_published=1 OR tracking.notify_rejected=1 OR tracking.notify_publish_failed=1`
  );
  if (!hasTaskBudget(deadline)) return { checked: 0, confirmed: 0 };
  const now = new Date();
  const [tracking] = await database().execute<RowDataPacket[]>(
    `SELECT tracking.*, audit.project_id, audit.asset_id, audit.platform, audit.integration_id,
            audit.engine_id AS audit_engine_id, audit.account_name, audit.scheduled_at,
            audit.published_by, audit.published_by_name, audit.content_preview
       FROM social_post_tracking AS tracking JOIN social_publishes AS audit ON audit.id=tracking.publish_audit_id
      WHERE tracking.confirmed_at IS NULL AND tracking.next_check_at<=?
      ORDER BY tracking.next_check_at, tracking.publish_audit_id LIMIT 100`, [formatUtc(now)]
  );
  const summary = { checked: 0, confirmed: 0 };
  if (!tracking.length || !hasTaskBudget(deadline)) return summary;

  // Group tracking rows by engine_id so one failing or rate-limited engine never blocks others.
  const byEngine = new Map<string, RowDataPacket[]>();
  for (const row of tracking) {
    const engineId = typeof row.engine_id === "string" && row.engine_id.trim()
      ? row.engine_id.trim()
      : typeof row.audit_engine_id === "string" && row.audit_engine_id.trim()
        ? row.audit_engine_id.trim()
        : DEFAULT_POSTIZ_ENGINE_ID;
    const group = byEngine.get(engineId) ?? [];
    group.push(row);
    byEngine.set(engineId, group);
  }

  let warning: string | undefined;
  for (const [engineId, rows] of byEngine) {
    if (!hasTaskBudget(deadline)) break;
    const oldestSubmission = Math.min(...rows.map(row => parseDatabaseUtc(row.submitted_at).getTime()));
    const knownPublishDates = rows.map(row => parseDatabaseUtc(row.postiz_publish_date).getTime()).filter(Number.isFinite);
    const earliestRelevantDate = Math.min(oldestSubmission, ...knownPublishDates);
    const latestRelevantDate = Math.max(now.getTime() + UNKNOWN_PUBLISH_HORIZON_MS, ...knownPublishDates.map(date => date + 86_400_000));
    const postIds = [...new Set(rows.map(row => String(row.postiz_post_id)))];

    let details: Map<string, PostDetails>;
    let retryAfterSeconds: number | undefined;
    let engineType: "postiz" | "buffer" = "postiz";
    try {
      if (engineId === DEFAULT_POSTIZ_ENGINE_ID) {
        details = await fetchPostizPostDetails(postIds, {
          // Upstream creates the draft before local audit persistence; include that boundary and modest clock skew.
          startDate: new Date(earliestRelevantDate - 86_400_000), endDate: new Date(latestRelevantDate)
        });
      } else {
        const adapter = getPublishingEngine(engineId);
        if (!adapter) throw new PublishingEngineError("Publishing engine is not configured.", 503);
        engineType = adapter.type;
        const integrationIds = [...new Set(rows.map(row => String(row.integration_id)).filter(Boolean))];
        let externalAccountIds: string[] = [];
        if (adapter.type === "buffer" && integrationIds.length) {
          const [accountRows] = await database().execute<RowDataPacket[]>(
            `SELECT external_account_id FROM social_accounts WHERE integration_id IN (${integrationIds.map(() => "?").join(",")})`,
            integrationIds
          ).catch(() => [[] as RowDataPacket[]]);
          externalAccountIds = accountRows
            .map(row => (typeof row.external_account_id === "string" ? row.external_account_id.trim() : ""))
            .filter(Boolean);
        }
        const fetched = await adapter.fetchPostDetails(postIds, {
          startDate: new Date(earliestRelevantDate - 86_400_000), endDate: new Date(latestRelevantDate)
        }, { externalAccountIds });
        details = fetched.details;
        retryAfterSeconds = fetched.retryAfterSeconds;
      }
    } catch (error) {
      const retryAfter = error instanceof PublishingEngineError ? error.retryAfterSeconds : undefined;
      const pollingError = `${engineType === "buffer" ? "Buffer" : "Postiz"} 状态查询失败，稍后重试。`;
      for (const row of rows) {
        if (!hasTaskBudget(deadline)) break;
        await postponeTracking(row, row.state as PostState, pollingError, retryAfter);
        summary.checked++;
      }
      warning ??= pollingError;
      continue;
    }

    for (const row of rows) {
      if (!hasTaskBudget(deadline)) break;
      const post = details.get(String(row.postiz_post_id));
      if (!post || post.id !== String(row.postiz_post_id) || !["DRAFT", "QUEUE", "PUBLISHED", "ERROR"].includes(post.state)) {
        await postponeTracking(row, row.state as PostState, "发布引擎 尚未确认此帖子状态。", retryAfterSeconds);
      } else if (post.state === "PUBLISHED") {
        if (await confirmPublished(row, post)) summary.confirmed++;
      } else {
        await recordObservedPost(row, post, engineType, retryAfterSeconds);
      }
      summary.checked++;
    }
  }
  return warning ? { ...summary, warning } : summary;
}

/** Invoked by the authenticated internal timer, never by browser cookies or client-reported states. */
export async function processSocialNotifications(): Promise<SocialWorkerSummary> {
  const deadline = Date.now() + WORKER_BUDGET_MS;
  const summary: SocialWorkerSummary = { checked: 0, confirmed: 0, sent: 0, failed: 0, skipped: 0, locked: false };
  let lockConnection: PoolConnection | undefined;
  let lockName: string | undefined;
  let acquired = false;
  let destroyConnection = false;
  try {
    lockConnection = await database().getConnection();
    const [databaseNames] = await lockConnection.execute<RowDataPacket[]>("SELECT DATABASE() AS database_name");
    const databaseName = String(databaseNames[0]?.database_name ?? "");
    if (!databaseName) throw new Error("Database name unavailable");
    lockName = `polaris-social:${createHash("sha256").update(databaseName).digest("hex").slice(0, 48)}`;
    const [locks] = await lockConnection.execute<RowDataPacket[]>("SELECT GET_LOCK(?,0) AS acquired", [lockName]);
    acquired = Number(locks[0]?.acquired) === 1;
    if (!acquired) { summary.locked = true; return summary; }
    // GET_LOCK is connection-scoped. Its dedicated connection has NO open transaction during network I/O.
    const polling = await pollTrackedPosts(deadline);
    Object.assign(summary, polling);
    Object.assign(summary, await deliverWithinBudget({ limit: 20 }, deadline));
    await database().execute("UPDATE workspace_feishu_config SET last_worker_at=? WHERE id=1", [formatUtc(new Date())]);
  } catch {
    summary.warning = "通知任务暂未完成，请检查服务配置与连接。";
    try {
      await database().execute("UPDATE workspace_feishu_config SET last_worker_at=?, last_delivery_error=? WHERE id=1",
        [formatUtc(new Date()), summary.warning]);
    } catch { /* The safe warning also reports unavailable health storage to the internal caller. */ }
  } finally {
    if (lockConnection && acquired && lockName) {
      try { await lockConnection.execute("SELECT RELEASE_LOCK(?) AS released", [lockName]); }
      catch { destroyConnection = true; summary.warning = "通知任务锁连接异常，已关闭该连接。"; }
    }
    if (lockConnection) {
      if (destroyConnection) lockConnection.destroy();
      else lockConnection.release();
    }
  }
  return summary;
}
