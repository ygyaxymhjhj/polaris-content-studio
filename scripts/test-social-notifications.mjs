// Real service module, transactional fake MySQL and synthetic upstreams only; no credentials/network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import typescript from "typescript";
import { loadTsModule } from "./_ts-loader.mjs";

const nativeRequire = createRequire(import.meta.url);
const utc = date => new Date(date).toISOString().slice(0, 23).replace("T", " ");
const submission = {
  assetId: "asset-one", platform: "x", integrationId: "integration-one", accountName: "Original account",
  publishedBy: "original-applicant", publishedByName: "原申请人", contentPreview: "Original summary",
  postizPostId: "real-post-one", status: "drafted"
};

test("Postiz failures notify once, safely report the reason, and still allow later publication", async () => {
  const { service, state } = setup();
  state.config.notifyDrafts = false;
  state.config.notifyPublishFailed = true;
  const { auditId } = await service.recordSocialSubmission(submission);
  const row = state.tracking.get(auditId);
  state.postizError = new Error("request failed");
  await service.processSocialNotifications();
  assert.equal(state.outbox.size, 0, "transport errors are not publish failures");
  state.postizError = null;
  const privateMarker = ["synthetic", "private", "value"].join("-");
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "ERROR",
    error: `Aspect ratio not supported; private data: ${privateMarker}` });
  state.now += 3_600_000;
  await service.processSocialNotifications();
  assert.equal(row.state, "ERROR");
  assert.match(state.messages[0].text, /^⚠️❗ \[Polaris\] 内容发布失败\n/);
  assert.match(state.messages[0].text, /失败原因：视频宽高比不符合平台要求/);
  assert.match(state.messages[0].text, /错误详情：Aspect ratio not supported\n/);
  assert.match(state.messages[0].text, /Postiz 帖子 ID：real-post-one/);
  assert.match(state.messages[0].text, /处理入口：https:\/\/postiz\.example\.test/);
  assert.doesNotMatch(row.last_error, /synthetic-private-value/);
  assert.doesNotMatch(JSON.stringify([...state.outbox.values()]), /synthetic-private-value/);
  assert.doesNotMatch(state.messages[0].text, /synthetic-private-value/);
  await service.recordSocialSubmission({ ...submission, assetId: "another-audit-for-the-same-post" });
  state.now += 3_600_000;
  await service.processSocialNotifications();
  assert.equal(state.outbox.size, 1, "a duplicate audit for the same Postiz ID must not create another failure event");
  assert.equal(state.messages.length, 1);
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED", releaseUrl: "https://social.example.test/1" });
  state.now += 3_600_000;
  await service.processSocialNotifications();
  assert.match(state.messages[1].text, /内容已发布[\s\S]*https:\/\/social\.example\.test\/1/);
  assert.ok(row.confirmed_at);
});

test("identical failed post IDs notify once per engine across duplicate audits", async () => {
  const { service, state } = setup();
  state.config.notifyDrafts = false;
  state.config.notifyPublishFailed = true;
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "ERROR" });
  for (const engineId of [undefined, "postiz-default", "postiz-secondary", "postiz-secondary"]) {
    await service.recordSocialSubmission({ ...submission, engineId });
  }
  await service.processSocialNotifications();
  const failures = [...state.outbox.values()];
  assert.deepEqual(failures.map(row => row.failure_engine_id).sort(), ["postiz-default", "postiz-secondary"]);
  assert.ok(failures.every(row => row.failure_postiz_post_id === submission.postizPostId));
  assert.equal(state.messages.length, 2);
});

test("failure preference applies only to new submissions; missing reasons still notify", async () => {
  const { service, state } = setup();
  state.config.notifyDrafts = false;
  const { auditId: oldId } = await service.recordSocialSubmission(submission);
  state.config.notifyPublishFailed = true;
  const newPost = { ...submission, postizPostId: "new-failed-post" };
  const { auditId: newId } = await service.recordSocialSubmission(newPost);
  for (const id of [submission.postizPostId, newPost.postizPostId]) state.details.set(id, { id, state: "ERROR" });
  await service.processSocialNotifications();
  assert.equal(state.tracking.get(oldId).state, "ERROR");
  assert.equal(state.outbox.size, 1);
  assert.equal([...state.outbox.values()][0].publish_audit_id, newId);
  assert.match(state.messages[0].text, /Postiz 未返回具体原因/);
  assert.doesNotMatch(state.messages[0].text, /错误详情：/);
});

test("only a confirmed matching ERROR reports the Postiz diagnostic", async () => {
  const { service, state, advance } = setup();
  Object.assign(state.config, { notifyDrafts: false, notifyPublished: false, notifyRejected: false, notifyPublishFailed: true });
  await service.recordSocialSubmission({ ...submission, status: "queued" });
  const unknownReason = "You have already posted this post, please wait before posting again";
  for (const details of [undefined,
    { id: "another-post", state: "ERROR", error: unknownReason },
    { id: submission.postizPostId, state: "QUEUE", error: unknownReason }]) {
    if (details) state.details.set(submission.postizPostId, details);
    await service.processSocialNotifications();
    assert.equal(state.outbox.size, 0);
    advance(3_600_000);
  }
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "ERROR", error: unknownReason });
  assert.equal((await service.processSocialNotifications()).sent, 1);
  assert.match(state.messages[0].text, /失败原因：Postiz 返回了平台错误/);
  assert.ok(state.messages[0].text.includes(`错误详情：${unknownReason}`));
  assert.equal([...state.tracking.values()][0].last_error, "Postiz 返回了平台错误。");
});

test("failure excerpts omit credentials and response dumps, preserve diagnostics, and are bounded", async () => {
  const { service, state } = setup();
  Object.assign(state.config, { notifyDrafts: false, notifyPublished: false, notifyRejected: false, notifyPublishFailed: true });
  const cases = [
    [JSON.stringify({ error: { message: "HTTP 403: This app cannot post to this account" }, headers: { authorization: "do-not-send-1" } }),
      "HTTP 403: This app cannot post to this account"],
    [`X rejected the media at https://media.test/signed?key=do-not-send-2; clientSecret: ${"do-not-send-" + "3"}\n    at worker (private-stack)`,
      "X rejected the media at [链接已隐藏]"],
    ["Rejected for operator@private.test with credential A" + "B".repeat(48), "Rejected for [已隐藏] with credential [已隐藏]"],
    ["Authorization: Bearer do-not-send-4", undefined],
    ["平台拒绝：" + "文".repeat(400), "平台拒绝：" + "文".repeat(294) + "…"]
  ];
  for (const [index, [error, expected]] of cases.entries()) {
    const postizPostId = `failed-${index}`;
    await service.recordSocialSubmission({ ...submission, postizPostId });
    state.details.set(postizPostId, { id: postizPostId, state: "ERROR", error });
    assert.equal((await service.processSocialNotifications()).sent, 1);
    const text = state.messages.at(-1).text;
    const payload = [...state.outbox.values()].find(row => row.failure_postiz_post_id === postizPostId).payload;
    assert.equal(payload.failureDetail, expected);
    assert.equal(text.split("\n").find(line => line.startsWith("错误详情：")), expected ? `错误详情：${expected}` : undefined);
    assert.doesNotMatch(JSON.stringify(payload) + text, /do-not-send|media\.test|private\.test|private-stack|BBBBBBBB/);
  }
});

