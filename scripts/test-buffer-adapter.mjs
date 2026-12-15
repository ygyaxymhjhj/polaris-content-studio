// Isolated BufferAdapter test: synthetic GraphQL/tus HTTP server mock, real sharp image validation, no live network.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, beforeEach, test } from "node:test";
import sharp from "sharp";
import { loadTsModule } from "./_ts-loader.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const engineTypes = loadTsModule("../src/lib/publishing-engines/types.ts", {}, scriptsDir);
const { PublishingEngineError } = engineTypes;
const { BufferAdapter } = loadTsModule("../src/lib/publishing-engines/buffer-adapter.ts", { "./types": engineTypes }, scriptsDir);

const originalFetch = globalThis.fetch;
const tempDir = await mkdtemp("/tmp/polaris-buffer-test-");
after(async () => {
  globalThis.fetch = originalFetch;
  await rm(tempDir, { recursive: true, force: true });
});

let requests = [];
let handler = async () => Response.json({ data: {} });

beforeEach(() => {
  requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init.headers || {});
    let textBody = "";
    let byteLength = 0;
    if (typeof init.body === "string") {
      textBody = init.body;
      byteLength = Buffer.byteLength(init.body);
    } else if (init.body instanceof Uint8Array) {
      byteLength = init.body.byteLength;
    } else if (init.body instanceof Blob) {
      byteLength = init.body.size;
    }
    const record = { url, method: init.method || "GET", headers, textBody, byteLength };
    requests.push(record);
    return handler(record);
  };
});

function createAdapter(overrides = {}) {
  return new BufferAdapter({
    id: "buffer-default",
    type: "buffer",
    label: "Buffer",
    apiKey: "buf_test_secret_token",
    organizationId: "org_123",
    apiUrl: "https://api.buffer.example",
    uploadUrl: "https://uploads.buffer.example",
    uiUrl: "https://publish.buffer.example",
    ...overrides
  });
}

test("listChannels normalizes supported platforms, filters unsupported services, and marks reminder/locked channels", async () => {
  handler = async (req) => {
    assert.equal(req.headers.get("authorization"), "Bearer buf_test_secret_token");
    const body = JSON.parse(req.textBody);
    assert.equal(body.variables.organizationId, "org_123");
    return Response.json({
      data: {
        channels: [
          { id: "ch_tw", name: "@acme", displayName: "Acme X", service: "twitter", serviceId: "tw_99", type: "profile", isDisconnected: false, isLocked: false },
          { id: "ch_ig_personal", name: "acme_ig", displayName: "Acme IG Personal", service: "instagram", serviceId: "ig_1", type: "profile", isDisconnected: false, isLocked: false },
          { id: "ch_ig_biz", name: "acme_biz", displayName: "Acme IG Biz", service: "instagram", serviceId: "ig_2", type: "business", isDisconnected: false, isLocked: false },
          { id: "ch_fb_group", name: "Acme Group", displayName: "Acme FB Group", service: "facebook", serviceId: "fb_g", type: "group", isDisconnected: false, isLocked: false },
          { id: "ch_locked", name: "Locked YT", displayName: "Locked YT", service: "youtube", serviceId: "yt_1", type: "channel", isDisconnected: false, isLocked: true },
          { id: "ch_unsupported", name: "Acme Bluesky", service: "bluesky", serviceId: "bsky_1", type: "profile", isDisconnected: false, isLocked: false }
        ]
      }
    });
  };

  const adapter = createAdapter();
  const result = await adapter.listChannels();
  assert.equal(result.error, undefined);
  assert.equal(result.accounts.length, 5);

  const byId = new Map(result.accounts.map((ch) => [ch.externalId, ch]));
  assert.equal(byId.get("ch_tw").platform, "x");
  assert.equal(byId.get("ch_tw").rawProvider, "twitter");
  assert.equal(byId.get("ch_tw").nativeAccountId, "tw_99");
  assert.equal(byId.get("ch_tw").requiresReminder, false);

  assert.equal(byId.get("ch_ig_personal").platform, "instagram");
  assert.equal(byId.get("ch_ig_personal").requiresReminder, true);

  assert.equal(byId.get("ch_ig_biz").requiresReminder, false);
  assert.equal(byId.get("ch_fb_group").requiresReminder, true);

  assert.equal(byId.get("ch_locked").disabled, true);
  assert.match(byId.get("ch_locked").disabledReason, /locked/i);
  assert.equal(byId.has("ch_unsupported"), false);
});

