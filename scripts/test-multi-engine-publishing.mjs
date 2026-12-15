// Isolated multi-engine publishing integration test:
// Covers Postiz #1 + Buffer + extensible Postiz #2 coexistence, collision-free IDs, partial outage
// isolation, duplicate-account hard-block, cross-engine media relay + TTL expiry, and per-engine polling.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { after, beforeEach, test } from "node:test";
import sharp from "sharp";
import { loadTsModule } from "./_ts-loader.mjs";

const nativeRequire = createRequire(import.meta.url);
const { NextResponse } = nativeRequire("next/server");
const scriptsDir = dirname(fileURLToPath(import.meta.url));
const originalEnv = process.env;
const originalFetch = globalThis.fetch;

after(() => {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  process.env = {
    ...originalEnv,
    POSTIZ_API_URL: "https://postiz1.example.test",
    POSTIZ_API_KEY: "key-p1",
    POSTIZ_ENGINE_LABEL: "Console 1",
    BUFFER_API_KEY: "key-buf",
    BUFFER_ORGANIZATION_ID: "org-buf",
    BUFFER_API_URL: "https://api.buffer.example",
    BUFFER_UPLOAD_URL: "https://uploads.buffer.example",
    BUFFER_UI_URL: "https://publish.buffer.example",
    BUFFER_ENGINE_LABEL: "Buffer",
    PUBLISHING_ENGINES_JSON: JSON.stringify([
      {
        id: "postiz-2",
        type: "postiz",
        label: "Console 2",
        apiUrl: "https://postiz2.example.test",
        apiKey: "key-p2",
        uiUrl: "https://ui2.example.test",
        jwtSecret: "jwt-p2"
      }
    ])
  };
});

test("EngineRegistry registers postiz-default, buffer-default, and extensible postiz-2 from env without collisions", () => {
  const registry = loadTsModule("../src/lib/publishing-engines/registry.ts", {}, scriptsDir);
  const engines = registry.listConfiguredEngines();
  assert.deepEqual(engines.map((e) => `${e.id}:${e.type}`), [
    "postiz-default:postiz",
    "buffer-default:buffer",
    "postiz-2:postiz"
  ]);
  assert.equal(registry.getDefaultMediaEngine().id, "postiz-default", "persistent media engine preferred over 7-day TTL Buffer");
  assert.equal(registry.getPublishingEngine("postiz-2").getUiUrl(), "https://ui2.example.test");
  assert.equal(registry.getPublishingEngine("buffer-default").capabilities.supportsDirectOAuth, false);
  assert.equal(registry.getPublishingEngine("postiz-2").capabilities.supportsDirectOAuth, true);
});