function setup() {
  const state = {
    audits: new Map(), tracking: new Map(), outbox: new Map(), health: {}, failure: null,
    now: Date.parse("2026-10-14T12:00:00.000Z"), transactions: 0, queries: [],
    config: { enabled: true, notifyDrafts: true, notifyPublished: true, notifyRejected: true, notifyPublishFailed: false, version: 1, webhookUrl: "https://synthetic.invalid/hook" },
    configError: null, deliveryError: null, postizError: null, details: new Map(),
    messages: [], ranges: [], spacing: [], lock: null, lockAllowed: true, beforeSend: null, beforeReadConfig: null,
    beforeQuery: null, beforeFetchDetails: null
  };
  let transactionQueue = Promise.resolve();
  function createConnection() {
    let snapshot;
    let unlockTransaction;
    const owner = {};
    return {
      async beginTransaction() {
        const previousTransaction = transactionQueue;
        transactionQueue = new Promise(resolve => { unlockTransaction = resolve; });
        await previousTransaction;
        snapshot = structuredClone({ audits: state.audits, tracking: state.tracking, outbox: state.outbox });
        state.transactions++;
      },
      async commit() { snapshot = null; state.transactions--; unlockTransaction(); },
      async rollback() {
        if (!snapshot) return;
        Object.assign(state, snapshot); snapshot = null; state.transactions--; unlockTransaction();
      },
      release() {},
      async execute(sql, parameters = []) {
        const statement = sql.replace(/\s+/g, " ").trim();
        state.queries.push({ statement, parameters });
        if (state.beforeQuery) await state.beforeQuery(statement);
        if (state.failure && statement.includes(state.failure)) throw new Error("secret=https://hook.invalid/token credentials");
        if (statement === "SELECT DATABASE() AS database_name") return [[{ database_name: "synthetic_polaris" }]];
        if (statement.startsWith("SELECT enabled, notify_rejected, notify_publish_failed, version FROM workspace_feishu_config")) {
          assert.ok(state.transactions > 0, "Eligibility lock must run inside the submission transaction");
          assert.match(statement, /FOR (SHARE|UPDATE)$/);
          return [state.config ? [{ enabled: state.config.enabled ? 1 : 0,
            notify_rejected: state.config.notifyRejected ? 1 : 0, notify_publish_failed: state.config.notifyPublishFailed ? 1 : 0,
            version: state.config.version }] : []];
        }
        if (statement.includes("GET_LOCK")) {
          const acquired = state.lockAllowed && (!state.lock || state.lock === owner);
          if (acquired) state.lock = owner;
          return [[{ acquired: acquired ? 1 : 0 }]];
        }
        if (statement.includes("RELEASE_LOCK")) { if (state.lock === owner) state.lock = null; return [[{ released: 1 }]]; }
        if (statement.startsWith("INSERT INTO social_publishes")) {
          const values = [...parameters];
          const engineId = statement.includes("engine_id") ? values.splice(5, 1)[0] : "postiz-default";
          const [auditId, projectId, assetId, platform, integrationId, accountName, applicantId, applicantName, summary, postId, status, error, scheduledAt, createdAt] = values;
          state.audits.set(auditId, { id: auditId, audit_engine_id: engineId, scheduled_at: scheduledAt, project_id: projectId, asset_id: assetId, platform, integration_id: integrationId,
            account_name: accountName, published_by: applicantId, published_by_name: applicantName, content_preview: summary,
            postiz_post_id: postId, status, error, created_at: createdAt });
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("INSERT INTO social_post_tracking")) {
          const values = [...parameters];
          const engineId = statement.includes("engine_id") ? values.splice(1, 1)[0] : "postiz-default";
          const [auditId, postId, submittedAt, nextCheckAt, notifyPublished, version, notifyRejected, notifyPublishFailed] = values;
          state.tracking.set(auditId, { publish_audit_id: auditId, engine_id: engineId, postiz_post_id: postId, submitted_at: submittedAt,
            next_check_at: nextCheckAt, notify_published: notifyPublished, config_version: version, notify_rejected: notifyRejected,
            notify_publish_failed: notifyPublishFailed,
            review_status: "pending", save_action: null, rejected_detected_at: null, state: "DRAFT", check_attempts: 0, confirmed_at: null });
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("INSERT INTO social_notification_outbox")) {
          const [notificationId, auditId, eventType, eventTime, nextAttemptAt, version, payload] = parameters;
          const failureEngineId = statement.includes("failure_engine_id") ? parameters[7] : null;
          const failurePostId = statement.includes("failure_postiz_post_id") ? parameters.at(-1) : null;
          const existing = [...state.outbox.values()].find(row => (row.publish_audit_id === auditId && row.event_type === eventType) ||
            (failureEngineId != null && failurePostId != null && row.failure_engine_id === failureEngineId && row.failure_postiz_post_id === failurePostId));
          if (existing) return [{ affectedRows: 0 }];
          state.outbox.set(notificationId, { id: notificationId, publish_audit_id: auditId, event_type: eventType, event_time: eventTime,
            next_attempt_at: nextAttemptAt, config_version: version, payload: JSON.parse(payload), failure_engine_id: failureEngineId, failure_postiz_post_id: failurePostId,
            status: "pending", attempts: 0 });
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("SELECT") && statement.includes("FROM social_notification_outbox AS notification")) {
          const [now, ...remaining] = parameters;
          const auditId = remaining.length ? remaining[0] : null;
          const candidates = [...state.outbox.values()].filter(row => row.status === "pending" && row.next_attempt_at <= now && row.attempts < 5 &&
            (!auditId || row.publish_audit_id === auditId) && (row.event_type === "draft_submitted" || ![...state.outbox.values()].some(draft =>
              draft.publish_audit_id === row.publish_audit_id && draft.event_type === "draft_submitted" && ["pending", "sending"].includes(draft.status))));
          candidates.sort((first, second) => first.event_time.localeCompare(second.event_time) || first.event_type.localeCompare(second.event_type));
          return [candidates.slice(0, 1).map(row => ({ ...row }))];
        }
        if (statement.startsWith("UPDATE social_notification_outbox") && statement.includes("lease_expires_at <=")) {
          const [now] = parameters;
          for (const row of state.outbox.values()) if (row.status === "sending" && row.lease_expires_at <= now) {
            row.status = row.attempts >= 5 ? "failed" : "pending"; row.lease_token = null; row.lease_expires_at = null;
          }
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("UPDATE social_notification_outbox") && statement.includes("attempts=attempts+1")) {
          const [leaseToken, leaseExpiresAt, notificationId] = parameters;
          const row = state.outbox.get(notificationId);
          if (!row || row.status !== "pending") return [{ affectedRows: 0 }];
          Object.assign(row, { status: "sending", lease_token: leaseToken, lease_expires_at: leaseExpiresAt, attempts: row.attempts + 1 });
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("UPDATE social_notification_outbox") && statement.includes("SET lease_expires_at=?")) {
          const [leaseExpiresAt, notificationId, leaseToken, now] = parameters;
          const row = state.outbox.get(notificationId);
          if (!row || row.status !== "sending" || row.lease_token !== leaseToken || row.lease_expires_at <= now) return [{ affectedRows: 0 }];
          row.lease_expires_at = leaseExpiresAt;
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("UPDATE social_notification_outbox") && statement.includes("attempts=GREATEST(attempts-1,0)")) {
          const [nextAttemptAt, notificationId, leaseToken] = parameters;
          const row = state.outbox.get(notificationId);
          if (!row || row.status !== "sending" || row.lease_token !== leaseToken) return [{ affectedRows: 0 }];
          Object.assign(row, { status: "pending", attempts: Math.max(row.attempts - 1, 0), next_attempt_at: nextAttemptAt,
            lease_token: null, lease_expires_at: null });
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("UPDATE social_notification_outbox")) {
          const [status, sentAt, nextAttemptAt, lastError, notificationId, leaseToken] = parameters;
          const row = state.outbox.get(notificationId);
          if (!row || row.status !== "sending" || row.lease_token !== leaseToken) return [{ affectedRows: 0 }];
          Object.assign(row, { status, sent_at: sentAt, next_attempt_at: nextAttemptAt, last_error: lastError, lease_token: null, lease_expires_at: null });
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("SELECT") && statement.includes("FROM social_post_tracking AS tracking")) {
          const [now] = parameters;
          return [[...state.tracking.values()].filter(row => (!statement.includes("WHERE tracking.notify_published=1") || row.notify_published) && !row.confirmed_at && row.next_check_at <= now)
            .sort((first, second) => first.next_check_at.localeCompare(second.next_check_at)).slice(0, 100)
            .map(row => ({ ...row, ...state.audits.get(row.publish_audit_id) }))];
        }
        if (statement.startsWith("SELECT") && statement.includes("FROM social_post_tracking")) {
          return [[state.tracking.get(parameters[0])].filter(Boolean).map(row => ({ ...row }))];
        }
        if (statement.startsWith("UPDATE social_post_tracking") && statement.includes("JOIN workspace_feishu_config")) {
          const [version, enabled] = statement.includes("JOIN workspace_feishu_config")
            ? [state.config?.version ?? 0, state.config?.enabled && state.config.notifyPublished]
            : parameters;
          for (const row of state.tracking.values()) if (row.config_version !== version || !enabled) row.notify_published = 0;
          if (statement.includes("tracking.notify_rejected=")) {
            for (const row of state.tracking.values()) {
              if (row.config_version !== version || !state.config?.enabled || !state.config.notifyRejected) row.notify_rejected = 0;
            }
          }
          for (const row of state.tracking.values()) {
            if (row.config_version !== version || !state.config?.enabled || !state.config.notifyPublishFailed) row.notify_publish_failed = 0;
          }
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("UPDATE social_post_tracking") && statement.includes("confirmed_at=?")) {
          const [releaseUrl, publishDate, confirmedAt, lastCheckedAt, nextCheckAt, saveAction, auditId] = parameters;
          const row = state.tracking.get(auditId);
          Object.assign(row, { state: "PUBLISHED", release_url: releaseUrl, postiz_publish_date: publishDate,
            confirmed_at: confirmedAt, last_checked_at: lastCheckedAt, next_check_at: nextCheckAt, last_error: null,
            save_action: saveAction, review_status: "unknown" });
          row.check_attempts++;
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("UPDATE social_post_tracking SET state=?, save_action=")) {
          const [postState, saveAction, reviewStatus, rejectedAt, publishDate, nextCheckAt, lastCheckedAt, lastError, auditId] = parameters;
          const row = state.tracking.get(auditId);
          Object.assign(row, { state: postState, save_action: saveAction, review_status: reviewStatus,
            rejected_detected_at: row.rejected_detected_at ?? rejectedAt,
            postiz_publish_date: publishDate ?? row.postiz_publish_date, next_check_at: nextCheckAt,
            last_checked_at: lastCheckedAt, last_error: lastError, check_attempts: row.check_attempts + 1 });
          return [{ affectedRows: 1 }];
        }
        if (statement.startsWith("UPDATE social_post_tracking")) {
          const [postState, nextCheckAt, lastCheckedAt, lastError, auditId] = parameters;
          const row = state.tracking.get(auditId);
          if (row && !row.confirmed_at) Object.assign(row, { state: postState, next_check_at: nextCheckAt,
            last_checked_at: lastCheckedAt, last_error: lastError, check_attempts: row.check_attempts + 1 });
          return [{ affectedRows: row ? 1 : 0 }];
        }
        if (statement.startsWith("UPDATE workspace_feishu_config")) {
          if (statement.includes("last_worker_at")) state.health.lastWorkerAt = parameters[0];
          if (statement.includes("last_delivery_error")) state.health.lastDeliveryError = parameters[statement.includes("last_worker_at") ? 1 : 0];
          return [{ affectedRows: 1 }];
        }
        throw new Error(`Unexpected SQL: ${statement}`);
      }
    };
  }
  const pool = { execute: (...argumentsList) => createConnection().execute(...argumentsList), getConnection: async () => createConnection() };
  class ClockDate extends Date {
    constructor(...argumentsList) { super(...(argumentsList.length ? argumentsList : [state.now])); }
    static now() { return state.now; }
  }
  const mocks = {
    "@/lib/project-db": { database: () => pool },
    "@/lib/feishu": {
      readFeishuConfig: async () => {
        if (state.beforeReadConfig) await state.beforeReadConfig();
        if (state.configError) throw state.configError;
        return structuredClone(state.config);
      },
      sendFeishuMessage: async (config, text) => {
        assert.equal(state.transactions, 0, "Feishu network must run outside transactions");
        if (state.beforeSend) await state.beforeSend();
        if (state.deliveryError) throw state.deliveryError;
        state.messages.push({ config, text });
      }
    },
    "@/lib/postiz": {
      getPostizUiUrl: () => "https://postiz.example.test",
      fetchPostizPostDetails: async (postIds, range) => {
        assert.equal(state.transactions, 0, "Postiz network must run outside transactions");
        state.ranges.push({ postIds, ...range });
        if (state.beforeFetchDetails) await state.beforeFetchDetails();
        if (state.postizError) throw state.postizError;
        return new Map([...state.details].filter(([, post]) => !post.publishDate ||
          (new Date(post.publishDate) >= range.startDate && new Date(post.publishDate) <= range.endDate)));
      }
    },
    "@/lib/publishing-engines/registry": {
      getPublishingEngine: id => id === "postiz-secondary" ? {
        type: "postiz", label: "Secondary Postiz", getUiUrl: () => null,
        fetchPostDetails: async () => ({ details: state.details })
      } : null
    },
    "@/lib/publishing-engines/types": loadTsModule("src/lib/publishing-engines/types.ts"),
    "node:timers/promises": { setTimeout: async delay => { state.spacing.push(delay); } }
  };
  const { outputText } = typescript.transpileModule(readFileSync("src/lib/social-notifications.ts", "utf8"), {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022, esModuleInterop: true }
  });
  function reloadService() {
    const compiled = { exports: {} };
    new Function("require", "module", "exports", "Date", outputText)(name => mocks[name] ?? nativeRequire(name), compiled, compiled.exports, ClockDate);
    return compiled.exports;
  }
  return { state, service: reloadService(), reloadService, advance: milliseconds => { state.now += milliseconds; } };
}