test("organizationId auto-discovers when a single Buffer org exists and fails clearly on multiple orgs", async () => {
  handler = async (req) => {
    const body = JSON.parse(req.textBody);
    if (body.query.includes("organizations")) {
      return Response.json({ data: { account: { organizations: [{ id: "auto_org_1" }] } } });
    }
    assert.equal(body.variables.organizationId, "auto_org_1");
    return Response.json({ data: { channels: [] } });
  };
  const singleOrgAdapter = createAdapter({ organizationId: undefined });
  const first = await singleOrgAdapter.listChannels();
  assert.equal(first.error, undefined);
  assert.equal(requests.length, 2);
  // Cached organizationId avoids a second account query.
  await singleOrgAdapter.listChannels();
  assert.equal(requests.length, 3);

  handler = async () => Response.json({ data: { account: { organizations: [{ id: "org_a" }, { id: "org_b" }] } } });
  const multiOrgAdapter = createAdapter({ organizationId: undefined });
  const multiResult = await multiOrgAdapter.listChannels();
  assert.match(multiResult.error, /BUFFER_ORGANIZATION_ID/);
});

test("uploadImage sends tus 1.0.0 headers, enforces trusted origins, and returns 7-day expiry", async () => {
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#224466" } }).png().toBuffer();
  handler = async (req) => {
    assert.equal(req.url, "https://uploads.buffer.example/uploads");
    assert.equal(req.headers.get("tus-resumable"), "1.0.0");
    assert.equal(req.headers.get("content-type"), "application/offset+octet-stream");
    assert.equal(Number(req.headers.get("upload-length")), png.byteLength);
    const meta = req.headers.get("upload-metadata");
    assert.ok(meta.includes(`organizationId ${Buffer.from("org_123").toString("base64")}`));
    return Response.json({
      id: "68a1f2c3d4e5f60718293a4b",
      type: "image",
      status: "ready",
      source: "https://buffer-media-uploads.s3.amazonaws.com/org_123/68a1f2c3d4e5f60718293a4b"
    }, { status: 201 });
  };
  const adapter = createAdapter();
  const receipt = await adapter.uploadImageBuffer(png, "image/png", "hero.png");
  assert.ok(receipt);
  assert.equal(receipt.externalMediaId, "68a1f2c3d4e5f60718293a4b");
  assert.equal(receipt.externalUrl, "https://buffer-media-uploads.s3.amazonaws.com/org_123/68a1f2c3d4e5f60718293a4b");
  assert.ok(receipt.expiresAt && Date.parse(receipt.expiresAt) > Date.now() + 6 * 86_400_000);

  // Untrusted origin is rejected.
  assert.throws(() => adapter.getTrustedMediaUrl("https://evil.example/a.jpg"), /untrusted media URL/i);
});

test("uploadVideoFile uploads MP4 via tus 1.0.0 single-shot request", async () => {
  const videoPath = join(tempDir, "clip.mp4");
  await writeFile(videoPath, Buffer.alloc(1024, 1));
  handler = async (req) => {
    assert.equal(req.url, "https://uploads.buffer.example/uploads");
    assert.equal(req.headers.get("tus-resumable"), "1.0.0");
    assert.equal(req.headers.get("upload-length"), "1024");
    return Response.json({
      id: "buf_vid_1",
      type: "video",
      status: "ready",
      source: "https://buffer-media-uploads.s3.amazonaws.com/org_123/buf_vid_1"
    }, { status: 201 });
  };
  const adapter = createAdapter();
  const receipt = await adapter.uploadVideoFile(videoPath);
  assert.equal(receipt.externalMediaId, "buf_vid_1");
});