test("GET /api/social/channels isolates single-engine outage, avoids ID collisions, and hides backup routes from members", async () => {
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://postiz1.example.test/api/public/v1/integrations")) {
      return Response.json([{ id: "shared-ext-1", name: "Brand FB", identifier: "facebook", disabled: false }]);
    }
    if (url.startsWith("https://postiz2.example.test/api/public/v1/integrations")) {
      // Simulate postiz-2 maintenance outage!
      return new Response("service restarting", { status: 503 });
    }
    if (url === "https://api.buffer.example") {
      return Response.json({
        data: {
          channels: [
            { id: "68a1f2c3d4e5f60718293a4b", name: "@brand", displayName: "Brand Threads", service: "threads", serviceId: "th_1", type: "profile", isDisconnected: false, isLocked: false },
            { id: "68a1f2c3d4e5f60718293a4c", name: "@brand_backup", displayName: "Brand FB Backup", service: "facebook", serviceId: "fb_1", type: "page", isDisconnected: false, isLocked: false }
          ]
        }
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const accountsStore = new Map();
  const assignmentsStore = new Map([
    ["shared-ext-1", new Set(["member-1"])],
    ["buffer-default__68a1f2c3d4e5f60718293a4b", new Set(["member-1"])],
    ["buffer-default__68a1f2c3d4e5f60718293a4c", new Set(["member-1"])]
  ]);
  // Mark the backup FB route routing_enabled = 0
  const routingOverrides = new Map([["buffer-default__68a1f2c3d4e5f60718293a4c", 0]]);
  const db = {
    async execute(sql, params = []) {
      const text = sql.replace(/\s+/g, " ").trim();
      if (text.startsWith("INSERT INTO social_accounts")) {
        for (let i = 0; i < params.length; i += 10) {
          const [id, engineId, externalId, provider, platform, rawProvider, accountName, handle, nativeId, reqRem] = params.slice(i, i + 10);
          accountsStore.set(id, {
            integration_id: id, engine_id: engineId, external_account_id: externalId,
            provider, platform, raw_provider: rawProvider, account_name: accountName,
            account_handle: handle, native_account_id: nativeId,
            account_group_id: null, routing_enabled: routingOverrides.get(id) ?? 1,
            requires_reminder: reqRem, origin: null
          });
        }
        return [{ affectedRows: 1 }];
      }
      if (text.includes("FROM social_accounts a")) {
        const rows = [];
        for (const acc of accountsStore.values()) {
          const assignees = [...(assignmentsStore.get(acc.integration_id) ?? [])];
          for (const uid of assignees.length ? assignees : [null]) {
            rows.push({ ...acc, assigned_user_id: uid, assigned_user_name: uid ? "Member One" : null });
          }
        }
        return [rows];
      }
      throw new Error(`Unexpected SQL: ${text}`);
    }
  };

  let role = "admin";
  const socialAccounts = loadTsModule("../src/lib/social-accounts.ts", { "@/lib/project-db": { database: () => db } }, scriptsDir);
  const channelsRoute = loadTsModule("../src/app/api/social/channels/route.ts", {
    "@/lib/auth": { currentUser: async () => ({ user: { id: "member-1", role } }), unauthorized: () => NextResponse.json({}, { status: 401 }) },
    "@/lib/social-accounts": socialAccounts
  }, scriptsDir);

  const adminRes = await (await channelsRoute.GET()).json();
  assert.equal(adminRes.configured, true);
  assert.equal(adminRes.error, undefined, "partial failure must not become a global fatal error");
  assert.ok(adminRes.partialError.includes("Console 2"));
  assert.equal(adminRes.engines.length, 3);
  assert.equal(adminRes.engines.find((e) => e.id === "postiz-2").ok, false);
  assert.equal(adminRes.engines.find((e) => e.id === "postiz-default").ok, true);
  assert.equal(adminRes.engines.find((e) => e.id === "buffer-default").ok, true);
  assert.equal(adminRes.accounts.length, 3, "admin sees active and backup routes on healthy engines");

  // Member only sees routingEnabled=true routes
  role = "member";
  const memberRes = await (await channelsRoute.GET()).json();
  assert.deepEqual(memberRes.accounts.map((a) => a.id).sort(), [
    "buffer-default__68a1f2c3d4e5f60718293a4b",
    "shared-ext-1"
  ]);
});

test("findDuplicateTargetConflict allows cross-engine multi-platform posts and blocks same real-world social account", () => {
  const { findDuplicateTargetConflict, makeLocalIntegrationId } = loadTsModule("../src/lib/social-accounts.ts", {
    "@/lib/project-db": { database: () => ({}) }
  }, scriptsDir);

  // Collision-free local integration IDs even when Postiz #1 and Postiz #2 share an upstream ID
  assert.equal(makeLocalIntegrationId("postiz-default", "cm_same"), "cm_same");
  assert.equal(makeLocalIntegrationId("postiz-2", "cm_same"), "postiz-2__cm_same");
  assert.equal(makeLocalIntegrationId("buffer-default", "68a1f2c3d4e5f60718293a4b"), "buffer-default__68a1f2c3d4e5f60718293a4b");

  // FB@postiz1 + IG@postiz2 + Threads@buffer -> allowed!
  const crossEngineOk = findDuplicateTargetConflict([
    { integrationId: "fb1", engineId: "postiz-default", externalAccountId: "fb1", provider: "facebook", platform: "facebook", rawProvider: "facebook", accountName: "Brand FB", accountHandle: null, nativeAccountId: "fb_100", accountGroupId: "grp-fb", routingEnabled: true, channelType: null, requiresReminder: false, origin: null, assignedUsers: [] },
    { integrationId: "postiz-2__ig1", engineId: "postiz-2", externalAccountId: "ig1", provider: "instagram", platform: "instagram", rawProvider: "instagram", accountName: "Brand IG", accountHandle: null, nativeAccountId: "ig_200", accountGroupId: "grp-ig", routingEnabled: true, channelType: null, requiresReminder: false, origin: null, assignedUsers: [] },
    { integrationId: "buffer-default__th1", engineId: "buffer-default", externalAccountId: "th1", provider: "threads", platform: "threads", rawProvider: "threads", accountName: "Brand Threads", accountHandle: null, nativeAccountId: "th_300", accountGroupId: "grp-th", routingEnabled: true, channelType: null, requiresReminder: false, origin: null, assignedUsers: [] }
  ]);
  assert.equal(crossEngineOk, null);

  // Two routes in the same accountGroupId -> blocked!
  const sameGroupConflict = findDuplicateTargetConflict([
    { integrationId: "fb1", engineId: "postiz-default", externalAccountId: "fb1", provider: "facebook", platform: "facebook", rawProvider: "facebook", accountName: "Brand FB", accountHandle: null, nativeAccountId: null, accountGroupId: "grp-fb", routingEnabled: true, channelType: null, requiresReminder: false, origin: null, assignedUsers: [] },
    { integrationId: "buffer-default__fb1", engineId: "buffer-default", externalAccountId: "fb1", provider: "facebook", platform: "facebook", rawProvider: "facebook", accountName: "Brand FB", accountHandle: null, nativeAccountId: null, accountGroupId: "grp-fb", routingEnabled: true, channelType: null, requiresReminder: false, origin: null, assignedUsers: [] }
  ]);
  assert.match(sameGroupConflict, /same account group/i);

  // Same (platform, nativeAccountId) even without explicit group -> blocked!
  const sameNativeConflict = findDuplicateTargetConflict([
    { integrationId: "x1", engineId: "postiz-default", externalAccountId: "x1", provider: "x", platform: "x", rawProvider: "x", accountName: "Acme X", accountHandle: "@acme", nativeAccountId: "tw_999", accountGroupId: null, routingEnabled: true, channelType: null, requiresReminder: false, origin: null, assignedUsers: [] },
    { integrationId: "buffer-default__x1", engineId: "buffer-default", externalAccountId: "x1", provider: "twitter", platform: "x", rawProvider: "twitter", accountName: "Acme X", accountHandle: "@acme", nativeAccountId: "tw_999", accountGroupId: null, routingEnabled: true, channelType: null, requiresReminder: false, origin: null, assignedUsers: [] }
  ]);
  assert.match(sameNativeConflict, /same social profile/i);
});

test("ensureMediaOnEngine reuses cached receipts, relays images from Postiz #1 to Buffer/Postiz #2, and re-uploads expired Buffer assets", async () => {
  const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#cc4422" } }).png().toBuffer();
  const receiptRows = new Map();
  const keyOf = (kind, id, engine) => `${kind}:${id}:${engine}`;
  receiptRows.set(keyOf("image", "media-1", "postiz-default"), {
    media_kind: "image",
    media_id: "media-1",
    engine_id: "postiz-default",
    owner_user_id: "owner-1",
    external_media_id: "p1-img-1",
    external_url: "https://postiz1.example.test/uploads/p1-img-1.png",
    expires_at: null
  });

  const db = {
    async execute(sql, params = []) {
      const text = sql.replace(/\s+/g, " ").trim();
      if (text.startsWith("SELECT media_kind")) {
        const [owner, kind, mediaId] = params;
        return [[...receiptRows.values()].filter((row) => row.owner_user_id === owner && row.media_kind === kind && row.media_id === mediaId)];
      }
      if (text.startsWith("INSERT INTO media_engine_uploads")) {
        const [kind, mediaId, engineId, owner, extId, extUrl, expiresAt] = params;
        receiptRows.set(keyOf(kind, mediaId, engineId), {
          media_kind: kind, media_id: mediaId, engine_id: engineId,
          owner_user_id: owner, external_media_id: extId, external_url: extUrl, expires_at: expiresAt
        });
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected SQL: ${text}`);
    }
  };

  let bufferUploadCount = 0;
  let postiz2UploadCount = 0;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://postiz1.example.test/uploads/p1-img-1.png") {
      return new Response(new Uint8Array(png), { status: 200, headers: { "Content-Type": "image/png" } });
    }
    if (url === "https://uploads.buffer.example/uploads") {
      bufferUploadCount += 1;
      return Response.json({
        id: `buf-asset-${bufferUploadCount}`,
        status: "ready",
        source: `https://buffer-media-uploads.s3.amazonaws.com/org-buf/buf-asset-${bufferUploadCount}`
      }, { status: 201 });
    }
    if (url === "https://postiz2.example.test/api/public/v1/upload") {
      postiz2UploadCount += 1;
      return Response.json({
        id: `p2-img-${postiz2UploadCount}`,
        path: `https://postiz2.example.test/uploads/p2-img-${postiz2UploadCount}.png`
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const mediaRelay = loadTsModule("../src/lib/media-engine-uploads.ts", {
    "@/lib/project-db": { database: () => db }
  }, scriptsDir);

  // 1. Existing postiz-default receipt -> zero network calls!
  const p1 = await mediaRelay.ensureMediaOnEngine({
    ownerUserId: "owner-1", mediaKind: "image", mediaId: "media-1", targetEngineId: "postiz-default"
  });
  assert.equal(p1.id, "p1-img-1");
  assert.equal(bufferUploadCount, 0);

  // 2. First relay to buffer-default -> downloads from postiz-default & uploads to Buffer, then caches!
  const bufFirst = await mediaRelay.ensureMediaOnEngine({
    ownerUserId: "owner-1", mediaKind: "image", mediaId: "media-1", targetEngineId: "buffer-default"
  });
  assert.equal(bufFirst.id, "buf-asset-1");
  assert.equal(bufferUploadCount, 1);

  // 3. Second call for buffer-default -> cache hit, zero re-upload!
  const bufSecond = await mediaRelay.ensureMediaOnEngine({
    ownerUserId: "owner-1", mediaKind: "image", mediaId: "media-1", targetEngineId: "buffer-default"
  });
  assert.equal(bufSecond.id, "buf-asset-1");
  assert.equal(bufferUploadCount, 1);

  // 4. Relay to postiz-2 -> succeeds independently!
  const p2 = await mediaRelay.ensureMediaOnEngine({
    ownerUserId: "owner-1", mediaKind: "image", mediaId: "media-1", targetEngineId: "postiz-2"
  });
  assert.equal(p2.id, "p2-img-1");
  assert.equal(postiz2UploadCount, 1);

  // 5. Expire Buffer's 7-day receipt -> automatically re-relays from postiz-default!
  receiptRows.get(keyOf("image", "media-1", "buffer-default")).expires_at = "2020-01-01 00:00:00.000";
  const bufRefreshed = await mediaRelay.ensureMediaOnEngine({
    ownerUserId: "owner-1", mediaKind: "image", mediaId: "media-1", targetEngineId: "buffer-default"
  });
  assert.equal(bufRefreshed.id, "buf-asset-2");
  assert.equal(bufferUploadCount, 2);

  receiptRows.delete(keyOf("image", "media-1", "buffer-default"));
  const execute = db.execute;
  db.execute = async (sql, params) => {
    if (sql.includes("INSERT INTO media_engine_uploads")) throw new Error("Receipt write failed");
    return execute(sql, params);
  };
  const transfer = { ownerUserId: "owner-1", mediaKind: "image", mediaId: "media-1", targetEngineId: "buffer-default" };
  await assert.rejects(mediaRelay.ensureMediaOnEngine(transfer), /Receipt write failed/);
  db.execute = async () => { throw new Error("Receipt read failed"); };
  await assert.rejects(mediaRelay.ensureMediaOnEngine(transfer), /Receipt read failed/);
});

test("reapplying the media backfill preserves non-Postiz receipts", () => {
  const migration = readFileSync(new URL("../deploy/mysql/migrations/2026-12-15-multi-publishing-engines.sql", import.meta.url), "utf8");
  const inserts = migration.match(/INSERT IGNORE INTO media_engine_uploads[^;]+;/g);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE media_engine_uploads (media_kind, media_id, engine_id, owner_user_id, external_media_id, external_url, expires_at, created_at, PRIMARY KEY (media_kind, media_id, engine_id))`);
    for (const kind of ["image", "video"]) {
      db.exec(`CREATE TABLE ${kind}_uploads (id, owner_user_id, postiz_media_id, postiz_path, created_at);
        INSERT INTO ${kind}_uploads VALUES ('old','owner','old-id','old-url',1), ('new','owner','new-id','new-url',2);
        INSERT INTO media_engine_uploads VALUES ('${kind}','new','buffer-default','owner','new-id','new-url',3,2)`);
    }
    for (let pass = 0; pass < 2; pass++) {
      for (const sql of inserts) db.exec(sql.replace("INSERT IGNORE", "INSERT OR IGNORE"));
    }
    assert.deepEqual(db.prepare("SELECT media_id, engine_id FROM media_engine_uploads ORDER BY media_id").all()
      .map(row => [row.media_id, row.engine_id]), [["new", "buffer-default"], ["new", "buffer-default"], ["old", "postiz-default"], ["old", "postiz-default"]]);
  } finally { db.close(); }
});

test("image retries reuse request IDs only for the same engine set", async () => {
  const payloads = [];
  const client = loadTsModule("../src/lib/image-upload-client.ts", {
    "./image-upload": { prepareUploadedImage: async () => ({ dataUrl: "data:image/png;base64,AA==", name: "sample.png" }) }
  }, scriptsDir);
  globalThis.fetch = async (_, init) => {
    payloads.push(JSON.parse(init.body));
    return Response.json({ image: { id: "11111111-1111-4111-8111-111111111111", name: "sample.png", bytes: 1, width: 1, height: 1 } });
  };
  const file = new File(["x"], "sample.png");
  for (const engines of [["a", "b"], ["b", "a"], ["b"]]) {
    await client.uploadImage(file, new AbortController().signal, engines);
  }
  assert.equal(payloads[0].requestId, payloads[1].requestId);
  assert.notEqual(payloads[0].requestId, payloads[2].requestId);
});

test("status lookups isolate identical external IDs and never guess an engine after a database error", async () => {
  const calls = [];
  const rows = ["postiz-default", "buffer-default"].map(engine_id => ({ engine_id, external_id: "shared" }));
  const db = { execute: async () => [rows] };
  const route = loadTsModule("../src/app/api/social/post-status/route.ts", {
    "@/lib/auth": { currentUser: async () => ({ user: { id: "owner", role: "member" } }) },
    "@/lib/project-db": { database: () => db, databaseConfigured: () => true },
    "@/lib/postiz": { fetchPostizPostStatus: async () => { calls.push("postiz-default"); return new Map([["shared", "PUBLISHED"]]); } },
    "@/lib/publishing-engines/registry": { getPublishingEngine: id => ({ fetchPostDetails: async () => {
      calls.push(id);
      return { details: new Map([["shared", { state: "ERROR" }]]) };
    } }) }
  }, scriptsDir);
  const lookup = async (query = "") => (await route.GET(new Request(`https://example.test/?postIds=shared${query}`))).json();
  assert.deepEqual(await lookup(), { statuses: { shared: null } });
  assert.deepEqual(calls, []);
  assert.equal((await lookup("&engineId=postiz-default")).statuses.shared, "PUBLISHED");
  assert.equal((await lookup("&engineId=buffer-default")).statuses.shared, "ERROR");
  db.execute = async () => { throw new Error("Lookup failed"); };
  assert.deepEqual(await lookup(), { statuses: { shared: null } });
  assert.deepEqual(calls, ["postiz-default", "buffer-default"]);
});

test("processSocialNotifications polls per-engine independently, isolates Postiz outage from Buffer, and applies 10-minute Buffer draft backoff", async () => {
  const nowIso = "2026-12-15 06:00:00.000";
  const trackingRows = new Map([
    ["audit-p1", {
      publish_audit_id: "audit-p1", engine_id: "postiz-default", audit_engine_id: "postiz-default",
      postiz_post_id: "p1-post-1", state: "DRAFT", review_status: "pending", save_action: null,
      rejected_detected_at: null, release_url: null, postiz_publish_date: null, confirmed_at: null,
      submitted_at: "2026-12-15 05:00:00.000", next_check_at: "2026-12-15 05:59:00.000",
      last_checked_at: null, check_attempts: 0, last_error: null,
      notify_published: 1, notify_rejected: 0, notify_publish_failed: 0, config_version: 1,
      project_id: null, asset_id: "post-1", platform: "facebook", integration_id: "fb-1",
      account_name: "Brand FB", scheduled_at: null, published_by: "u1", published_by_name: "Alice", content_preview: "Hello"
    }],
    ["audit-buf-pub", {
      publish_audit_id: "audit-buf-pub", engine_id: "buffer-default", audit_engine_id: "buffer-default",
      postiz_post_id: "buf-post-pub", state: "QUEUE", review_status: "unknown", save_action: null,
      rejected_detected_at: null, release_url: null, postiz_publish_date: null, confirmed_at: null,
      submitted_at: "2026-12-15 05:00:00.000", next_check_at: "2026-12-15 05:59:00.000",
      last_checked_at: null, check_attempts: 0, last_error: null,
      notify_published: 1, notify_rejected: 0, notify_publish_failed: 0, config_version: 1,
      project_id: null, asset_id: "post-1", platform: "threads", integration_id: "buffer-default__ch_th",
      account_name: "Brand Threads", scheduled_at: null, published_by: "u1", published_by_name: "Alice", content_preview: "Hello"
    }],
    ["audit-buf-draft", {
      publish_audit_id: "audit-buf-draft", engine_id: "buffer-default", audit_engine_id: "buffer-default",
      postiz_post_id: "buf-post-draft", state: "DRAFT", review_status: "pending", save_action: null,
      rejected_detected_at: null, release_url: null, postiz_publish_date: null, confirmed_at: null,
      submitted_at: "2026-12-15 05:00:00.000", next_check_at: "2026-12-15 05:59:00.000",
      last_checked_at: null, check_attempts: 0, last_error: null,
      notify_published: 1, notify_rejected: 0, notify_publish_failed: 0, config_version: 1,
      project_id: null, asset_id: "post-2", platform: "threads", integration_id: "buffer-default__ch_th",
      account_name: "Brand Threads", scheduled_at: null, published_by: "u1", published_by_name: "Alice", content_preview: "Draft"
    }]
  ]);
  const outbox = new Map();
  const sentMessages = [];

  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://api.buffer.example") {
      return Response.json({
        data: {
          posts: {
            edges: [
              { node: { id: "buf-post-pub", status: "sent", schedulingType: "automatic", externalLink: "https://threads.net/@brand/post/77", sentAt: "2026-12-15T05:58:00.000Z" } },
              { node: { id: "buf-post-draft", status: "draft", schedulingType: "automatic" } }
            ]
          }
        }
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const execute = async (sql, params = []) => {
    const text = sql.replace(/\s+/g, " ").trim();
    if (text.startsWith("SELECT DATABASE()")) return [[{ database_name: "polaris_test" }]];
    if (text.startsWith("SELECT GET_LOCK")) return [[{ acquired: 1 }]];
    if (text.startsWith("SELECT RELEASE_LOCK")) return [[{ released: 1 }]];
    if (text.startsWith("UPDATE social_post_tracking AS tracking")) return [{ affectedRows: 0 }];
    if (text.startsWith("SELECT tracking.*")) return [[...trackingRows.values()]];
    if (text.startsWith("SELECT external_account_id FROM social_accounts")) return [[{ external_account_id: "ch_th" }]];
    if (text.startsWith("SELECT * FROM social_post_tracking WHERE publish_audit_id=?")) {
      return [[trackingRows.get(params[0])].filter(Boolean)];
    }
    if (text.startsWith("UPDATE social_post_tracking SET state='PUBLISHED'")) {
      const row = trackingRows.get(params[6]);
      row.state = "PUBLISHED";
      row.release_url = params[0];
      row.confirmed_at = params[2];
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith("UPDATE social_post_tracking SET state=?, save_action=?")) {
      const row = trackingRows.get(params[8]);
      row.state = params[0];
      row.next_check_at = params[5];
      row.last_checked_at = params[6];
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith("UPDATE social_post_tracking SET state=?, next_check_at=?")) {
      const row = trackingRows.get(params[4]);
      row.last_error = params[3];
      row.next_check_at = params[1];
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith("UPDATE social_post_tracking SET last_error_kind=")) return [{ affectedRows: 1 }];
    if (text.startsWith("INSERT INTO social_notification_outbox")) {
      const [id, auditId, eventType, eventTime, nextAttemptAt, configVersion, payload] = params;
      outbox.set(id, { id, publish_audit_id: auditId, event_type: eventType, event_time: eventTime, next_attempt_at: nextAttemptAt, config_version: configVersion, payload, status: "pending", attempts: 0 });
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith("UPDATE social_notification_outbox SET status=IF")) return [{ affectedRows: 0 }];
    if (text.startsWith("SELECT notification.* FROM social_notification_outbox")) {
      const pending = [...outbox.values()].find((item) => item.status === "pending");
      return [pending ? [pending] : []];
    }
    if (text.startsWith("UPDATE social_notification_outbox SET status='sending'")) {
      const item = outbox.get(params[2]);
      item.status = "sending"; item.lease_token = params[0]; item.attempts += 1;
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith("UPDATE social_notification_outbox SET lease_expires_at=?")) return [{ affectedRows: 1 }];
    if (text.startsWith("UPDATE social_notification_outbox SET status=?, sent_at=?")) {
      const item = outbox.get(params[4]);
      item.status = params[0];
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith("UPDATE workspace_feishu_config")) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected SQL: ${text}`);
  };
  const db = {
    execute,
    async getConnection() {
      return { execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {}, destroy() {} };
    }
  };

  const notifications = loadTsModule("../src/lib/social-notifications.ts", {
    "@/lib/project-db": { database: () => db },
    "@/lib/postiz": {
      getPostizUiUrl: () => "https://postiz1.example.test",
      fetchPostizPostDetails: async () => { throw new Error("Postiz #1 down"); }
    },
    "@/lib/feishu": {
      readFeishuConfig: async () => ({ enabled: true, version: 1, notifyDrafts: true, notifyPublished: true, notifyRejected: false, notifyPublishFailed: true }),
      sendFeishuMessage: async (_config, text) => { sentMessages.push(text); }
    },
    "node:timers/promises": { setTimeout: async () => {} }
  }, scriptsDir);

  const summary = await notifications.processSocialNotifications();
  assert.equal(summary.checked, 3);
  assert.equal(summary.confirmed, 1, "Buffer post confirms published even while Postiz #1 is offline");
  assert.equal(summary.sent, 1);
  assert.equal(trackingRows.get("audit-p1").last_error, "Postiz 状态查询失败，稍后重试。");
  assert.equal(trackingRows.get("audit-buf-pub").state, "PUBLISHED");
  assert.match(sentMessages[0], /发布引擎：Buffer/);
  assert.match(sentMessages[0], /https:\/\/threads\.net\/@brand\/post\/77/);

  // Buffer draft gets 10-minute adaptive backoff (~600s) instead of 60s.
  const draftChecked = Date.parse(`${trackingRows.get("audit-buf-draft").last_checked_at.replace(" ", "T")}Z`);
  const draftNext = Date.parse(`${trackingRows.get("audit-buf-draft").next_check_at.replace(" ", "T")}Z`);
  assert.ok(draftNext - draftChecked >= 9.5 * 60_000, `expected >= 9.5m backoff for Buffer draft, got ${(draftNext - draftChecked) / 1000}s`);
  assert.ok(nowIso.length > 0);
});