test("submission persists original applicant, bounded summary and explicit UTC; failed submissions never notify", async () => {
  const { state, service } = setup();
  const result = await service.recordSocialSubmission({ ...submission, contentPreview: "文".repeat(230) });
  assert.ok(result.auditId);
  assert.equal(state.audits.get(result.auditId).published_by, submission.publishedBy);
  const notification = [...state.outbox.values()][0];
  assert.equal(notification.payload.applicantName, submission.publishedByName);
  assert.equal(notification.payload.applicantId, submission.publishedBy);
  assert.equal(notification.payload.summary.length, 200);
  assert.equal(notification.event_time, "2026-10-14 12:00:00.000");
  await service.recordSocialSubmission({ ...submission, status: "failed", error: "token=secret" });
  assert.equal(state.audits.size, 2); assert.equal(state.outbox.size, 1); assert.equal(state.tracking.size, 1);
});

test("disabled/missing/broken config preserves audit without later historical publication notifications", async () => {
  for (const variant of ["disabled", "missing", "broken"]) {
    const { state, service } = setup();
    if (variant === "disabled") state.config.enabled = false;
    if (variant === "missing") state.config = null;
    if (variant === "broken") state.configError = new Error("secret=https://hook.invalid/private");
    const result = await service.recordSocialSubmission(submission);
    assert.ok(result.auditId); assert.equal(state.outbox.size, 0);
    assert.equal(state.tracking.get(result.auditId).notify_published, 0);
    if (variant === "broken") { assert.ok(result.warning); assert.doesNotMatch(result.warning, /hook|private/); }
    state.configError = null;
    state.config = { enabled: true, notifyDrafts: true, notifyPublished: true, version: 2, webhookUrl: "synthetic" };
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED" });
    await service.processSocialNotifications(); assert.equal(state.messages.length, 0);
  }
});