test("createStrictDraft maps draft/schedule/now, notification scheduling, YouTube category, and uncertain transport failures", async () => {
  let lastInput = null;
  handler = async (req) => {
    const body = JSON.parse(req.textBody);
    lastInput = body.variables.input;
    return Response.json({
      data: {
        createPost: {
          post: { id: "buf_post_1", status: "draft" }
        }
      }
    });
  };

  const adapter = createAdapter({ youtubeDefaultCategoryId: "28" });
  const futureIso = new Date(Date.now() + 3_600_000).toISOString();

  // 1. Draft on Threads
  const draftRes = await adapter.createStrictDraft({
    externalAccountId: "ch_threads",
    platform: "threads",
    content: "Same copy across engines",
    uploadedImages: [{ id: "img_1", path: "https://buffer-media-uploads.s3.amazonaws.com/org_123/img_1" }],
    publishMode: "draft"
  });
  assert.equal(draftRes.success, true);
  assert.equal(draftRes.postId, "buf_post_1");
  assert.equal(lastInput.saveToDraft, true);
  assert.equal(lastInput.mode, "addToQueue");
  assert.equal(lastInput.schedulingType, "automatic");
  assert.deepEqual(lastInput.assets, [{ image: { id: "img_1" } }]);

  // 2. Scheduled YouTube post with explicit categoryId
  const ytRes = await adapter.createStrictDraft({
    externalAccountId: "ch_yt",
    platform: "youtube",
    title: "Market Brief",
    content: "Full breakdown",
    uploadedMedia: { id: "vid_1", path: "https://buffer-media-uploads.s3.amazonaws.com/org_123/vid_1" },
    youtubeCategoryId: "25",
    publishMode: "schedule",
    scheduledAt: futureIso
  });
  assert.equal(ytRes.success, true);
  assert.equal(lastInput.mode, "customScheduled");
  assert.equal(lastInput.dueAt, futureIso);
  assert.deepEqual(lastInput.assets, [{ video: { id: "vid_1" } }]);
  assert.equal(lastInput.metadata.youtube.categoryId, "25");
  assert.equal(lastInput.metadata.youtube.title, "Market Brief");
  assert.equal(lastInput.metadata.youtube.type, "regularVideo");

  // 3. Instagram personal profile forces notification scheduling + shareNow
  const igRes = await adapter.createStrictDraft({
    externalAccountId: "ch_ig_p",
    platform: "instagram",
    channelType: "profile",
    requiresReminder: true,
    content: "IG caption",
    uploadedImages: [{ id: "img_2", path: "https://buffer-media-uploads.s3.amazonaws.com/org_123/img_2" }],
    publishMode: "now"
  });
  assert.equal(igRes.success, true);
  assert.equal(lastInput.schedulingType, "notification");
  assert.equal(lastInput.mode, "shareNow");
  assert.equal(lastInput.metadata.instagram.type, "post");
  assert.equal(lastInput.metadata.instagram.shouldShareToFeed, true);

  // 4. MutationError returns definite failure (uncertain falsy)
  handler = async () => Response.json({ data: { createPost: { message: "Daily posting limit reached." } } });
  const refused = await adapter.createStrictDraft({
    externalAccountId: "ch_threads",
    platform: "threads",
    content: "Blocked post",
    publishMode: "draft"
  });
  assert.equal(refused.success, false);
  assert.equal(refused.uncertain, undefined);
  assert.match(refused.error, /Daily posting limit/);

  // 5. Transport failure marks uncertain: true
  handler = async () => { throw new Error("socket hang up"); };
  const uncertain = await adapter.createStrictDraft({
    externalAccountId: "ch_threads",
    platform: "threads",
    content: "Interrupted post",
    publishMode: "draft"
  });
  assert.equal(uncertain.success, false);
  assert.equal(uncertain.uncertain, true);
});

test("fetchPostDetails maps Buffer statuses, handles notificationStatus, falls back via aliases, and parses HTTP 429 Retry-After", async () => {
  handler = async (req) => {
    const body = JSON.parse(req.textBody);
    if (body.query.includes("GetPostsForChannels")) {
      return Response.json({
        data: {
          posts: {
            edges: [
              { node: { id: "p_sent", status: "sent", schedulingType: "automatic", externalLink: "https://threads.net/@acme/post/1", sentAt: "2026-12-15T05:00:00.000Z" } },
              { node: { id: "p_notif_pending", status: "sent", schedulingType: "notification", notificationStatus: "notified" } },
              { node: { id: "p_notif_done", status: "sent", schedulingType: "notification", notificationStatus: "markedAsPublished", externalLink: "https://instagram.com/p/abc" } },
              { node: { id: "p_err", status: "error", error: { message: "Access token expired; reconnect channel" } } }
            ]
          }
        }
      });
    }
    if (body.query.includes("GetPostsByIds")) {
      assert.equal(body.variables.id0, "p_older");
      return Response.json({
        data: {
          p0: { id: "p_older", status: "needs_approval", schedulingType: "automatic" }
        }
      });
    }
    throw new Error(`Unexpected query: ${body.query}`);
  };

  const adapter = createAdapter();
  const { details } = await adapter.fetchPostDetails(
    ["p_sent", "p_notif_pending", "p_notif_done", "p_err", "p_older"],
    { startDate: new Date(Date.now() - 86_400_000), endDate: new Date() },
    { externalAccountIds: ["ch_threads"] }
  );
  assert.equal(details.get("p_sent").state, "PUBLISHED");
  assert.equal(details.get("p_sent").releaseUrl, "https://threads.net/@acme/post/1");
  assert.equal(details.get("p_notif_pending").state, "QUEUE");
  assert.equal(details.get("p_notif_done").state, "PUBLISHED");
  assert.equal(details.get("p_err").state, "ERROR");
  assert.match(details.get("p_err").error, /reconnect/i);
  assert.equal(details.get("p_older").state, "DRAFT");

  // 429 rate limit preserves Retry-After
  handler = async () => new Response("rate limited", { status: 429, headers: { "Retry-After": "180" } });
  await assert.rejects(
    () => adapter.fetchPostDetails(["p_sent"], { startDate: new Date(0), endDate: new Date() }),
    (error) => error instanceof PublishingEngineError && error.status === 429 && error.retryAfterSeconds === 180
  );
});