test("missing genuine Postiz id warns without rejecting upstream success or fabricating tracking id", async () => {
  const { state, service } = setup();
  const result = await service.recordSocialSubmission({ ...submission, postizPostId: undefined });
  assert.ok(result.auditId); assert.ok(result.warning); assert.equal(state.tracking.size, 0);
  assert.equal(state.audits.get(result.auditId).status, "drafted");
  assert.equal(state.audits.get(result.auditId).postiz_post_id, null);
});

test("tracking or outbox SQL failure rolls back all writes and returns only a safe local warning", async () => {
  for (const failingTable of ["INSERT INTO social_post_tracking", "INSERT INTO social_notification_outbox"]) {
    const { state, service } = setup(); state.failure = failingTable;
    const result = await service.recordSocialSubmission(submission);
    assert.equal(result.auditId, undefined); assert.ok(result.warning); assert.doesNotMatch(result.warning, /hook|credentials/);
    assert.equal(state.audits.size, 0); assert.equal(state.tracking.size, 0); assert.equal(state.outbox.size, 0);
  }
});

test("immediate audit-limited delivery sends once and concurrent claim cannot send the same event", async () => {
  const { state, service } = setup();
  const first = await service.recordSocialSubmission(submission);
  const second = await service.recordSocialSubmission({ ...submission, assetId: "asset-two" });
  await Promise.all([service.deliverSocialNotifications({ auditId: first.auditId, limit: 1 }), service.deliverSocialNotifications({ auditId: first.auditId, limit: 1 })]);
  assert.equal(state.messages.length, 1); assert.match(state.messages[0].text, /^\[Polaris\] 新草稿待审核/);
  assert.match(state.messages[0].text, /原申请人/); assert.match(state.messages[0].text, /UTC/);
  assert.equal([...state.outbox.values()].find(row => row.publish_audit_id === second.auditId).status, "pending");
  await service.deliverSocialNotifications({ auditId: first.auditId, limit: 1 }); assert.equal(state.messages.length, 1);
});

test("expired leases recover, stale owners cannot ACK a replacement lease, and fifth attempt terminates", async () => {
  const { state, service, advance } = setup();
  await service.recordSocialSubmission(submission);
  const notification = [...state.outbox.values()][0];
  Object.assign(notification, { status: "sending", attempts: 1, lease_token: "dead-owner", lease_expires_at: utc(state.now - 1) });
  await service.deliverSocialNotifications({ limit: 1 }); assert.equal(notification.status, "sent");
  const second = await service.recordSocialSubmission(submission);
  const replacement = [...state.outbox.values()].find(row => row.publish_audit_id === second.auditId);
  state.beforeSend = () => { replacement.lease_token = "replacement-owner"; };
  const summary = await service.deliverSocialNotifications({ limit: 1 });
  assert.equal(replacement.status, "sending"); assert.equal(summary.sent, 0); assert.equal(summary.skipped, 1);
  state.beforeSend = null; replacement.attempts = 5; advance(600_000);
  await service.deliverSocialNotifications({ limit: 1 }); assert.equal(replacement.status, "failed");
});

test("retry delays are 60/300/900/3600 seconds, terminal on attempt five, and errors are masked", async () => {
  const { state, service, advance } = setup();
  await service.recordSocialSubmission(submission); state.deliveryError = new Error("https://hook.invalid/private secret=token");
  const notification = [...state.outbox.values()][0];
  for (const delay of [60, 300, 900, 3600]) {
    const summary = await service.deliverSocialNotifications({ limit: 1 });
    assert.equal(summary.failed, 1); assert.equal(notification.status, "pending");
    assert.equal(notification.next_attempt_at, utc(state.now + delay * 1000));
    assert.doesNotMatch(notification.last_error, /hook|private|token/); advance(delay * 1000);
  }
  await service.deliverSocialNotifications({ limit: 1 }); assert.equal(notification.status, "failed"); assert.equal(notification.attempts, 5);
  state.deliveryError = null; advance(86400_000); await service.deliverSocialNotifications(); assert.equal(state.messages.length, 0);
});

test("old owner paused before send cannot send after lease replacement has delivered", async () => {
  const { state, service, advance } = setup(); await service.recordSocialSubmission(submission);
  let releaseOldOwner;
  let reportPaused;
  const paused = new Promise(resolve => { reportPaused = resolve; });
  const resumeOldOwner = new Promise(resolve => { releaseOldOwner = resolve; });
  let pausedOnce = false;
  state.beforeReadConfig = async () => {
    if (pausedOnce) return;
    pausedOnce = true; reportPaused(); await resumeOldOwner;
  };
  const oldDelivery = service.deliverSocialNotifications({ limit: 1 });
  await paused; advance(600_000);
  const replacement = await service.deliverSocialNotifications({ limit: 1 });
  assert.equal(replacement.sent, 1); assert.equal(state.messages.length, 1);
  releaseOldOwner(); const oldSummary = await oldDelivery;
  assert.equal(oldSummary.sent, 0); assert.equal(oldSummary.skipped, 1); assert.equal(state.messages.length, 1);
});

test("changed destination version or disabled event permanently cancels queued delivery", async () => {
  for (const variant of ["version", "disabled", "event-disabled", "missing"]) {
    const { state, service } = setup(); await service.recordSocialSubmission(submission);
    if (variant === "version") state.config.version++;
    if (variant === "disabled") state.config.enabled = false;
    if (variant === "event-disabled") state.config.notifyDrafts = false;
    if (variant === "missing") state.config = null;
    await service.deliverSocialNotifications(); assert.equal([...state.outbox.values()][0].status, "cancelled");
    assert.equal(state.messages.length, 0);
  }
});

test("first verified PUBLISHED creates one event using immutable audit identity and real release URL; repeated polls are inert", async () => {
  const { state, service, advance } = setup(); const result = await service.recordSocialSubmission(submission);
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED", releaseUrl: "https://social.example.test/real-post", publishDate: "2026-10-14T11:59:00Z" });
  const summary = await service.processSocialNotifications();
  assert.equal(summary.confirmed, 1); assert.equal(state.messages.length, 2); assert.deepEqual(state.spacing, [1000]);
  assert.match(state.messages[1].text, /^\[Polaris\] 内容已发布/); assert.match(state.messages[1].text, /原申请人/);
  assert.match(state.messages[1].text, /https:\/\/social.example.test\/real-post/);
  assert.equal(state.audits.get(result.auditId).status, "drafted");
  advance(120_000); await service.processSocialNotifications(); assert.equal(state.outbox.size, 2); assert.equal(state.messages.length, 2);
  assert.equal(state.lock, null); assert.ok(state.health.lastWorkerAt);
});

test("published waits for pending draft, but proceeds after terminal draft failure or absent draft event", async () => {
  const { state, service } = setup(); await service.recordSocialSubmission(submission);
  state.deliveryError = new Error("synthetic");
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED" });
  await service.processSocialNotifications();
  const draft = [...state.outbox.values()].find(row => row.event_type === "draft_submitted");
  const published = [...state.outbox.values()].find(row => row.event_type === "published");
  assert.equal(draft.attempts, 1); assert.equal(published.attempts, 0);
  draft.status = "failed"; state.deliveryError = null;
  await service.deliverSocialNotifications(); assert.equal(published.status, "sent"); assert.match(state.messages[0].text, /确认时间/);
  const withoutDraft = setup(); withoutDraft.state.config.notifyDrafts = false;
  await withoutDraft.service.recordSocialSubmission(submission); withoutDraft.state.details = state.details;
  await withoutDraft.service.processSocialNotifications(); assert.equal(withoutDraft.state.messages.length, 1);
});

test("range includes submissions older than 32 days, missing/unknown/error post results never assert publication", async () => {
  for (const variant of ["missing", "unknown", "error", "mismatched-id"]) {
    const { state, service } = setup(); state.config.notifyDrafts = false;
    const result = await service.recordSocialSubmission(submission);
    const tracking = state.tracking.get(result.auditId); tracking.submitted_at = "2026-08-01 00:00:00.000";
    if (variant === "unknown") state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "ALIEN" });
    if (variant === "error") state.postizError = new Error("secret=https://api.invalid/key");
    if (variant === "mismatched-id") state.details.set(submission.postizPostId, { id: "invented-post", state: "PUBLISHED" });
    await service.processSocialNotifications();
    assert.ok(state.ranges[0].startDate <= new Date("2026-08-01T00:00:00Z"));
    assert.equal(state.ranges[0].endDate.toISOString(), "2027-10-14T12:00:00.000Z");
    assert.equal(state.outbox.size, 0); assert.equal(tracking.confirmed_at, null); assert.equal(tracking.check_attempts, 1);
    assert.ok(tracking.next_check_at > utc(state.now)); assert.doesNotMatch(tracking.last_error ?? "", /secret|api.invalid/);
  }
});

test("invalid release URL is omitted and worker lock failure skips all upstream operations", async () => {
  const { state, service } = setup(); state.config.notifyDrafts = false;
  await service.recordSocialSubmission(submission);
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED", releaseUrl: "javascript:alert(1)" });
  await service.processSocialNotifications(); assert.doesNotMatch(state.messages[0].text, /javascript/);
  const competing = setup(); competing.state.lockAllowed = false;
  const summary = await competing.service.processSocialNotifications(); assert.equal(summary.locked, true); assert.equal(competing.state.ranges.length, 0);
});

test("health-storage failure cannot convert a successful delivery into a retry or failed delivery count", async () => {
  const { state, service } = setup(); await service.recordSocialSubmission(submission);
  state.failure = "UPDATE workspace_feishu_config";
  const summary = await service.deliverSocialNotifications({ limit: 1 });
  assert.deepEqual(summary, { sent: 1, failed: 0, skipped: 0 });
  assert.equal([...state.outbox.values()][0].status, "sent"); assert.equal(state.messages.length, 1);
});

test("publication confirmation rolls back with outbox failure and later retry confirms old real posts once", async () => {
  const { state, service } = setup(); state.config.notifyDrafts = false;
  const result = await service.recordSocialSubmission(submission);
  state.tracking.get(result.auditId).submitted_at = "2026-08-01 00:01:00.000";
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED", publishDate: "2026-08-01T00:00:30Z" });
  state.failure = "INSERT INTO social_notification_outbox";
  const failed = await service.processSocialNotifications();
  assert.ok(failed.warning); assert.equal(state.lock, null); assert.equal(state.outbox.size, 0);
  assert.equal(state.tracking.get(result.auditId).confirmed_at, null);
  state.failure = null;
  const recovered = await service.processSocialNotifications();
  assert.equal(recovered.confirmed, 1); assert.equal(recovered.sent, 1); assert.equal(state.outbox.size, 1);
  assert.match(state.messages[0].text, /2026-08-01 00:00:30/);
});

test("verified DRAFT and QUEUE retain fixed sixty-second polling even after many checks", async () => {
  for (const postState of ["DRAFT", "QUEUE"]) {
    const { state, service, advance } = setup(); state.config.notifyDrafts = false;
    const result = await service.recordSocialSubmission(submission);
    const tracking = state.tracking.get(result.auditId); tracking.check_attempts = 12;
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: postState });
    for (let iteration = 0; iteration < 3; iteration++) {
      await service.processSocialNotifications();
      assert.equal(tracking.next_check_at, utc(state.now + 60_000)); assert.equal(tracking.last_error, null);
      advance(60_000);
    }
  }
});

test("worker stops starting tracking tasks with five seconds remaining in the forty-five-second budget", async () => {
  const { state, service, advance } = setup(); state.config.notifyDrafts = false;
  const first = await service.recordSocialSubmission(submission);
  const second = await service.recordSocialSubmission({ ...submission, postizPostId: "real-post-two" });
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT" });
  state.details.set("real-post-two", { id: "real-post-two", state: "QUEUE" });
  state.beforeFetchDetails = () => advance(39_000);
  state.beforeQuery = statement => { if (statement.startsWith("UPDATE social_post_tracking SET state=")) advance(1000); };
  const summary = await service.processSocialNotifications();
  assert.equal(summary.checked, 1); assert.equal(state.tracking.get(first.auditId).check_attempts, 1);
  assert.equal(state.tracking.get(second.auditId).check_attempts, 0); assert.equal(state.lock, null);
  assert.ok(state.health.lastWorkerAt);
});

test("worker budget also stops delivery between sends without claiming remaining notifications", async () => {
  const { state, service, advance } = setup(); state.config.notifyPublished = false;
  await service.recordSocialSubmission(submission); await service.recordSocialSubmission(submission);
  state.beforeQuery = statement => {
    if (statement.startsWith("UPDATE social_post_tracking") && statement.includes("JOIN workspace_feishu_config")) advance(39_000);
  };
  state.beforeSend = () => advance(1000);
  const summary = await service.processSocialNotifications();
  assert.equal(summary.sent, 1); assert.equal(state.messages.length, 1);
  assert.equal([...state.outbox.values()].filter(row => row.status === "pending" && row.attempts === 0).length, 1);
  assert.equal(state.lock, null);
});

test("query lower boundary is exactly oldest submission minus one day and missing release URL uses management entry", async () => {
  const { state, service } = setup(); state.config.notifyDrafts = false;
  const result = await service.recordSocialSubmission(submission);
  state.tracking.get(result.auditId).submitted_at = "2026-08-01 00:01:00.000";
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED" });
  await service.processSocialNotifications();
  assert.equal(state.ranges[0].startDate.toISOString(), "2026-07-31T00:01:00.000Z");
  assert.match(state.messages[0].text, /管理入口：https:\/\/postiz.example.test/);
  assert.doesNotMatch(state.messages[0].text, /发布链接：|\/posts\/|real-post-one/);
});

test("worker eligibility update uses current V2 config and never retires a new V2 submission from its old V1 snapshot", async () => {
  const { state, service } = setup(); state.config.notifyDrafts = false;
  const historical = await service.recordSocialSubmission(submission);
  let newAuditId;
  let changedConfig = false;
  state.beforeQuery = async statement => {
    if (!statement.startsWith("UPDATE social_post_tracking") || !statement.includes("JOIN workspace_feishu_config") || changedConfig) return;
    changedConfig = true; state.config.version = 2;
    newAuditId = (await service.recordSocialSubmission({ ...submission, postizPostId: "real-v2-post" })).auditId;
    state.details.set("real-v2-post", { id: "real-v2-post", state: "PUBLISHED" });
  };
  const summary = await service.processSocialNotifications();
  assert.equal(state.tracking.get(historical.auditId).notify_published, 0);
  assert.equal(state.tracking.get(newAuditId).notify_published, 1);
  assert.ok(state.tracking.get(newAuditId).confirmed_at); assert.equal(summary.sent, 1);
  assert.equal([...state.outbox.values()].find(row => row.publish_audit_id === newAuditId).config_version, 2);
});

test("disabled or missing notifications still confirm real published facts without generating events", async () => {
  for (const variant of ["disabled", "missing", "event-disabled"]) {
    const { state, service } = setup();
    if (variant === "disabled") state.config.enabled = false;
    if (variant === "missing") state.config = null;
    if (variant === "event-disabled") { state.config.notifyDrafts = false; state.config.notifyPublished = false; }
    const result = await service.recordSocialSubmission(submission);
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED", releaseUrl: "https://social.example.test/real" });
    const summary = await service.processSocialNotifications();
    const tracking = state.tracking.get(result.auditId);
    assert.equal(summary.confirmed, 1); assert.equal(tracking.state, "PUBLISHED"); assert.ok(tracking.confirmed_at);
    assert.equal(tracking.release_url, "https://social.example.test/real");
    assert.equal(state.outbox.size, 0); assert.equal(state.messages.length, 0);
    assert.equal(state.audits.get(result.auditId).status, "drafted");
  }
});

test("eligibility SQL failure preserves subscription and safely retries instead of clearing it", async () => {
  const { state, service } = setup(); state.config.notifyDrafts = false;
  const result = await service.recordSocialSubmission(submission);
  state.failure = "UPDATE social_post_tracking";
  const summary = await service.processSocialNotifications();
  assert.ok(summary.warning); assert.doesNotMatch(summary.warning, /secret|credentials|hook/);
  assert.equal(state.tracking.get(result.auditId).notify_published, 1); assert.equal(state.lock, null);
  state.failure = null;
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED" });
  assert.equal((await service.processSocialNotifications()).sent, 1);
});

test("fifth claim deferred before send returns attempt and preserves error so next worker can send draft then published", async () => {
  const { state, service, advance } = setup(); await service.recordSocialSubmission(submission);
  const draft = [...state.outbox.values()][0];
  draft.attempts = 4; draft.last_error = "Existing sanitized failure";
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "PUBLISHED" });
  state.beforeReadConfig = () => advance(40_000);
  const deferred = await service.processSocialNotifications();
  assert.equal(deferred.skipped, 1); assert.equal(deferred.failed, 0); assert.equal(state.messages.length, 0);
  assert.equal(draft.status, "pending"); assert.equal(draft.attempts, 4);
  assert.equal(draft.next_attempt_at, utc(state.now + 60_000)); assert.equal(draft.last_error, "Existing sanitized failure");
  assert.equal(draft.lease_token, null); assert.equal(draft.lease_expires_at, null);
  state.beforeReadConfig = null; advance(60_000);
  const delivered = await service.processSocialNotifications();
  assert.equal(delivered.sent, 2); assert.equal(draft.status, "sent"); assert.equal(draft.attempts, 5);
  assert.equal([...state.outbox.values()].find(row => row.event_type === "published").status, "sent");
});

test("deadline deferral by an obsolete owner cannot return the replacement owner's attempt or lease", async () => {
  const { state, service, advance } = setup(); state.config.notifyPublished = false;
  await service.recordSocialSubmission(submission);
  const draft = [...state.outbox.values()][0]; draft.attempts = 4;
  state.beforeReadConfig = () => advance(40_000);
  state.beforeQuery = statement => {
    if (statement.includes("attempts=GREATEST(attempts-1,0)")) draft.lease_token = "replacement-owner";
  };
  const summary = await service.processSocialNotifications();
  assert.equal(summary.skipped, 1); assert.equal(state.messages.length, 0);
  assert.equal(draft.status, "sending"); assert.equal(draft.attempts, 5); assert.equal(draft.lease_token, "replacement-owner");
});

test("only DRAFT plus deployed pass action is rejected; other states and all other actions remain non-rejections", async () => {
  for (const postState of ["DRAFT", "QUEUE", "PUBLISHED", "ERROR"]) {
    for (const saveAction of ["pass", "draft", "update", "schedule", "now", null, undefined, "guessed-action"]) {
      const { state, service } = setup(); state.config.notifyDrafts = false; state.config.notifyPublished = false;
      const { auditId } = await service.recordSocialSubmission(submission);
      state.details.set(submission.postizPostId, { id: submission.postizPostId, state: postState, saveAction });
      await service.processSocialNotifications();
      const tracking = state.tracking.get(auditId);
      const rejected = postState === "DRAFT" && saveAction === "pass";
      const expectedReview = postState === "DRAFT" && !["schedule", "now"].includes(saveAction) ? "pending" : "unknown";
      assert.equal(tracking.review_status, rejected ? "rejected" : expectedReview, `${postState}/${saveAction}`);
      assert.equal(state.outbox.size, rejected ? 1 : 0, `${postState}/${saveAction}`);
      assert.equal(tracking.save_action, ["pass", "draft", "update", "schedule", "now"].includes(saveAction) ? saveAction : null);
      assert.equal(Boolean(tracking.rejected_detected_at), rejected);
    }
  }
});

test("rejection is atomic, sticky-first-detected, once per audit across restart and pass-draft-pass, but new audit can notify", async () => {
  const { state, service, advance, reloadService } = setup(); state.config.notifyDrafts = false;
  const { auditId } = await service.recordSocialSubmission(submission);
  const firstDetected = utc(state.now);
  const post = { id: submission.postizPostId, state: "DRAFT", saveAction: "pass", publishDate: "2027-01-01T12:00:00Z" };
  state.details.set(submission.postizPostId, post);
  await service.processSocialNotifications();
  assert.equal(state.messages.length, 1);
  assert.match(state.messages[0].text, /^\[Polaris\] 草稿审核不通过\n申请人：原申请人/);
  assert.match(state.messages[0].text, /首次检测时间：2026-10-14 12:00:00.000 UTC/);
  assert.match(state.messages[0].text, /处理入口：https:\/\/postiz.example.test/);
  assert.doesNotMatch(state.messages[0].text, /已发布|发布时间|审核人|驳回原因|2027-01-01/);
  for (const saveAction of ["pass", undefined, "unknown", null, "draft", "pass", "update", "pass"]) {
    advance(60_000); post.saveAction = saveAction;
    await reloadService().processSocialNotifications();
    const tracking = state.tracking.get(auditId);
    assert.equal(tracking.rejected_detected_at, firstDetected);
    assert.equal(tracking.confirmed_at, null);
    assert.equal(tracking.next_check_at, utc(state.now + 60_000));
    assert.equal(tracking.review_status, ["draft", "update"].includes(saveAction) ? "pending" : "rejected");
  }
  assert.equal(state.outbox.size, 1); assert.equal(state.messages.length, 1);
  const second = await service.recordSocialSubmission({ ...submission, publishedByName: "新申请人" });
  await service.processSocialNotifications();
  assert.equal(state.outbox.size, 2); assert.equal(state.messages.length, 2);
  assert.match(state.messages[1].text, /新申请人/);
  assert.equal(state.audits.get(auditId).published_by_name, "原申请人");
  assert.ok(state.tracking.get(second.auditId).rejected_detected_at);
});

test("outbox or tracking failure rolls back rejection and a later poll safely retries", async () => {
  for (const failure of ["INSERT INTO social_notification_outbox", "UPDATE social_post_tracking SET state=?"]) {
    const { state, service } = setup(); state.config.notifyDrafts = false;
    const { auditId } = await service.recordSocialSubmission(submission);
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" });
    state.failure = failure;
    assert.ok((await service.processSocialNotifications()).warning);
    assert.equal(state.tracking.get(auditId).review_status, "pending");
    assert.equal(state.tracking.get(auditId).rejected_detected_at, null);
    assert.equal(state.outbox.size, 0); assert.equal(state.transactions, 0);
    state.failure = null;
    await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).review_status, "rejected");
    assert.equal(state.outbox.size, 1); assert.equal(state.messages.length, 1);
  }
});

test("disabled, missing rejection flag and historical subscriptions still update rejection facts without retroactive events", async () => {
  for (const variant of ["disabled", "flag-off", "legacy-config", "legacy-tracking"]) {
    const { state, service, advance } = setup(); state.config.notifyDrafts = false;
    if (variant === "disabled") state.config.enabled = false;
    if (variant === "flag-off") state.config.notifyRejected = false;
    if (variant === "legacy-config") delete state.config.notifyRejected;
    const { auditId } = await service.recordSocialSubmission(submission);
    if (variant === "legacy-tracking") {
      Object.assign(state.tracking.get(auditId), { notify_rejected: 0, review_status: "unknown" });
    }
    state.config.enabled = true; state.config.notifyRejected = true;
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" });
    await service.processSocialNotifications(); advance(60_000); await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).review_status, "rejected");
    assert.equal(state.tracking.get(auditId).notify_rejected, 0);
    assert.equal(state.outbox.size, 0); assert.equal(state.messages.length, 0);
  }
});

test("rejected facts survive unknown observations and timeout but clear on QUEUE/PUBLISHED regardless of pass", async () => {
  for (const nextState of ["QUEUE", "PUBLISHED"]) {
    const { state, service, advance } = setup(); state.config.notifyDrafts = false;
    const { auditId } = await service.recordSocialSubmission(submission);
    const post = { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" };
    state.details.set(submission.postizPostId, post); await service.processSocialNotifications();
    const detectedAt = state.tracking.get(auditId).rejected_detected_at;
    state.postizError = new Error("synthetic timeout"); advance(60_000); await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).review_status, "rejected");
    state.postizError = null; state.details.clear(); advance(3_600_000); await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).review_status, "rejected");
    post.state = nextState; state.details.set(submission.postizPostId, post);
    advance(3_600_000); await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).state, nextState);
    assert.equal(state.tracking.get(auditId).review_status, "unknown");
    assert.equal(state.tracking.get(auditId).save_action, "pass");
    assert.equal(state.tracking.get(auditId).rejected_detected_at, detectedAt);
    assert.equal([...state.outbox.values()].filter(row => row.event_type === "draft_rejected").length, 1);
  }
});

test("eligibility cancellation treats published and rejected independently and dispatch fails closed for unknown events", async () => {
  for (const variant of ["published-off", "rejected-off", "version"]) {
    const { state, service } = setup(); state.config.notifyDrafts = false;
    const { auditId } = await service.recordSocialSubmission(submission);
    if (variant === "published-off") state.config.notifyPublished = false;
    if (variant === "rejected-off") state.config.notifyRejected = false;
    if (variant === "version") state.config.version++;
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" });
    await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).notify_published, variant === "published-off" || variant === "version" ? 0 : 1);
    assert.equal(state.tracking.get(auditId).notify_rejected, variant === "rejected-off" || variant === "version" ? 0 : 1);
    assert.equal(state.messages.length, variant === "published-off" ? 1 : 0);
  }
  const { state, service } = setup(); await service.recordSocialSubmission(submission);
  const notification = [...state.outbox.values()][0]; notification.event_type = "future-event";
  await service.deliverSocialNotifications();
  assert.equal(notification.status, "cancelled"); assert.equal(state.messages.length, 0);
});

test("rejection waits for submitted draft terminal state and dispatch rereads current rejection setting and version", async () => {
  for (const variant of ["disabled", "flag-off", "version", "missing"]) {
    const { state, service } = setup(); await service.recordSocialSubmission(submission);
    state.deliveryError = new Error("synthetic");
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" });
    await service.processSocialNotifications();
    const draft = [...state.outbox.values()].find(row => row.event_type === "draft_submitted");
    const rejection = [...state.outbox.values()].find(row => row.event_type === "draft_rejected");
    assert.ok(rejection); assert.equal(rejection.attempts, 0);
    draft.status = "failed"; state.deliveryError = null;
    if (variant === "disabled") state.config.enabled = false;
    if (variant === "flag-off") state.config.notifyRejected = false;
    if (variant === "version") state.config.version++;
    if (variant === "missing") delete state.config.notifyRejected;
    await service.deliverSocialNotifications();
    assert.equal(rejection.status, "cancelled"); assert.equal(state.messages.length, 0);
  }
});

test("publishDate window includes future scheduled drafts and expands to previously observed dates beyond default horizon", async () => {
  const { state, service, advance } = setup(); state.config.notifyDrafts = false;
  const { auditId } = await service.recordSocialSubmission(submission);
  const post = { id: submission.postizPostId, state: "QUEUE", saveAction: "schedule", publishDate: "2027-09-01T00:00:00Z" };
  state.details.set(submission.postizPostId, post); await service.processSocialNotifications();
  assert.equal(state.tracking.get(auditId).postiz_publish_date, "2027-09-01 00:00:00.000");
  // A known out-of-horizon date remains discoverable; unknown moves beyond one year cannot be guaranteed.
  state.tracking.get(auditId).postiz_publish_date = "2029-01-01 00:00:00.000";
  post.publishDate = "2029-01-01T00:00:00Z"; post.state = "DRAFT"; post.saveAction = "pass";
  advance(60_000); await service.processSocialNotifications();
  assert.equal(state.ranges[1].endDate.toISOString(), "2029-01-02T00:00:00.000Z");
  assert.equal(state.tracking.get(auditId).review_status, "rejected");
  state.tracking.get(auditId).postiz_publish_date = "2025-01-01 00:00:00.000";
  post.publishDate = "2025-01-01T00:00:00Z";
  advance(60_000); await service.processSocialNotifications();
  assert.equal(state.ranges[2].startDate.toISOString(), "2024-12-31T00:00:00.000Z");
});

test("currently disabled rejection notifications never suppress fact polling or cancel independent published subscription", async () => {
  for (const disabledSetting of ["enabled", "notifyRejected"]) {
    const { state, service } = setup(); state.config.notifyDrafts = false;
    const { auditId } = await service.recordSocialSubmission(submission);
    state.config[disabledSetting] = false;
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" });
    await service.processSocialNotifications();
    const tracking = state.tracking.get(auditId);
    assert.equal(tracking.review_status, "rejected"); assert.ok(tracking.rejected_detected_at);
    assert.equal(tracking.notify_rejected, 0);
    assert.equal(tracking.notify_published, disabledSetting === "enabled" ? 0 : 1);
    assert.equal(state.outbox.size, 0); assert.equal(state.messages.length, 0);
  }
});

test("legacy unknown review stays unknown without explicit evidence and invalid dates never erase known publishDate", async () => {
  for (const saveAction of [undefined, null, "unrecognized"]) {
    const { state, service } = setup(); state.config.notifyDrafts = false;
    const { auditId } = await service.recordSocialSubmission(submission);
    const tracking = state.tracking.get(auditId);
    Object.assign(tracking, { review_status: "unknown", notify_rejected: 0, postiz_publish_date: "2027-01-01 00:00:00.000" });
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT", saveAction, publishDate: "invalid-date" });
    await service.processSocialNotifications();
    assert.equal(tracking.review_status, "unknown"); assert.equal(tracking.rejected_detected_at, null);
    assert.equal(tracking.postiz_publish_date, "2027-01-01 00:00:00.000");
    assert.equal(state.outbox.size, 0);
  }
});

test("submission transaction uses current locked rejection eligibility rather than pre-disable config snapshot", async () => {
  for (const variant of ["flag-off", "disabled", "version", "missing", "read-error"]) {
    const { state, service } = setup(); state.config.notifyDrafts = false;
    if (variant === "read-error") state.configError = new Error("synthetic config failure");
    let changedConfig = false;
    state.beforeQuery = statement => {
      if (!statement.startsWith("INSERT INTO social_publishes") || changedConfig) return;
      changedConfig = true;
      if (variant === "flag-off") state.config.notifyRejected = false;
      if (variant === "disabled") state.config.enabled = false;
      if (variant === "version") state.config.version++;
      if (variant === "missing") state.config = null;
    };
    const { auditId } = await service.recordSocialSubmission(submission);
    assert.ok(auditId);
    assert.equal(state.tracking.get(auditId).notify_rejected, 0, variant);
    assert.equal(state.tracking.get(auditId).notify_published, variant === "read-error" ? 0 : 1);
    state.configError = null;
    state.config = { enabled: true, notifyRejected: true, notifyDrafts: false, notifyPublished: true, version: 1 };
    state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" });
    await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).review_status, "rejected");
    assert.equal(state.outbox.size, 0); assert.equal(state.messages.length, 0);
    assert.equal(state.transactions, 0);
  }
});

test("explicit DRAFT schedule and now clear previous rejection to unknown without changing first detection or notifying again", async () => {
  for (const saveAction of ["schedule", "now"]) {
    const { state, service, advance } = setup(); state.config.notifyDrafts = false;
    const { auditId } = await service.recordSocialSubmission(submission);
    const post = { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" };
    state.details.set(submission.postizPostId, post); await service.processSocialNotifications();
    const detectedAt = state.tracking.get(auditId).rejected_detected_at;
    post.saveAction = saveAction; advance(60_000); await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).review_status, "unknown");
    assert.equal(state.tracking.get(auditId).save_action, saveAction);
    assert.equal(state.tracking.get(auditId).rejected_detected_at, detectedAt);
    assert.equal(state.tracking.get(auditId).confirmed_at, null);
    assert.equal(state.tracking.get(auditId).next_check_at, utc(state.now + 60_000));
    post.saveAction = "pass"; advance(60_000); await service.processSocialNotifications();
    assert.equal(state.tracking.get(auditId).review_status, "rejected");
    assert.equal(state.outbox.size, 1); assert.equal(state.messages.length, 1);
  }
});

test("cancelled sending rejection remains terminal when an obsolete send subsequently fails", async () => {
  const { state, service, advance } = setup(); state.config.notifyDrafts = false;
  await service.recordSocialSubmission(submission);
  state.details.set(submission.postizPostId, { id: submission.postizPostId, state: "DRAFT", saveAction: "pass" });
  state.beforeSend = () => {
    const notification = [...state.outbox.values()].find(row => row.event_type === "draft_rejected");
    Object.assign(notification, { status: "cancelled", lease_token: null, lease_expires_at: null });
    throw new Error("synthetic failure after cancellation");
  };
  const summary = await service.processSocialNotifications();
  const rejection = [...state.outbox.values()][0];
  assert.equal(summary.failed, 0); assert.equal(summary.skipped, 1);
  assert.equal(rejection.status, "cancelled"); assert.equal(rejection.attempts, 1);
  assert.equal(rejection.lease_token, null); assert.equal(rejection.last_error, undefined);
  state.beforeSend = null; advance(60_000); await service.processSocialNotifications();
  assert.equal(state.outbox.size, 1); assert.equal(rejection.status, "cancelled");
  assert.equal(rejection.attempts, 1); assert.equal(state.messages.length, 0);
});
