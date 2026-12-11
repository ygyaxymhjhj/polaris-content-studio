// Unit and route regression tests for GET /api/external/social-posts (mocked Meta Graph API, no network).
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import typescript from "typescript";

const nativeRequire = createRequire(import.meta.url);
const { NextResponse } = nativeRequire("next/server");

function compileModule(relPath, deps) {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const { outputText } = typescript.transpileModule(source, {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 }
  });
  const mod = { exports: {} };
  const localRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(deps, specifier)) return deps[specifier];
    return nativeRequire(specifier);
  };
  new Function("require", "module", "exports", outputText)(localRequire, mod, mod.exports);
  return mod.exports;
}

function loadStack(options = {}) {
  const types = compileModule("../src/lib/social-analytics/types.ts", {});
  const cache = compileModule("../src/lib/social-analytics/cache.ts", {});
  const metaGraph = compileModule("../src/lib/social-analytics/providers/meta-graph.ts", {
    "../types": types
  });
  const pgDep = options.mockPg || nativeRequire("pg");
  const postizThreadsDb = compileModule("../src/lib/social-analytics/providers/postiz-threads-db.ts", {
    pg: pgDep,
    "../types": types,
    "./meta-graph": metaGraph
  });
  const facebook = compileModule("../src/lib/social-analytics/providers/facebook.ts", {
    "../cache": cache,
    "../types": types,
    "./meta-graph": metaGraph
  });
  const instagram = compileModule("../src/lib/social-analytics/providers/instagram.ts", {
    "../cache": cache,
    "../types": types,
    "./meta-graph": metaGraph
  });
  const threads = compileModule("../src/lib/social-analytics/providers/threads.ts", {
    "../cache": cache,
    "../types": types,
    "./meta-graph": metaGraph,
    "./postiz-threads-db": postizThreadsDb
  });
  const linkedin = compileModule("../src/lib/social-analytics/providers/linkedin.ts", {
    "../cache": cache,
    "../types": types,
    "./meta-graph": metaGraph,
    "./postiz-threads-db": postizThreadsDb
  });
  const x = compileModule("../src/lib/social-analytics/providers/x.ts", {
    "../cache": cache,
    "../types": types,
    "./meta-graph": metaGraph,
    "./postiz-threads-db": postizThreadsDb
  });
  const youtube = compileModule("../src/lib/social-analytics/providers/youtube.ts", {
    "../cache": cache,
    "../types": types,
    "./meta-graph": metaGraph,
    "./postiz-threads-db": postizThreadsDb
  });
  const analytics = compileModule("../src/lib/social-analytics/index.ts", {
    "./cache": cache,
    "./providers/facebook": facebook,
    "./providers/instagram": instagram,
    "./providers/threads": threads,
    "./providers/linkedin": linkedin,
    "./providers/x": x,
    "./providers/youtube": youtube,
    "./types": types
  });
  const http = compileModule("../src/lib/social-analytics/http.ts", {
    "next/server": { NextResponse }
  });
  const route = compileModule("../src/app/api/external/social-posts/route.ts", {
    "next/server": { NextResponse },
    "@/lib/social-analytics": analytics,
    "@/lib/social-analytics/http": http
  });
  const accountsRoute = compileModule("../src/app/api/external/social-accounts/route.ts", {
    "next/server": { NextResponse },
    "@/lib/social-analytics": analytics,
    "@/lib/social-analytics/http": http
  });
  return { analytics, route, accountsRoute, xProvider: x };
}

function jsonHttpResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function withEnv(t, overrides) {
  const keys = [
    "SOCIAL_ANALYTICS_API_TOKEN",
    "META_SYSTEM_USER_TOKEN",
    "META_GRAPH_API_VERSION",
    "THREADS_ACCESS_TOKENS",
    "THREADS_ACCESS_TOKEN",
    "THREADS_GRAPH_API_VERSION",
    "POSTIZ_DATABASE_URL",
    "POSTIZ_DATABASE_SSL",
    "POSTIZ_ORGANIZATION_ID",
    "POSTIZ_ENCRYPTION_KEY",
    "LINKEDIN_API_VERSION",
    "X_API_KEY",
    "X_API_SECRET",
    "YOUTUBE_CLIENT_ID",
    "YOUTUBE_CLIENT_SECRET"
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  t.after(() => {
    delete globalThis.polarisPostizThreadsPool;
    for (const [key, val] of previous.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });
}

function withMockFetch(t, handler) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

const VALID_API_TOKEN = "a".repeat(64);
const SYSTEM_TOKEN = "EAAG_TEST_SYSTEM_USER_TOKEN_SECRET_VALUE";

test("authentication rejects missing configuration, missing header, and wrong token", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();

  withEnv(t, { SOCIAL_ANALYTICS_API_TOKEN: undefined, META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN });
  const unconfigured = await route.GET(new Request("https://polaris.test/api/external/social-posts"));
  assert.equal(unconfigured.status, 503);

  process.env.SOCIAL_ANALYTICS_API_TOKEN = VALID_API_TOKEN;
  const noHeader = await route.GET(new Request("https://polaris.test/api/external/social-posts"));
  assert.equal(noHeader.status, 401);

  const wrongHeader = await route.GET(
    new Request("https://polaris.test/api/external/social-posts", {
      headers: { Authorization: `Bearer ${"b".repeat(64)}` }
    })
  );
  assert.equal(wrongHeader.status, 401);
  assert.equal(wrongHeader.headers.get("cache-control"), "no-store");
});

test("query parameter validation catches invalid platform, accountId, dates, limit, cursor, refresh", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, { SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN, META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN });

  const authHeaders = { Authorization: `Bearer ${VALID_API_TOKEN}` };
  const badUrls = [
    "https://polaris.test/api/external/social-posts?platform=tiktok",
    "https://polaris.test/api/external/social-posts?accountId=",
    "https://polaris.test/api/external/social-posts?accountId=not-numeric",
    "https://polaris.test/api/external/social-posts?cursor=abc123",
    "https://polaris.test/api/external/social-posts?limit=0",
    "https://polaris.test/api/external/social-posts?limit=101",
    "https://polaris.test/api/external/social-posts?since=2026-02-30",
    "https://polaris.test/api/external/social-posts?since=2026-12-10&until=2026-12-01",
    "https://polaris.test/api/external/social-posts?since=2025-01-01&until=2026-12-09",
    "https://polaris.test/api/external/social-posts?refresh=maybe"
  ];

  for (const url of badUrls) {
    const res = await route.GET(new Request(url, { headers: authHeaders }));
    assert.equal(res.status, 400, `Expected 400 for ${url}, got ${res.status}`);
  }
});

test("single account fetch maps posts, Batch views, video_insights fallback, pagination, and cache", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN,
    META_GRAPH_API_VERSION: "v25.0"
  });

  const calls = [];
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, method: init?.method || "GET", headers: init?.headers, body: init?.body });

    // Token must only ever travel in Authorization header, never as an access_token query param.
    assert.equal(new URL(url).searchParams.has("access_token"), false, `access_token query param must not appear in URL: ${url}`);
    assert.equal(url.includes(SYSTEM_TOKEN), false, `System token must not appear in URL: ${url}`);
    assert.equal(url.includes("PAGE_TOKEN_"), false, `Page token must not appear in URL: ${url}`);

    if (url.includes("/v25.0/me/accounts")) {
      assert.equal(init.headers.Authorization, `Bearer ${SYSTEM_TOKEN}`);
      return jsonHttpResponse({
        data: [
          { id: "10001", name: "Polaris Main Page", access_token: "PAGE_TOKEN_10001" },
          { id: "10002", name: "Polaris Second Page", access_token: "PAGE_TOKEN_10002" }
        ]
      });
    }

    if (url.includes("/v25.0/10001/posts")) {
      assert.equal(init.headers.Authorization, "Bearer PAGE_TOKEN_10001");
      return jsonHttpResponse({
        data: [
          {
            id: "10001_501",
            permalink_url: "https://www.facebook.com/10001/posts/501",
            created_time: "2026-12-08T08:30:00+0000",
            shares: { count: 28 },
            comments: { summary: { total_count: 45 } },
            reactions: { summary: { total_count: 312 } }
          },
          {
            id: "10001_502",
            permalink_url: "https://www.facebook.com/10001/posts/502",
            created_time: "2026-12-07T12:00:00+0000",
            // shares omitted by Meta when zero
            comments: { summary: { total_count: 3 } },
            reactions: { summary: { total_count: 19 } },
            attachments: {
              data: [{ media_type: "video", target: { id: "99002" } }]
            }
          },
          {
            id: "10001_503",
            permalink_url: "https://www.facebook.com/10001/posts/503",
            created_time: "2026-12-06T00:00:00+0000",
            comments: { summary: { total_count: 0 } },
            reactions: { summary: { total_count: 0 } }
          }
        ],
        paging: {
          cursors: { after: "NEXT_CURSOR_XYZ" },
          next: "https://graph.facebook.com/v25.0/10001/posts?after=NEXT_CURSOR_XYZ"
        }
      });
    }

    if (url === "https://graph.facebook.com/v25.0/" && init?.method === "POST") {
      assert.equal(init.headers.Authorization, "Bearer PAGE_TOKEN_10001");
      const params = new URLSearchParams(init.body);
      const batch = JSON.parse(params.get("batch"));

      if (batch[0].relative_url.includes("/insights?")) {
        assert.equal(batch.length, 3);
        return jsonHttpResponse([
          {
            code: 200,
            body: JSON.stringify({
              data: [{ name: "post_media_view", values: [{ value: 18420 }] }]
            })
          },
          {
            // Video feed post without post_media_view triggers video_insights fallback
            code: 200,
            body: JSON.stringify({ data: [] })
          },
          {
            // Single-post insights error degrades gracefully to views: null
            code: 400,
            body: JSON.stringify({ error: { code: 100, message: "No insights" } })
          }
        ]);
      }

      if (batch[0].relative_url.includes("/video_insights?")) {
        assert.equal(batch.length, 1);
        assert.match(batch[0].relative_url, /^99002\/video_insights\?/);
        return jsonHttpResponse([
          {
            code: 200,
            body: JSON.stringify({
              data: [
                { name: "total_video_views", values: [{ value: 4200 }] },
                { name: "fb_reels_total_plays", values: [{ value: 6500 }] }
              ]
            })
          }
        ]);
      }
    }

    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const reqUrl = "https://polaris.test/api/external/social-posts?platform=facebook&accountId=10001&since=2026-12-01&until=2026-12-09&limit=10";
  const res1 = await route.GET(new Request(reqUrl, { headers: { Authorization: `Bearer ${VALID_API_TOKEN}` } }));
  assert.equal(res1.status, 200);
  const body1 = await res1.json();

  assert.equal(body1.platform, "facebook");
  assert.equal(body1.cached, false);
  assert.equal(body1.accounts.length, 1);
  assert.equal(body1.accounts[0].accountId, "10001");
  assert.equal(body1.accounts[0].accountName, "Polaris Main Page");
  assert.deepEqual(body1.accounts[0].pagination, { nextCursor: "NEXT_CURSOR_XYZ", hasMore: true });
  assert.deepEqual(body1.accounts[0].posts, [
    {
      postId: "10001_501",
      url: "https://www.facebook.com/10001/posts/501",
      publishedAt: "2026-12-08T08:30:00.000Z",
      metrics: { views: 18420, likes: 312, comments: 45, shares: 28 }
    },
    {
      postId: "10001_502",
      url: "https://www.facebook.com/10001/posts/502",
      publishedAt: "2026-12-07T12:00:00.000Z",
      metrics: { views: 6500, likes: 19, comments: 3, shares: 0 }
    },
    {
      postId: "10001_503",
      url: "https://www.facebook.com/10001/posts/503",
      publishedAt: "2026-12-06T00:00:00.000Z",
      metrics: { views: null, likes: 0, comments: 0, shares: 0 }
    }
  ]);

  const callCountAfterFirst = calls.length;
  assert.equal(callCountAfterFirst, 4); // me/accounts + posts + post insights batch + video insights fallback batch

  // Second identical call should hit the 5-minute cache without hitting Meta again.
  const res2 = await route.GET(new Request(reqUrl, { headers: { Authorization: `Bearer ${VALID_API_TOKEN}` } }));
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.cached, true);
  assert.equal(calls.length, callCountAfterFirst);

  // refresh=true bypasses cache and fetches fresh data.
  const res3 = await route.GET(new Request(`${reqUrl}&refresh=true`, { headers: { Authorization: `Bearer ${VALID_API_TOKEN}` } }));
  assert.equal(res3.status, 200);
  const body3 = await res3.json();
  assert.equal(body3.cached, false);
  assert.ok(calls.length > callCountAfterFirst);
});

test("multi-account fetch isolates per-page errors and does not leak secrets", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN
  });

  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/me/accounts")) {
      return jsonHttpResponse({
        data: [
          { id: "20001", name: "Healthy Page", access_token: "SECRET_PAGE_TOKEN_20001" },
          { id: "20002", name: "Restricted Page", access_token: "SECRET_PAGE_TOKEN_20002" }
        ]
      });
    }
    if (url.includes("/20001/posts")) {
      return jsonHttpResponse({
        data: [
          {
            id: "20001_1",
            permalink_url: "https://www.facebook.com/20001/posts/1",
            created_time: "2026-12-08T01:00:00+0000",
            comments: { summary: { total_count: 2 } },
            reactions: { summary: { total_count: 10 } }
          }
        ]
      });
    }
    if (url.includes("/20002/posts")) {
      return jsonHttpResponse(
        { error: { code: 200, message: `Permission denied for token SECRET_PAGE_TOKEN_20002` } },
        403
      );
    }
    if (url === "https://graph.facebook.com/v25.0/" && init?.method === "POST") {
      return jsonHttpResponse([
        { code: 200, body: JSON.stringify({ data: [{ name: "post_media_view", values: [{ value: 99 }] }] }) }
      ]);
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?since=2026-12-01&until=2026-12-09", {
      headers: { Authorization: `Bearer ${VALID_API_TOKEN}` }
    })
  );
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes("SECRET_PAGE_TOKEN"), false);
  assert.equal(text.includes(SYSTEM_TOKEN), false);

  const body = JSON.parse(text);
  assert.equal(body.accounts.length, 2);
  assert.equal(body.accounts[0].accountId, "20001");
  assert.equal(body.accounts[0].posts[0].metrics.views, 99);
  assert.equal(body.accounts[0].error, undefined);

  assert.equal(body.accounts[1].accountId, "20002");
  assert.deepEqual(body.accounts[1].posts, []);
  assert.match(body.accounts[1].error, /permissions/i);
});

test("batching splits >50 posts into multiple 50-item Meta Graph Batch requests", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN
  });

  const batchSizes = [];
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/me/accounts")) {
      return jsonHttpResponse({
        data: [{ id: "30001", name: "High Volume Page", access_token: "PAGE_TOKEN_30001" }]
      });
    }
    if (url.includes("/30001/posts")) {
      return jsonHttpResponse({
        data: Array.from({ length: 65 }, (_, i) => ({
          id: `30001_${i + 1}`,
          permalink_url: `https://www.facebook.com/30001/posts/${i + 1}`,
          created_time: "2026-12-08T00:00:00+0000",
          comments: { summary: { total_count: 1 } },
          reactions: { summary: { total_count: 2 } }
        }))
      });
    }
    if (url === "https://graph.facebook.com/v25.0/" && init?.method === "POST") {
      const batch = JSON.parse(new URLSearchParams(init.body).get("batch"));
      batchSizes.push(batch.length);
      return jsonHttpResponse(
        batch.map((_, idx) => ({
          code: 200,
          body: JSON.stringify({ data: [{ name: "post_media_view", values: [{ value: 100 + idx }] }] })
        }))
      );
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?accountId=30001&since=2026-12-01&until=2026-12-09&limit=100", {
      headers: { Authorization: `Bearer ${VALID_API_TOKEN}` }
    })
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(batchSizes, [50, 15]);
  assert.equal(body.accounts[0].posts.length, 65);
  assert.equal(body.accounts[0].posts[0].metrics.views, 100);
  assert.equal(body.accounts[0].posts[64].metrics.views, 114);
});

test("unknown accountId returns 404 after reloading page directory once", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN
  });

  let accountLoads = 0;
  withMockFetch(t, async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/me/accounts")) {
      accountLoads++;
      return jsonHttpResponse({
        data: [{ id: "10001", name: "Only Page", access_token: "PAGE_TOKEN_10001" }]
      });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?accountId=99999&since=2026-12-01&until=2026-12-09", {
      headers: { Authorization: `Bearer ${VALID_API_TOKEN}` }
    })
  );
  assert.equal(res.status, 404);
  assert.equal(accountLoads, 2);
});

test("GET /api/external/social-accounts lists pages with canReadInsights, caches, and never leaks tokens", async (t) => {
  const { analytics, accountsRoute, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN
  });

  let accountsCalls = 0;
  let batchCalls = 0;
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/me/accounts")) {
      accountsCalls++;
      return jsonHttpResponse({
        data: [
          {
            id: "10001",
            name: "With Insights",
            tasks: ["CREATE_CONTENT", "ANALYZE"],
            access_token: "SUPER_SECRET_PAGE_TOKEN_1"
          },
          {
            id: "10002",
            name: "Without Insights",
            tasks: ["CREATE_CONTENT"],
            access_token: "SUPER_SECRET_PAGE_TOKEN_2"
          }
        ]
      });
    }
    if (url.includes("/10002/posts")) {
      return jsonHttpResponse({
        data: [
          {
            id: "10002_1",
            permalink_url: "https://www.facebook.com/10002/posts/1",
            created_time: "2026-12-08T00:00:00+0000",
            comments: { summary: { total_count: 2 } },
            reactions: { summary: { total_count: 5 } }
          }
        ]
      });
    }
    if (init?.method === "POST") {
      batchCalls++;
      return jsonHttpResponse([]);
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };
  const res1 = await accountsRoute.GET(new Request("https://polaris.test/api/external/social-accounts?platform=facebook", { headers }));
  assert.equal(res1.status, 200);
  const raw1 = await res1.text();
  assert.equal(raw1.includes("SUPER_SECRET_PAGE_TOKEN"), false);
  const body1 = JSON.parse(raw1);
  assert.equal(body1.cached, false);
  assert.deepEqual(body1.accounts, [
    { accountId: "10001", accountName: "With Insights", platform: "facebook", canReadInsights: true },
    { accountId: "10002", accountName: "Without Insights", platform: "facebook", canReadInsights: false }
  ]);

  // Second call hits 30-min page directory cache.
  const res2 = await accountsRoute.GET(new Request("https://polaris.test/api/external/social-accounts?platform=facebook", { headers }));
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.cached, true);
  assert.equal(accountsCalls, 1);

  // Page without ANALYZE skips insights batch and returns views: null directly.
  const postsRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?accountId=10002&since=2026-12-01&until=2026-12-09", { headers })
  );
  assert.equal(postsRes.status, 200);
  const postsBody = await postsRes.json();
  assert.equal(batchCalls, 0);
  assert.deepEqual(postsBody.accounts[0].posts[0].metrics, { views: null, likes: 5, comments: 2, shares: 0 });
});

test("transient network timeout and 503 errors automatically retry once and recover", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN
  });

  let postsAttempts = 0;
  let batchAttempts = 0;
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/me/accounts")) {
      return jsonHttpResponse({
        data: [{ id: "40001", name: "Flaky Page", tasks: ["ANALYZE"], access_token: "PAGE_TOKEN_40001" }]
      });
    }
    if (url.includes("/40001/posts")) {
      postsAttempts++;
      if (postsAttempts === 1) {
        throw new Error("ETIMEDOUT");
      }
      return jsonHttpResponse({
        data: [
          {
            id: "40001_1",
            permalink_url: "https://www.facebook.com/40001/posts/1",
            created_time: "2026-12-08T00:00:00+0000",
            comments: { summary: { total_count: 1 } },
            reactions: { summary: { total_count: 7 } }
          }
        ]
      });
    }
    if (url === "https://graph.facebook.com/v25.0/" && init?.method === "POST") {
      batchAttempts++;
      if (batchAttempts === 1) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return jsonHttpResponse([
        { code: 200, body: JSON.stringify({ data: [{ name: "post_media_view", values: [{ value: 555 }] }] }) }
      ]);
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?accountId=40001&since=2026-12-01&until=2026-12-09", {
      headers: { Authorization: `Bearer ${VALID_API_TOKEN}` }
    })
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(postsAttempts, 2);
  assert.equal(batchAttempts, 2);
  assert.deepEqual(body.accounts[0].posts[0].metrics, { views: 555, likes: 7, comments: 1, shares: 0 });
});

test("GET /api/external/social-accounts?platform=instagram discovers linked IG accounts, prioritizes username, caches, and skips insights without ANALYZE", async (t) => {
  const { analytics, accountsRoute, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN,
    META_GRAPH_API_VERSION: "v27.0"
  });

  let accountsCalls = 0;
  let batchCalls = 0;
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    assert.equal(new URL(url).searchParams.has("access_token"), false);
    assert.equal(url.includes(SYSTEM_TOKEN), false);

    if (url.includes("/v27.0/me/accounts")) {
      accountsCalls++;
      assert.equal(init.headers.Authorization, `Bearer ${SYSTEM_TOKEN}`);
      return jsonHttpResponse({
        data: [
          {
            id: "10001",
            name: "Page Without IG",
            tasks: ["ANALYZE"]
          },
          {
            id: "10002",
            name: "Capi Page",
            tasks: ["CREATE_CONTENT", "ANALYZE"],
            instagram_business_account: {
              id: "17841424565064649",
              username: "capi.official",
              name: "Capi Official"
            }
          },
          {
            id: "10003",
            name: "No Username IG Page",
            tasks: ["CREATE_CONTENT"],
            instagram_business_account: {
              id: "17841400000000002",
              name: "Display Name Fallback"
            }
          },
          {
            id: "10004",
            name: "ID Only IG Page",
            tasks: ["CREATE_CONTENT"],
            instagram_business_account: {
              id: "17841400000000003"
            }
          },
          {
            // Duplicate IG ID linked to another Page with ANALYZE should deduplicate and upgrade canReadInsights
            id: "10005",
            name: "ID Only IG Page Duplicate With Analyze",
            tasks: ["ANALYZE"],
            instagram_business_account: {
              id: "17841400000000003",
              username: "upgraded_ig"
            }
          }
        ]
      });
    }
    if (url.includes("/v27.0/17841400000000002/media")) {
      assert.equal(init.headers.Authorization, `Bearer ${SYSTEM_TOKEN}`);
      return jsonHttpResponse({
        data: [
          {
            id: "17900000000000001",
            permalink: "https://www.instagram.com/p/C-NoAnalyze/",
            timestamp: "2026-12-08T10:00:00+0000",
            like_count: 14,
            comments_count: 2
          }
        ]
      });
    }
    if (init?.method === "POST") {
      batchCalls++;
      return jsonHttpResponse([]);
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };
  const res1 = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=instagram", { headers })
  );
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.platform, "instagram");
  assert.equal(body1.cached, false);
  assert.deepEqual(body1.accounts, [
    { accountId: "17841424565064649", accountName: "capi.official", platform: "instagram", canReadInsights: true },
    { accountId: "17841400000000002", accountName: "Display Name Fallback", platform: "instagram", canReadInsights: false },
    { accountId: "17841400000000003", accountName: "upgraded_ig", platform: "instagram", canReadInsights: true }
  ]);

  const res2 = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=instagram", { headers })
  );
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.cached, true);
  assert.equal(accountsCalls, 1);

  // Account without ANALYZE skips insights batch and returns views/shares as null.
  const postsRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=instagram&accountId=17841400000000002&since=2026-12-01&until=2026-12-09", {
      headers
    })
  );
  assert.equal(postsRes.status, 200);
  const postsBody = await postsRes.json();
  assert.equal(batchCalls, 0);
  assert.deepEqual(postsBody.accounts[0].posts, [
    {
      postId: "17900000000000001",
      url: "https://www.instagram.com/p/C-NoAnalyze/",
      publishedAt: "2026-12-08T10:00:00.000Z",
      metrics: { views: null, likes: 14, comments: 2, shares: null }
    }
  ]);
});

test("Instagram single-account fetch handles pinned old posts, date filtering, hidden like_count fallback, partial metric 400 fallback, and caching", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN,
    META_GRAPH_API_VERSION: "v27.0"
  });

  const mediaCalls = [];
  const batchCalls = [];
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    assert.equal(new URL(url).searchParams.has("access_token"), false);
    assert.equal(url.includes(SYSTEM_TOKEN), false);

    if (url.includes("/v27.0/me/accounts")) {
      return jsonHttpResponse({
        data: [
          {
            id: "10002",
            name: "Capi Page",
            tasks: ["ANALYZE"],
            instagram_business_account: {
              id: "17841424565064649",
              username: "capi.official",
              name: "Capi Official"
            }
          }
        ]
      });
    }

    if (url.includes("/v27.0/17841424565064649/media")) {
      const parsed = new URL(url);
      const after = parsed.searchParams.get("after");
      const limit = Number(parsed.searchParams.get("limit"));
      mediaCalls.push({ after, limit });
      assert.equal(init.headers.Authorization, `Bearer ${SYSTEM_TOKEN}`);

      if (!after) {
        // Page 1: 2 pinned old posts + 1 newer-than-until + 2 in-window (one older pinned in-window, one recent)
        return jsonHttpResponse({
          data: [
            {
              id: "17900000000000010",
              permalink: "https://www.instagram.com/p/PinnedOld1/",
              timestamp: "2024-01-15T10:00:00+0000",
              like_count: 500,
              comments_count: 20
            },
            {
              id: "17900000000000011",
              permalink: "https://www.instagram.com/p/PinnedOld2/",
              timestamp: "2024-06-01T10:00:00+0000",
              like_count: 300,
              comments_count: 10
            },
            {
              id: "17900000000000012",
              permalink: "https://www.instagram.com/p/TooNew/",
              timestamp: "2026-12-10T10:00:00+0000",
              like_count: 1,
              comments_count: 0
            },
            {
              // Pinned within window (Dec 2) appears before Dec 8 post -> should be sorted newest-first
              id: "17900000000000013",
              permalink: "https://www.instagram.com/p/InWindowPinned/",
              timestamp: "2026-12-02T09:00:00+0000",
              // like_count omitted (hidden likes) -> should fallback to insights `likes`
              comments_count: 7
            },
            {
              id: "17900000000000014",
              permalink: "https://www.instagram.com/reel/InWindowReel/",
              timestamp: "2026-12-08T12:00:00+0000",
              like_count: 88,
              comments_count: 12
            }
          ],
          paging: {
            cursors: { after: "IG_CURSOR_PAGE_2" },
            next: "https://graph.facebook.com/v27.0/17841424565064649/media?after=IG_CURSOR_PAGE_2"
          }
        });
      }

      if (after === "IG_CURSOR_PAGE_2") {
        // Remaining needed was 3; returns 1 in-window post + 4 older-than-since posts -> stops early, hasMore: false
        assert.equal(limit, 3);
        return jsonHttpResponse({
          data: [
            {
              id: "17900000000000015",
              permalink: "https://www.instagram.com/p/InWindowPartial400/",
              timestamp: "2026-12-05T15:30:00+0000",
              like_count: 42,
              comments_count: 5
            },
            { id: "17900000000000016", permalink: "https://www.instagram.com/p/Old1/", timestamp: "2026-11-28T00:00:00+0000", like_count: 1, comments_count: 0 },
            { id: "17900000000000017", permalink: "https://www.instagram.com/p/Old2/", timestamp: "2026-11-27T00:00:00+0000", like_count: 1, comments_count: 0 },
            { id: "17900000000000018", permalink: "https://www.instagram.com/p/Old3/", timestamp: "2026-11-26T00:00:00+0000", like_count: 1, comments_count: 0 },
            { id: "17900000000000019", permalink: "https://www.instagram.com/p/Old4/", timestamp: "2026-11-25T00:00:00+0000", like_count: 1, comments_count: 0 }
          ],
          paging: {
            cursors: { after: "IG_CURSOR_PAGE_3" },
            next: "https://graph.facebook.com/v27.0/17841424565064649/media?after=IG_CURSOR_PAGE_3"
          }
        });
      }
    }

    if (url === "https://graph.facebook.com/v27.0/" && init?.method === "POST") {
      assert.equal(init.headers.Authorization, `Bearer ${SYSTEM_TOKEN}`);
      const batch = JSON.parse(new URLSearchParams(init.body).get("batch"));
      batchCalls.push(batch.map((item) => item.relative_url));

      if (batchCalls.length === 1) {
        // Order after newest-first sort: 014 (Dec 8), 015 (Dec 5), 013 (Dec 2, missing like_count)
        assert.deepEqual(
          batch.map((item) => item.relative_url),
          [
            "17900000000000014/insights?metric=views,shares",
            "17900000000000015/insights?metric=views,shares",
            "17900000000000013/insights?metric=views,shares,likes"
          ]
        );
        return jsonHttpResponse([
          {
            code: 200,
            body: JSON.stringify({
              data: [
                { name: "views", values: [{ value: 9420 }] },
                { name: "shares", values: [{ value: 31 }] }
              ]
            })
          },
          {
            // Simulate combined metric 400 (e.g., shares unsupported on a legacy post)
            code: 400,
            body: JSON.stringify({ error: { code: 100, message: "shares not supported" } })
          },
          {
            code: 200,
            body: JSON.stringify({
              data: [
                { name: "views", values: [{ value: 1200 }] },
                { name: "shares", values: [{ value: 4 }] },
                { name: "likes", values: [{ value: 65 }] }
              ]
            })
          }
        ]);
      }

      if (batchCalls.length === 2) {
        // Individual fallback batch for post 015
        assert.deepEqual(
          batch.map((item) => item.relative_url),
          [
            "17900000000000015/insights?metric=views",
            "17900000000000015/insights?metric=shares"
          ]
        );
        return jsonHttpResponse([
          {
            code: 200,
            body: JSON.stringify({ data: [{ name: "views", values: [{ value: 780 }] }] })
          },
          {
            code: 400,
            body: JSON.stringify({ error: { code: 100, message: "shares not supported" } })
          }
        ]);
      }
    }

    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const reqUrl = "https://polaris.test/api/external/social-posts?platform=instagram&accountId=17841424565064649&since=2026-12-01&until=2026-12-09&limit=5";
  const res1 = await route.GET(new Request(reqUrl, { headers: { Authorization: `Bearer ${VALID_API_TOKEN}` } }));
  assert.equal(res1.status, 200);
  const body1 = await res1.json();

  assert.equal(body1.platform, "instagram");
  assert.equal(body1.cached, false);
  assert.equal(mediaCalls.length, 2);
  assert.equal(batchCalls.length, 2);
  assert.deepEqual(body1.accounts[0].pagination, { nextCursor: null, hasMore: false });
  assert.deepEqual(body1.accounts[0].posts, [
    {
      postId: "17900000000000014",
      url: "https://www.instagram.com/reel/InWindowReel/",
      publishedAt: "2026-12-08T12:00:00.000Z",
      metrics: { views: 9420, likes: 88, comments: 12, shares: 31 }
    },
    {
      postId: "17900000000000015",
      url: "https://www.instagram.com/p/InWindowPartial400/",
      publishedAt: "2026-12-05T15:30:00.000Z",
      metrics: { views: 780, likes: 42, comments: 5, shares: null }
    },
    {
      postId: "17900000000000013",
      url: "https://www.instagram.com/p/InWindowPinned/",
      publishedAt: "2026-12-02T09:00:00.000Z",
      metrics: { views: 1200, likes: 65, comments: 7, shares: 4 }
    }
  ]);

  // Second call hits 5-minute cache.
  const res2 = await route.GET(new Request(reqUrl, { headers: { Authorization: `Bearer ${VALID_API_TOKEN}` } }));
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.cached, true);
  assert.equal(mediaCalls.length, 2);
});

test("Instagram multi-account fetch isolates per-account errors and returns 404 for unknown accountId", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    META_SYSTEM_USER_TOKEN: SYSTEM_TOKEN
  });

  let accountsLoads = 0;
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/me/accounts")) {
      accountsLoads++;
      return jsonHttpResponse({
        data: [
          {
            id: "10001",
            tasks: ["ANALYZE"],
            instagram_business_account: { id: "17841400000000011", username: "healthy_ig" }
          },
          {
            id: "10002",
            tasks: ["ANALYZE"],
            instagram_business_account: { id: "17841400000000012", username: "restricted_ig" }
          }
        ]
      });
    }
    if (url.includes("/17841400000000011/media")) {
      return jsonHttpResponse({
        data: [
          {
            id: "17900000000000101",
            permalink: "https://www.instagram.com/p/Healthy1/",
            timestamp: "2026-12-08T01:00:00+0000",
            like_count: 15,
            comments_count: 3
          }
        ],
        paging: {
          cursors: { after: "IG_NEXT_CURSOR" },
          next: "https://graph.facebook.com/v25.0/17841400000000011/media?after=IG_NEXT_CURSOR"
        }
      });
    }
    if (url.includes("/17841400000000012/media")) {
      return jsonHttpResponse(
        { error: { code: 10, message: `Missing instagram_basic for ${SYSTEM_TOKEN}` } },
        403
      );
    }
    if (url === "https://graph.facebook.com/v25.0/" && init?.method === "POST") {
      return jsonHttpResponse([
        {
          code: 200,
          body: JSON.stringify({
            data: [
              { name: "views", values: [{ value: 333 }] },
              { name: "shares", values: [{ value: 9 }] }
            ]
          })
        }
      ]);
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };
  const res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=instagram&since=2026-12-01&until=2026-12-09&limit=1", {
      headers
    })
  );
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes(SYSTEM_TOKEN), false);

  const body = JSON.parse(text);
  assert.equal(body.accounts.length, 2);
  assert.equal(body.accounts[0].accountId, "17841400000000011");
  assert.equal(body.accounts[0].accountName, "healthy_ig");
  assert.deepEqual(body.accounts[0].pagination, { nextCursor: "IG_NEXT_CURSOR", hasMore: true });
  assert.deepEqual(body.accounts[0].posts[0].metrics, { views: 333, likes: 15, comments: 3, shares: 9 });
  assert.equal(body.accounts[0].error, undefined);

  assert.equal(body.accounts[1].accountId, "17841400000000012");
  assert.deepEqual(body.accounts[1].posts, []);
  assert.match(body.accounts[1].error, /permissions/i);

  // Unknown IG accountId reloads directory once and returns 404.
  const notFoundRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=instagram&accountId=17841499999999999&since=2026-12-01&until=2026-12-09", {
      headers
    })
  );
  assert.equal(notFoundRes.status, 404);
  assert.equal(accountsLoads, 2);
});

test("GET /api/external/social-accounts?platform=threads handles unconfigured state, multi-token discovery, dedup, partial token failure, and caching", async (t) => {
  const { analytics, accountsRoute } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };

  withEnv(t, { SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN });
  const unconfigured = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=threads", { headers })
  );
  assert.equal(unconfigured.status, 503);

  process.env.THREADS_ACCESS_TOKENS = "TH_TOKEN_1, TH_TOKEN_EXPIRED\nTH_TOKEN_2,TH_TOKEN_1";
  let meCalls = 0;
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    assert.equal(new URL(url).origin, "https://graph.threads.net");
    assert.equal(new URL(url).searchParams.has("access_token"), false);
    assert.equal(url.includes("TH_TOKEN_"), false);

    if (url.includes("/v1.0/me")) {
      meCalls++;
      const auth = init.headers.Authorization;
      if (auth === "Bearer TH_TOKEN_1") {
        return jsonHttpResponse({ id: "70001", username: "polaris_threads", name: "Polaris Threads" });
      }
      if (auth === "Bearer TH_TOKEN_2") {
        return jsonHttpResponse({ id: "70002", name: "No Username Threads" });
      }
      if (auth === "Bearer TH_TOKEN_EXPIRED") {
        return jsonHttpResponse({ error: { code: 190, message: "Expired token TH_TOKEN_EXPIRED" } }, 401);
      }
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const res1 = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=threads", { headers })
  );
  assert.equal(res1.status, 200);
  const raw1 = await res1.text();
  assert.equal(raw1.includes("TH_TOKEN_"), false);
  const body1 = JSON.parse(raw1);
  assert.equal(body1.platform, "threads");
  assert.equal(body1.cached, false);
  assert.equal(meCalls, 3); // duplicate TH_TOKEN_1 deduplicated
  assert.deepEqual(body1.accounts, [
    { accountId: "70001", accountName: "polaris_threads", platform: "threads", canReadInsights: true },
    { accountId: "70002", accountName: "No Username Threads", platform: "threads", canReadInsights: true }
  ]);

  // Second call hits 30-min cache.
  const res2 = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=threads", { headers })
  );
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.cached, true);
  assert.equal(meCalls, 3);
});

test("Threads single-account fetch skips REPOST_FACADE, maps reposts+quotes to shares, handles views 400 fallback, clamps since, and paginates", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    THREADS_ACCESS_TOKENS: "TH_TOKEN_MAIN"
  });

  const requestedSinceValues = [];
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    assert.equal(new URL(url).origin, "https://graph.threads.net");
    assert.equal(init.headers.Authorization, "Bearer TH_TOKEN_MAIN");
    assert.equal(new URL(url).searchParams.has("access_token"), false);

    if (url.includes("/v1.0/me")) {
      return jsonHttpResponse({ id: "80001", username: "brand_threads", name: "Brand Threads" });
    }

    if (url.includes("/v1.0/80001/threads")) {
      const parsed = new URL(url);
      requestedSinceValues.push(Number(parsed.searchParams.get("since")));
      return jsonHttpResponse({
        data: [
          {
            id: "18000000001",
            permalink: "https://www.threads.net/@brand_threads/post/ABC1",
            timestamp: "2026-12-09T08:00:00+0000",
            media_type: "TEXT_POST"
          },
          {
            id: "18000000002",
            permalink: "https://www.threads.net/@other/post/REPOST",
            timestamp: "2026-12-08T08:00:00+0000",
            media_type: "REPOST_FACADE"
          },
          {
            id: "18000000003",
            permalink: "https://www.threads.net/@brand_threads/post/ABC3",
            timestamp: "2026-12-07T08:00:00+0000",
            media_type: "IMAGE"
          }
        ],
        paging: {
          cursors: { after: "TH_CURSOR_NEXT" },
          next: "https://graph.threads.net/v1.0/80001/threads?after=TH_CURSOR_NEXT"
        }
      });
    }

    if (url.includes("/v1.0/18000000001/insights")) {
      return jsonHttpResponse({
        data: [
          { name: "views", period: "lifetime", values: [{ value: 1420 }] },
          { name: "likes", period: "lifetime", values: [{ value: 85 }] },
          { name: "replies", period: "lifetime", values: [{ value: 11 }] },
          { name: "reposts", period: "lifetime", values: [{ value: 9 }] },
          { name: "quotes", period: "lifetime", values: [{ value: 4 }] }
        ]
      });
    }

    if (url.includes("/v1.0/18000000003/insights")) {
      const metric = new URL(url).searchParams.get("metric");
      if (metric === "views,likes,replies,reposts,quotes") {
        // Simulate `views` erroring -> fallback retries without `views`
        return jsonHttpResponse({ error: { code: 100, message: "views unavailable" } }, 400);
      }
      assert.equal(metric, "likes,replies,reposts,quotes");
      return jsonHttpResponse({
        data: [
          { name: "likes", period: "lifetime", values: [{ value: 20 }] },
          { name: "replies", period: "lifetime", values: [{ value: 3 }] },
          { name: "reposts", period: "lifetime", values: [{ value: 2 }] },
          { name: "quotes", period: "lifetime", values: [{ value: 0 }] }
        ]
      });
    }

    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };
  // since earlier than Threads API baseline (2024-04-13) should be clamped to 1712991600
  const res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=threads&accountId=80001&since=2024-01-01&until=2024-12-01&limit=10", {
      headers
    })
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(requestedSinceValues[0], 1712991600);
  assert.equal(body.platform, "threads");
  assert.equal(body.accounts.length, 1);
  assert.deepEqual(body.accounts[0].pagination, { nextCursor: "TH_CURSOR_NEXT", hasMore: true });
  assert.deepEqual(body.accounts[0].posts, [
    {
      postId: "18000000001",
      url: "https://www.threads.net/@brand_threads/post/ABC1",
      publishedAt: "2026-12-09T08:00:00.000Z",
      metrics: { views: 1420, likes: 85, comments: 11, shares: 13 }
    },
    {
      postId: "18000000003",
      url: "https://www.threads.net/@brand_threads/post/ABC3",
      publishedAt: "2026-12-07T08:00:00.000Z",
      metrics: { views: null, likes: 20, comments: 3, shares: 2 }
    }
  ]);
});

test("Threads multi-account fetch isolates per-account errors, short-circuits pre-launch date ranges, and returns 404 for unknown accountId", async (t) => {
  const { analytics, route } = loadStack();
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    THREADS_ACCESS_TOKENS: "TH_OK_TOKEN,TH_BAD_PERM_TOKEN"
  });

  let threadsListCalls = 0;
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/v1.0/me")) {
      if (init.headers.Authorization === "Bearer TH_OK_TOKEN") {
        return jsonHttpResponse({ id: "90001", username: "ok_threads" });
      }
      return jsonHttpResponse({ id: "90002", username: "denied_threads" });
    }
    if (url.includes("/v1.0/90001/threads")) {
      threadsListCalls++;
      return jsonHttpResponse({
        data: [
          {
            id: "19000000001",
            permalink: "https://www.threads.net/@ok_threads/post/OK1",
            timestamp: "2026-12-08T00:00:00+0000",
            media_type: "TEXT_POST"
          }
        ]
      });
    }
    if (url.includes("/v1.0/19000000001/insights")) {
      return jsonHttpResponse({
        data: [
          { name: "views", values: [{ value: 500 }] },
          { name: "likes", values: [{ value: 12 }] },
          { name: "replies", values: [{ value: 1 }] },
          { name: "reposts", values: [{ value: 3 }] },
          { name: "quotes", values: [{ value: 1 }] }
        ]
      });
    }
    if (url.includes("/v1.0/90002/threads")) {
      threadsListCalls++;
      return jsonHttpResponse(
        { error: { code: 10, message: "Missing threads_basic for TH_BAD_PERM_TOKEN" } },
        403
      );
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };
  const res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=threads&since=2026-12-01&until=2026-12-09", {
      headers
    })
  );
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes("TH_OK_TOKEN"), false);
  assert.equal(text.includes("TH_BAD_PERM_TOKEN"), false);

  const body = JSON.parse(text);
  assert.equal(body.accounts.length, 2);
  assert.equal(body.accounts[0].accountId, "90001");
  assert.deepEqual(body.accounts[0].posts[0].metrics, { views: 500, likes: 12, comments: 1, shares: 4 });
  assert.equal(body.accounts[1].accountId, "90002");
  assert.deepEqual(body.accounts[1].posts, []);
  assert.match(body.accounts[1].error, /permissions/i);

  // Date range completely before Threads API launch (2024-04-13) returns empty without hitting /threads.
  const callsBeforePreLaunch = threadsListCalls;
  const preLaunchRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=threads&accountId=90001&since=2024-01-01&until=2024-04-01", {
      headers
    })
  );
  assert.equal(preLaunchRes.status, 200);
  const preLaunchBody = await preLaunchRes.json();
  assert.deepEqual(preLaunchBody.accounts[0].posts, []);
  assert.equal(threadsListCalls, callsBeforePreLaunch);

  // Unknown accountId returns 404.
  const notFound = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=threads&accountId=99999&since=2026-12-01&until=2026-12-09", {
      headers
    })
  );
  assert.equal(notFound.status, 404);
});

function encryptPostizTestToken(plaintext, keyBuffer) {
  const keyId = createHash("sha256").update(keyBuffer).digest("hex").slice(0, 8);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBuffer, iv);
  const encrypted = Buffer.concat([iv, cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `enc:v1:${keyId}:${encrypted.toString("base64")}`;
}

test("Threads Postiz read-only Postgres integration loads plain and enc:v1 tokens, enforces read-only pool, merges env tokens, and skips /me calls", async (t) => {
  const encKey = randomBytes(32);
  const encryptedToken = encryptPostizTestToken("TH_DECRYPTED_SECRET_2", encKey);
  const poolConfigs = [];
  const queries = [];

  class MockPool {
    constructor(config) {
      poolConfigs.push(config);
    }
    async query(sql, params) {
      queries.push({ sql, params });
      return {
        rows: [
          {
            internal_id: "25800000001",
            profile: "wikifxvietnam",
            name: "WikiFX Vietnam",
            custom_name: null,
            token: "TH_POSTIZ_PLAIN_1"
          },
          {
            internal_id: "25800000002",
            profile: null,
            name: "WikiFX Encrypted",
            custom_name: null,
            token: encryptedToken
          },
          {
            // Duplicate internal_id should be ignored (first/freshest row wins)
            internal_id: "25800000001",
            profile: "stale_duplicate",
            name: "Stale",
            custom_name: null,
            token: "TH_STALE_TOKEN"
          }
        ]
      };
    }
    async end() {}
  }

  const { analytics, accountsRoute, route } = loadStack({ mockPg: { Pool: MockPool } });
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    POSTIZ_DATABASE_URL: "postgresql://readonly_user:db_secret@127.0.0.1:5432/postiz",
    POSTIZ_DATABASE_SSL: "no-verify",
    POSTIZ_ORGANIZATION_ID: "org_polaris_1",
    POSTIZ_ENCRYPTION_KEY: encKey.toString("base64"),
    THREADS_ACCESS_TOKENS: "TH_EXTRA_ENV_TOKEN"
  });

  let meCalls = 0;
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/v1.0/me")) {
      meCalls++;
      assert.equal(init.headers.Authorization, "Bearer TH_EXTRA_ENV_TOKEN");
      return jsonHttpResponse({ id: "25800000003", username: "extra_env_threads" });
    }
    if (url.includes("/v1.0/25800000002/threads")) {
      assert.equal(init.headers.Authorization, "Bearer TH_DECRYPTED_SECRET_2");
      return jsonHttpResponse({
        data: [
          {
            id: "18999000001",
            permalink: "https://www.threads.net/@wikifx/post/ENC1",
            timestamp: "2026-12-09T10:00:00+0000",
            media_type: "TEXT_POST"
          }
        ]
      });
    }
    if (url.includes("/v1.0/18999000001/insights")) {
      assert.equal(init.headers.Authorization, "Bearer TH_DECRYPTED_SECRET_2");
      return jsonHttpResponse({
        data: [
          { name: "views", values: [{ value: 888 }] },
          { name: "likes", values: [{ value: 44 }] },
          { name: "replies", values: [{ value: 6 }] },
          { name: "reposts", values: [{ value: 5 }] },
          { name: "quotes", values: [{ value: 2 }] }
        ]
      });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };
  const accRes = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=threads", { headers })
  );
  assert.equal(accRes.status, 200);
  const rawAcc = await accRes.text();
  assert.equal(rawAcc.includes("TH_POSTIZ_PLAIN_1"), false);
  assert.equal(rawAcc.includes("TH_DECRYPTED_SECRET_2"), false);
  assert.equal(rawAcc.includes("db_secret"), false);

  assert.equal(poolConfigs.length, 1);
  assert.equal(poolConfigs[0].options, "-c default_transaction_read_only=on");
  assert.deepEqual(poolConfigs[0].ssl, { rejectUnauthorized: false });
  assert.deepEqual(queries[0].params, ["threads", "org_polaris_1"]);
  assert.equal(meCalls, 1); // Only the 1 env token calls /me; Postiz DB accounts skip /me!

  const accBody = JSON.parse(rawAcc);
  assert.deepEqual(accBody.accounts, [
    { accountId: "25800000001", accountName: "wikifxvietnam", platform: "threads", canReadInsights: true },
    { accountId: "25800000002", accountName: "WikiFX Encrypted", platform: "threads", canReadInsights: true },
    { accountId: "25800000003", accountName: "extra_env_threads", platform: "threads", canReadInsights: true }
  ]);

  const postsRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=threads&accountId=25800000002&since=2026-12-01&until=2026-12-10", {
      headers
    })
  );
  assert.equal(postsRes.status, 200);
  const postsBody = await postsRes.json();
  assert.deepEqual(postsBody.accounts[0].posts[0].metrics, { views: 888, likes: 44, comments: 6, shares: 7 });
});

test("Threads Postiz DB reloads token seamlessly when Postiz rotates a cached token, and reports 503 if encryption key is missing", async (t) => {
  let dbReadCount = 0;
  class RotatingMockPool {
    async query() {
      dbReadCount++;
      return {
        rows: [
          {
            internal_id: "25900000001",
            profile: "rotated_threads",
            name: "Rotated Threads",
            custom_name: null,
            token: dbReadCount === 1 ? "TH_OLD_ROTATED_TOKEN" : "TH_NEW_FRESH_TOKEN"
          }
        ]
      };
    }
    async end() {}
  }

  const { analytics, route } = loadStack({ mockPg: { Pool: RotatingMockPool } });
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    POSTIZ_DATABASE_URL: "postgresql://readonly_user:pw@127.0.0.1:5432/postiz"
  });

  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/v1.0/25900000001/threads")) {
      if (init.headers.Authorization === "Bearer TH_OLD_ROTATED_TOKEN") {
        return jsonHttpResponse({ error: { code: 190, message: "Token expired" } }, 401);
      }
      assert.equal(init.headers.Authorization, "Bearer TH_NEW_FRESH_TOKEN");
      return jsonHttpResponse({
        data: [
          {
            id: "18999000099",
            permalink: "https://www.threads.net/@rotated_threads/post/FRESH",
            timestamp: "2026-12-09T10:00:00+0000",
            media_type: "TEXT_POST"
          }
        ]
      });
    }
    if (url.includes("/v1.0/18999000099/insights")) {
      return jsonHttpResponse({
        data: [
          { name: "views", values: [{ value: 123 }] },
          { name: "likes", values: [{ value: 4 }] },
          { name: "replies", values: [{ value: 1 }] },
          { name: "reposts", values: [{ value: 2 }] },
          { name: "quotes", values: [{ value: 0 }] }
        ]
      });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };
  const res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=threads&accountId=25900000001&since=2026-12-01&until=2026-12-10", {
      headers
    })
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(dbReadCount, 2); // Initial load + 1 seamless reload on code 190
  assert.deepEqual(body.accounts[0].posts[0].metrics, { views: 123, likes: 4, comments: 1, shares: 2 });

  // Encrypted token without POSTIZ_ENCRYPTION_KEY returns clean 503.
  const missingKeyStack = loadStack({
    mockPg: {
      Pool: class {
        async query() {
          return {
            rows: [
              {
                internal_id: "25900000002",
                profile: "enc_no_key",
                name: "Enc",
                custom_name: null,
                token: encryptPostizTestToken("SECRET", randomBytes(32))
              }
            ]
          };
        }
        async end() {}
      }
    }
  });
  missingKeyStack.analytics.clearSocialAnalyticsCaches();
  delete globalThis.polarisPostizThreadsPool;
  const errRes = await missingKeyStack.accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=threads", { headers })
  );
  assert.equal(errRes.status, 503);
  const errBody = await errRes.json();
  assert.equal(errBody.code, "POSTIZ_ENCRYPTION_KEY_REQUIRED");
});

test("LinkedIn Page accounts, share+ugcPost batched stats, dark-ad/draft filtering, offset pagination, and token reload", async (t) => {
  const queries = [];
  let dbReadCount = 0;

  class LinkedInMockPool {
    async query(sql, params) {
      dbReadCount++;
      queries.push({ sql, params });
      return {
        rows: [
          {
            internal_id: "linkedin-page_invalid_placeholder",
            profile: "placeholder",
            name: "Should Be Skipped",
            custom_name: null,
            token: "LI_SKIP"
          },
          {
            internal_id: "81501669",
            profile: "wikifx-eng",
            name: "WikiFX-ENG",
            custom_name: null,
            token: dbReadCount === 1 ? "LI_TOKEN_OLD_81501669" : "LI_TOKEN_FRESH_81501669"
          },
          {
            internal_id: "111789201",
            profile: "wikifx-africa",
            name: null,
            custom_name: "WikiFX Africa Custom",
            token: "LI_TOKEN_111789201"
          }
        ]
      };
    }
    async end() {}
  }

  const { analytics, accountsRoute, route } = loadStack({ mockPg: { Pool: LinkedInMockPool } });
  analytics.clearSocialAnalyticsCaches();
  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };

  // Unconfigured POSTIZ_DATABASE_URL -> 503
  withEnv(t, { SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN });
  const unconfigured = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=linkedin", { headers })
  );
  assert.equal(unconfigured.status, 503);

  process.env.POSTIZ_DATABASE_URL = "postgresql://polaris_ro:secret@127.0.0.1:5432/postiz";
  process.env.LINKEDIN_API_VERSION = "202611";

  const statsUrls = [];
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    assert.equal(new URL(url).origin, "https://api.linkedin.com");
    assert.equal(init.headers["Linkedin-Version"], "202611");
    assert.equal(init.headers["X-Restli-Protocol-Version"], "2.0.0");

    if (url.includes("/rest/posts")) {
      if (init.headers.Authorization === "Bearer LI_TOKEN_OLD_81501669") {
        // Trigger automatic Postiz DB reload + retry with rotated token
        return jsonHttpResponse({ message: "Expired access token" }, 401);
      }
      if (url.includes("81501669")) {
        assert.equal(init.headers.Authorization, "Bearer LI_TOKEN_FRESH_81501669");
        return jsonHttpResponse({
          elements: [
            {
              id: "urn:li:share:7536000000000000001",
              publishedAt: Date.parse("2026-12-09T10:00:00.000Z"),
              lifecycleState: "PUBLISHED",
              distribution: { feedDistribution: "MAIN_FEED" }
            },
            {
              // Dark ad post (NONE) must be skipped
              id: "urn:li:share:7536000000000000002",
              publishedAt: Date.parse("2026-12-09T09:00:00.000Z"),
              lifecycleState: "PUBLISHED",
              distribution: { feedDistribution: "NONE" }
            },
            {
              // Unpublished draft must be skipped
              id: "urn:li:share:7536000000000000003",
              publishedAt: Date.parse("2026-12-09T08:00:00.000Z"),
              lifecycleState: "DRAFT",
              distribution: { feedDistribution: "MAIN_FEED" }
            },
            {
              id: "urn:li:ugcPost:7536000000000000004",
              createdAt: Date.parse("2026-12-08T12:00:00.000Z"),
              lifecycleState: "PUBLISHED",
              distribution: { feedDistribution: "MAIN_FEED" }
            }
          ],
          paging: {
            start: 0,
            count: 4,
            links: [
              { rel: "next", href: "/rest/posts?q=author&author=urn%3Ali%3Aorganization%3A81501669&count=4&start=6" }
            ]
          }
        });
      }
      if (url.includes("111789201")) {
        return jsonHttpResponse({ message: "Forbidden" }, 403);
      }
    }

    if (url.includes("/rest/organizationalEntityShareStatistics")) {
      statsUrls.push(url);
      // Rest.li List(...) delimiters must not be percent-encoded
      assert.equal(url.includes("List("), true);
      assert.equal(url.includes("&count=1"), true);
      if (url.includes("shares=List(")) {
        return jsonHttpResponse({
          elements: [
            {
              share: "urn:li:share:7536000000000000001",
              totalShareStatistics: {
                impressionCount: 307,
                uniqueImpressionsCount: 169,
                likeCount: 5,
                commentCount: 2,
                shareCount: 1
              }
            }
          ]
        });
      }
      if (url.includes("ugcPosts=List(")) {
        return jsonHttpResponse({
          elements: [
            {
              ugcPost: "urn:li:ugcPost:7536000000000000004",
              totalShareStatistics: {
                impressionCount: 85,
                likeCount: 3,
                commentCount: 0,
                shareCount: 2
              }
            }
          ]
        });
      }
    }

    throw new Error(`Unexpected fetch call: ${url}`);
  });

  // 1. List accounts -> prefers name over profile and skips invalid placeholder internalId
  const accRes = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=linkedin", { headers })
  );
  assert.equal(accRes.status, 200);
  const rawAcc = await accRes.text();
  assert.equal(rawAcc.includes("LI_TOKEN_"), false);
  const accBody = JSON.parse(rawAcc);
  assert.deepEqual(queries[0].params, ["linkedin-page"]);
  assert.deepEqual(accBody.accounts, [
    { accountId: "81501669", accountName: "WikiFX-ENG", platform: "linkedin", canReadInsights: true },
    { accountId: "111789201", accountName: "WikiFX Africa Custom", platform: "linkedin", canReadInsights: true }
  ]);

  // 2. Single account fetch triggers token reload on 401, filters dark ads & drafts, enriches both share + ugcPost
  const postRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=linkedin&accountId=81501669&since=2026-12-01&until=2026-12-10&limit=2", {
      headers
    })
  );
  assert.equal(postRes.status, 200);
  const postBody = await postRes.json();
  assert.equal(dbReadCount, 2); // initial accounts load + automatic reload on 401
  assert.equal(statsUrls.length, 2); // 1 batch for shares, 1 batch for ugcPosts
  assert.deepEqual(postBody.accounts[0].pagination, { nextCursor: "6", hasMore: true });
  assert.deepEqual(postBody.accounts[0].posts, [
    {
      postId: "urn:li:share:7536000000000000001",
      url: "https://www.linkedin.com/feed/update/urn:li:share:7536000000000000001",
      publishedAt: "2026-12-09T10:00:00.000Z",
      metrics: { views: 307, likes: 5, comments: 2, shares: 1 }
    },
    {
      postId: "urn:li:ugcPost:7536000000000000004",
      url: "https://www.linkedin.com/feed/update/urn:li:ugcPost:7536000000000000004",
      publishedAt: "2026-12-08T12:00:00.000Z",
      metrics: { views: 85, likes: 3, comments: 0, shares: 2 }
    }
  ]);

  // 3. Invalid non-numeric cursor returns 400
  const badCursor = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=linkedin&accountId=81501669&cursor=not-an-offset", {
      headers
    })
  );
  assert.equal(badCursor.status, 400);

  // 4. Multi-account fetch isolates per-page 403 error
  const multiRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=linkedin&since=2026-12-01&until=2026-12-10&limit=2", {
      headers
    })
  );
  assert.equal(multiRes.status, 200);
  const multiBody = await multiRes.json();
  assert.equal(multiBody.accounts.length, 2);
  assert.equal(multiBody.accounts[0].posts.length, 2);
  assert.equal(multiBody.accounts[1].accountId, "111789201");
  assert.deepEqual(multiBody.accounts[1].posts, []);
  assert.match(multiBody.accounts[1].error, /permissions/i);

  // 5. Unknown accountId returns 404
  const notFound = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=linkedin&accountId=99999999&since=2026-12-01&until=2026-12-10", {
      headers
    })
  );
  assert.equal(notFound.status, 404);
});

test("X OAuth 1.0a RFC 5849 signing, configuration guards, and account directory listing", async (t) => {
  const queries = [];
  class XAccountsMockPool {
    async query(sql, params) {
      queries.push({ sql, params });
      return {
        rows: [
          {
            internal_id: "1935622013810515968",
            profile: "WikiFXID_Forex",
            name: "WikiFX Indonesia",
            custom_name: null,
            token: "1935622013810515968-ACC_TOKEN_A:ACC_SECRET_A"
          },
          {
            internal_id: "1938059726639796224",
            profile: "WikiFX_ID",
            name: "WikiFX Indonesia",
            custom_name: null,
            token: "1938059726639796224-ACC_TOKEN_B:ACC_SECRET_B"
          },
          {
            internal_id: "2125430404450856961",
            profile: null,
            name: "No Handle Fallback",
            custom_name: null,
            token: "2125430404450856961-ACC_TOKEN_C:ACC_SECRET_C"
          }
        ]
      };
    }
    async end() {}
  }

  const { analytics, accountsRoute, xProvider } = loadStack({ mockPg: { Pool: XAccountsMockPool } });
  analytics.clearSocialAnalyticsCaches();

  // Deterministic RFC 5849 signature check (includes encoded query params with : and ,)
  const testUrl = new URL("https://api.x.com/2/users/1935622013810515968/tweets");
  testUrl.searchParams.set("max_results", "5");
  testUrl.searchParams.set("exclude", "retweets,replies");
  testUrl.searchParams.set("start_time", "2026-12-01T00:00:00Z");
  const authHeader = xProvider.signOAuth1Header({
    method: "GET",
    url: testUrl.toString(),
    consumerKey: "TEST_CONSUMER_KEY",
    consumerSecret: "TEST_CONSUMER_SECRET",
    accessToken: "TEST_ACCESS_TOKEN",
    accessSecret: "TEST_ACCESS_SECRET",
    nonce: "fixednonce123456",
    timestamp: "1796800000"
  });
  assert.equal(authHeader.startsWith("OAuth "), true);
  assert.equal(authHeader.includes('oauth_consumer_key="TEST_CONSUMER_KEY"'), true);
  assert.equal(authHeader.includes('oauth_token="TEST_ACCESS_TOKEN"'), true);
  assert.equal(authHeader.includes('oauth_signature_method="HMAC-SHA1"'), true);
  assert.equal(authHeader.includes('oauth_version="1.0"'), true);
  assert.equal(authHeader.includes("oauth_signature=\""), true);
  assert.equal(authHeader.includes("TEST_CONSUMER_SECRET"), false);
  assert.equal(authHeader.includes("TEST_ACCESS_SECRET"), false);

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };

  // Missing X_API_KEY / X_API_SECRET even with POSTIZ_DATABASE_URL -> 503
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    POSTIZ_DATABASE_URL: "postgresql://polaris_ro:secret@127.0.0.1:5432/postiz"
  });
  const missingKeyRes = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=x", { headers })
  );
  assert.equal(missingKeyRes.status, 503);

  // Configure X_API_KEY & X_API_SECRET -> 200 with profile-first unique account names and zero token leakage
  process.env.X_API_KEY = "TEST_X_API_KEY";
  process.env.X_API_SECRET = "TEST_X_API_SECRET";

  const accRes = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=x", { headers })
  );
  assert.equal(accRes.status, 200);
  const rawAcc = await accRes.text();
  assert.equal(rawAcc.includes("ACC_TOKEN_"), false);
  assert.equal(rawAcc.includes("ACC_SECRET_"), false);
  assert.equal(rawAcc.includes("TEST_X_API_SECRET"), false);
  const accBody = JSON.parse(rawAcc);
  assert.equal(accBody.platform, "x");
  assert.equal(accBody.cached, false);
  assert.deepEqual(queries[0].params, ["x"]);
  assert.deepEqual(accBody.accounts, [
    { accountId: "1935622013810515968", accountName: "WikiFXID_Forex", platform: "x", canReadInsights: true },
    { accountId: "1938059726639796224", accountName: "WikiFX_ID", platform: "x", canReadInsights: true },
    { accountId: "2125430404450856961", accountName: "No Handle Fallback", platform: "x", canReadInsights: true }
  ]);
});

test("X posts fetch filters thread self-replies, keeps quote tweets, sums retweet+quote shares, paginates via until_id with limit<5, reloads on 401, and isolates errors", async (t) => {
  let dbReadCount = 0;
  class XPostsMockPool {
    async query() {
      dbReadCount++;
      return {
        rows: [
          {
            internal_id: "1935622013810515968",
            profile: "WikiFXID_Forex",
            name: "WikiFX Indonesia",
            custom_name: null,
            token: dbReadCount === 1
              ? "1935622013810515968-OLD_TOK:OLD_SEC"
              : "1935622013810515968-NEW_TOK:NEW_SEC"
          },
          {
            internal_id: "2125430404450856961",
            profile: null,
            name: "Fallback User",
            custom_name: null,
            token: "2125430404450856961-OK_TOK:OK_SEC"
          },
          {
            internal_id: "1303598512123179009",
            profile: "WikiFXJP",
            name: "WikiFX JP",
            custom_name: null,
            token: "1303598512123179009-CREDITS_TOK:CREDITS_SEC"
          }
        ]
      };
    }
    async end() {}
  }

  const { analytics, route } = loadStack({ mockPg: { Pool: XPostsMockPool } });
  analytics.clearSocialAnalyticsCaches();
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    POSTIZ_DATABASE_URL: "postgresql://polaris_ro:secret@127.0.0.1:5432/postiz",
    X_API_KEY: "TEST_X_API_KEY",
    X_API_SECRET: "TEST_X_API_SECRET"
  });

  const requestedParams = [];
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://api.x.com");
    assert.equal(init.headers.Authorization.startsWith("OAuth "), true);
    requestedParams.push({
      path: parsed.pathname,
      max_results: parsed.searchParams.get("max_results"),
      exclude: parsed.searchParams.get("exclude"),
      until_id: parsed.searchParams.get("until_id"),
      start_time: parsed.searchParams.get("start_time"),
      end_time: parsed.searchParams.get("end_time"),
      authHasOld: init.headers.Authorization.includes("OLD_TOK")
    });

    if (parsed.pathname === "/2/users/1935622013810515968/tweets") {
      if (init.headers.Authorization.includes("OLD_TOK")) {
        return jsonHttpResponse({ title: "Unauthorized", status: 401 }, 401);
      }
      assert.equal(init.headers.Authorization.includes("NEW_TOK"), true);
      assert.equal(parsed.searchParams.get("exclude"), "retweets,replies");
      // X requires max_results >= 5 even when caller passes limit=2
      assert.equal(Number(parsed.searchParams.get("max_results")) >= 5, true);

      const untilId = parsed.searchParams.get("until_id");
      if (!untilId) {
        // Page 1: 1 original root, 2 thread self-replies (must be excluded!), 1 quote tweet (must be kept!), 1 more root (lookahead)
        return jsonHttpResponse({
          data: [
            {
              id: "2130970055710306489",
              created_at: "2026-12-09T10:17:07.000Z",
              public_metrics: {
                impression_count: 150,
                like_count: 12,
                reply_count: 3,
                retweet_count: 4,
                quote_count: 2,
                bookmark_count: 5
              }
            },
            {
              id: "2130948090601578958",
              created_at: "2026-12-09T08:49:50.000Z",
              referenced_tweets: [{ type: "replied_to", id: "2130947693614936091" }],
              public_metrics: { impression_count: 1, like_count: 0, reply_count: 0, retweet_count: 0, quote_count: 0 }
            },
            {
              id: "2130947693614936091",
              created_at: "2026-12-09T08:48:15.000Z",
              referenced_tweets: [{ type: "quoted", id: "2130900000000000000" }],
              public_metrics: {
                impression_count: 80,
                like_count: 5,
                reply_count: 1,
                retweet_count: 1,
                quote_count: 0
              }
            },
            {
              id: "2130926207806124502",
              created_at: "2026-12-08T07:22:53.000Z",
              referenced_tweets: [{ type: "replied_to", id: "2130925195728920665" }],
              public_metrics: { impression_count: 2, like_count: 0, reply_count: 0, retweet_count: 0, quote_count: 0 }
            },
            {
              id: "2130925195728920665",
              created_at: "2026-12-08T07:18:51.000Z",
              public_metrics: {
                impression_count: 44,
                like_count: 2,
                reply_count: 0,
                retweet_count: 0,
                quote_count: 1
              }
            }
          ],
          meta: {
            result_count: 5,
            newest_id: "2130970055710306489",
            oldest_id: "2130925195728920665",
            next_token: "X_UPSTREAM_NEXT"
          }
        });
      }

      if (untilId === "2130947693614936091") {
        // Page 2 starts strictly below the 2nd returned post (including the lookahead root post 2130925195728920665 without skipping!)
        return jsonHttpResponse({
          data: [
            {
              id: "2130926207806124502",
              created_at: "2026-12-08T07:22:53.000Z",
              referenced_tweets: [{ type: "replied_to", id: "2130925195728920665" }],
              public_metrics: { impression_count: 2, like_count: 0, reply_count: 0, retweet_count: 0, quote_count: 0 }
            },
            {
              id: "2130925195728920665",
              created_at: "2026-12-08T07:18:51.000Z",
              public_metrics: {
                impression_count: 44,
                like_count: 2,
                reply_count: 0,
                retweet_count: 0,
                quote_count: 1
              }
            }
          ],
          meta: {
            result_count: 2,
            newest_id: "2130926207806124502",
            oldest_id: "2130925195728920665"
          }
        });
      }
    }

    if (parsed.pathname === "/2/users/2125430404450856961/tweets") {
      return jsonHttpResponse({
        data: [
          {
            id: "2130987025180532779",
            created_at: "2026-12-09T11:24:33.000Z",
            public_metrics: { impression_count: 20, like_count: 1, reply_count: 0, retweet_count: 0, quote_count: 0 }
          }
        ],
        meta: { result_count: 1 }
      });
    }

    if (parsed.pathname === "/2/users/1303598512123179009/tweets") {
      return jsonHttpResponse({ title: "CreditsDepleted", status: 402 }, 402);
    }

    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };

  // 1. Single account with limit=2: reloads DB on 401, filters self-replies, keeps quote tweet, sets nextCursor to 2nd post ID
  const page1Res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=x&accountId=1935622013810515968&since=2026-12-01&until=2026-12-10&limit=2", {
      headers
    })
  );
  assert.equal(page1Res.status, 200);
  const page1Body = await page1Res.json();
  assert.equal(dbReadCount, 2); // initial load + 1 reload on 401
  assert.equal(page1Body.platform, "x");
  assert.deepEqual(page1Body.accounts[0].pagination, {
    nextCursor: "2130947693614936091",
    hasMore: true
  });
  assert.deepEqual(page1Body.accounts[0].posts, [
    {
      postId: "2130970055710306489",
      url: "https://x.com/WikiFXID_Forex/status/2130970055710306489",
      publishedAt: "2026-12-09T10:17:07.000Z",
      metrics: { views: 150, likes: 12, comments: 3, shares: 6 }
    },
    {
      postId: "2130947693614936091",
      url: "https://x.com/WikiFXID_Forex/status/2130947693614936091",
      publishedAt: "2026-12-09T08:48:15.000Z",
      metrics: { views: 80, likes: 5, comments: 1, shares: 1 }
    }
  ]);

  // 2. Page 2 using nextCursor gets the remaining root post with zero overlap and hasMore=false
  const page2Res = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=x&accountId=1935622013810515968&since=2026-12-01&until=2026-12-10&limit=2&cursor=2130947693614936091", {
      headers
    })
  );
  assert.equal(page2Res.status, 200);
  const page2Body = await page2Res.json();
  assert.deepEqual(page2Body.accounts[0].pagination, { nextCursor: null, hasMore: false });
  assert.deepEqual(page2Body.accounts[0].posts, [
    {
      postId: "2130925195728920665",
      url: "https://x.com/WikiFXID_Forex/status/2130925195728920665",
      publishedAt: "2026-12-08T07:18:51.000Z",
      metrics: { views: 44, likes: 2, comments: 0, shares: 1 }
    }
  ]);

  // 3. Invalid non-numeric cursor returns 400
  const badCursorRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=x&accountId=1935622013810515968&cursor=bad-cursor", {
      headers
    })
  );
  assert.equal(badCursorRes.status, 400);

  // 4. Multi-account fetch handles fallback URL (i/web/status) and isolates 402 error on 3rd account
  const multiRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=x&since=2026-12-01&until=2026-12-10&limit=2", {
      headers
    })
  );
  assert.equal(multiRes.status, 200);
  const multiBody = await multiRes.json();
  assert.equal(multiBody.accounts.length, 3);
  assert.equal(multiBody.accounts[0].posts.length, 2);
  assert.equal(multiBody.accounts[1].posts[0].url, "https://x.com/i/web/status/2130987025180532779");
  assert.equal(multiBody.accounts[2].accountId, "1303598512123179009");
  assert.deepEqual(multiBody.accounts[2].posts, []);
  assert.match(multiBody.accounts[2].error, /credits|quota/i);

  // 5. Unknown accountId returns 404
  const notFoundRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=x&accountId=999999999999&since=2026-12-01&until=2026-12-10", {
      headers
    })
  );
  assert.equal(notFoundRes.status, 404);
});

test("YouTube channels listing, OAuth refresh caching, public-only filtering, Analytics shares enrichment & graceful degradation, pagination, and error isolation", async (t) => {
  const queries = [];
  let dbReads = 0;

  class YouTubeMockPool {
    async query(sql, params) {
      dbReads++;
      queries.push({ sql, params });
      return {
        rows: [
          {
            // Non-UC placeholder (e.g. inBetweenSteps numeric Google user ID) must be skipped
            internal_id: "104391125168849146278",
            profile: null,
            name: "Incomplete Auth",
            custom_name: null,
            token: "YT_SKIP",
            refresh_token: "YT_REF_SKIP",
            token_expiration: new Date("2026-10-30T00:00:00Z")
          },
          {
            internal_id: "UCX5dWc_205-U46gpeYoC4hA",
            profile: "@wikifxarab",
            name: "WikiFX Arab",
            custom_name: null,
            token: "YT_EXPIRED_ACCESS_1",
            refresh_token: "YT_REFRESH_1",
            token_expiration: new Date("2026-11-17T00:00:00Z")
          },
          {
            internal_id: "UCrIMtYcznhbEUXjXW3hYlvA",
            profile: "@wikifx",
            name: "外匯天眼",
            custom_name: null,
            token: "YT_EXPIRED_ACCESS_2",
            refresh_token: "YT_REFRESH_2",
            token_expiration: new Date("2026-11-05T00:00:00Z")
          },
          {
            internal_id: "UCSBYoQ8QWOn6Nd5k-FfLidA",
            profile: "@wikifxvietnam",
            name: "WikiFX Việt Nam",
            custom_name: null,
            token: "YT_EXPIRED_ACCESS_3",
            refresh_token: "YT_REFRESH_REVOKED",
            token_expiration: new Date("2026-10-29T00:00:00Z")
          }
        ]
      };
    }
    async end() {}
  }

  const { analytics, accountsRoute, route } = loadStack({ mockPg: { Pool: YouTubeMockPool } });
  analytics.clearSocialAnalyticsCaches();
  const headers = { Authorization: `Bearer ${VALID_API_TOKEN}` };

  // Missing YOUTUBE_CLIENT_ID / SECRET -> 503
  withEnv(t, {
    SOCIAL_ANALYTICS_API_TOKEN: VALID_API_TOKEN,
    POSTIZ_DATABASE_URL: "postgresql://polaris_ro:secret@127.0.0.1:5432/postiz"
  });
  const unconf = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=youtube", { headers })
  );
  assert.equal(unconf.status, 503);

  process.env.YOUTUBE_CLIENT_ID = "TEST_YT_CLIENT_ID";
  process.env.YOUTUBE_CLIENT_SECRET = "TEST_YT_CLIENT_SECRET";

  let refreshCalls1 = 0;
  let playlistCalls = 0;
  let analyticsCalls = 0;
  withMockFetch(t, async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get("client_id"), "TEST_YT_CLIENT_ID");
      assert.equal(form.get("client_secret"), "TEST_YT_CLIENT_SECRET");
      assert.equal(form.get("grant_type"), "refresh_token");
      const ref = form.get("refresh_token");
      if (ref === "YT_REFRESH_1") {
        refreshCalls1++;
        return jsonHttpResponse({ access_token: "YT_FRESH_ACCESS_1", expires_in: 3599 });
      }
      if (ref === "YT_REFRESH_2") {
        return jsonHttpResponse({ access_token: "YT_FRESH_ACCESS_2", expires_in: 3599 });
      }
      if (ref === "YT_REFRESH_REVOKED") {
        return jsonHttpResponse({ error: "invalid_grant", error_description: "Token revoked" }, 400);
      }
    }

    if (url.startsWith("https://www.googleapis.com/youtube/v3/channels")) {
      const parsed = new URL(url);
      const id = parsed.searchParams.get("id");
      if (id === "UCX5dWc_205-U46gpeYoC4hA") {
        assert.equal(init.headers.Authorization, "Bearer YT_FRESH_ACCESS_1");
        return jsonHttpResponse({
          items: [{ id, contentDetails: { relatedPlaylists: { uploads: "UUX5dWc_205-U46gpeYoC4hA" } } }]
        });
      }
      if (id === "UCrIMtYcznhbEUXjXW3hYlvA") {
        assert.equal(init.headers.Authorization, "Bearer YT_FRESH_ACCESS_2");
        return jsonHttpResponse({
          items: [{ id, contentDetails: { relatedPlaylists: { uploads: "UUrIMtYcznhbEUXjXW3hYlvA" } } }]
        });
      }
    }

    if (url.startsWith("https://www.googleapis.com/youtube/v3/playlistItems")) {
      playlistCalls++;
      const parsed = new URL(url);
      const plId = parsed.searchParams.get("playlistId");
      const pageToken = parsed.searchParams.get("pageToken");
      const maxResults = Number(parsed.searchParams.get("maxResults"));

      if (plId === "UUX5dWc_205-U46gpeYoC4hA") {
        if (!pageToken) {
          // limit=2 -> page 1 asks maxResults=2, returns 1 public + 1 private (filtered) -> page 2 asks maxResults=1
          assert.equal(maxResults, 2);
          return jsonHttpResponse({
            items: [
              { contentDetails: { videoId: "vidPublic1", videoPublishedAt: "2026-12-09T10:00:00Z" } },
              { contentDetails: { videoId: "vidPrivate", videoPublishedAt: "2026-12-08T10:00:00Z" } }
            ],
            nextPageToken: "YT_PAGE_2="
          });
        }
        if (pageToken === "YT_PAGE_2=") {
          assert.equal(maxResults, 1);
          return jsonHttpResponse({
            items: [
              { contentDetails: { videoId: "vidPublic2", videoPublishedAt: "2026-12-07T10:00:00Z" } }
            ],
            nextPageToken: "YT_PAGE_3="
          });
        }
      }

      if (plId === "UUrIMtYcznhbEUXjXW3hYlvA") {
        return jsonHttpResponse({
          items: [
            { contentDetails: { videoId: "vidTw1", videoPublishedAt: "2026-12-08T08:00:00Z" } }
          ]
        });
      }
    }

    if (url.startsWith("https://www.googleapis.com/youtube/v3/videos")) {
      const parsed = new URL(url);
      const ids = parsed.searchParams.get("id").split(",");
      const catalog = {
        vidPublic1: {
          id: "vidPublic1",
          snippet: { publishedAt: "2026-12-09T10:00:00Z" },
          status: { privacyStatus: "public" },
          statistics: { viewCount: "273", likeCount: "12", commentCount: "3" }
        },
        vidPrivate: {
          id: "vidPrivate",
          snippet: { publishedAt: "2026-12-08T10:00:00Z" },
          status: { privacyStatus: "private" },
          statistics: { viewCount: "0", likeCount: "0", commentCount: "0" }
        },
        vidPublic2: {
          id: "vidPublic2",
          snippet: { publishedAt: "2026-12-07T10:00:00Z" },
          status: { privacyStatus: "public" },
          // commentCount omitted (comments disabled -> null), absent in Analytics rows -> shares=0
          statistics: { viewCount: "5", likeCount: "0" }
        },
        vidTw1: {
          id: "vidTw1",
          snippet: { publishedAt: "2026-12-08T08:00:00Z" },
          status: { privacyStatus: "public" },
          statistics: { viewCount: "42", likeCount: "4", commentCount: "1" }
        }
      };
      return jsonHttpResponse({ items: ids.map((id) => catalog[id]).filter(Boolean) });
    }

    if (url.startsWith("https://youtubeanalytics.googleapis.com/v2/reports")) {
      analyticsCalls++;
      const parsed = new URL(url);
      if (parsed.searchParams.get("ids") === "channel==UCX5dWc_205-U46gpeYoC4hA") {
        // Returns row for vidPublic1 (shares=2) and omits vidPublic2 (newly published -> fills 0)
        return jsonHttpResponse({
          columnHeaders: [
            { name: "video", columnType: "DIMENSION", dataType: "STRING" },
            { name: "shares", columnType: "METRIC", dataType: "INTEGER" }
          ],
          rows: [["vidPublic1", 2]]
        });
      }
      // Simulate Analytics 403 on channel 2 -> shares degrades gracefully to null while views/likes/comments survive
      return jsonHttpResponse({ error: { code: 403, message: "Forbidden" } }, 403);
    }

    throw new Error(`Unexpected fetch call: ${url}`);
  });

  // 1. Accounts listing: name_first, skips non-UC ID, never leaks tokens or refresh tokens
  const accRes = await accountsRoute.GET(
    new Request("https://polaris.test/api/external/social-accounts?platform=youtube", { headers })
  );
  assert.equal(accRes.status, 200);
  const rawAcc = await accRes.text();
  assert.equal(rawAcc.includes("YT_EXPIRED_ACCESS_"), false);
  assert.equal(rawAcc.includes("YT_REFRESH_"), false);
  const accBody = JSON.parse(rawAcc);
  assert.equal(accBody.platform, "youtube");
  assert.deepEqual(queries[0].params, ["youtube"]);
  assert.deepEqual(accBody.accounts, [
    { accountId: "UCX5dWc_205-U46gpeYoC4hA", accountName: "WikiFX Arab", platform: "youtube", canReadInsights: true },
    { accountId: "UCrIMtYcznhbEUXjXW3hYlvA", accountName: "外匯天眼", platform: "youtube", canReadInsights: true },
    { accountId: "UCSBYoQ8QWOn6Nd5k-FfLidA", accountName: "WikiFX Việt Nam", platform: "youtube", canReadInsights: true }
  ]);

  // 2. Single channel fetch: refreshes token once, filters private video, tops up from page 2, enriches shares (2 & 0)
  const postRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=youtube&accountId=UCX5dWc_205-U46gpeYoC4hA&since=2026-12-01&until=2026-12-10&limit=2", {
      headers
    })
  );
  assert.equal(postRes.status, 200);
  const postBody = await postRes.json();
  assert.equal(refreshCalls1, 1);
  assert.equal(playlistCalls, 2);
  assert.equal(analyticsCalls, 1);
  assert.deepEqual(postBody.accounts[0].pagination, { nextCursor: "YT_PAGE_3=", hasMore: true });
  assert.deepEqual(postBody.accounts[0].posts, [
    {
      postId: "vidPublic1",
      url: "https://www.youtube.com/watch?v=vidPublic1",
      publishedAt: "2026-12-09T10:00:00.000Z",
      metrics: { views: 273, likes: 12, comments: 3, shares: 2 }
    },
    {
      postId: "vidPublic2",
      url: "https://www.youtube.com/watch?v=vidPublic2",
      publishedAt: "2026-12-07T10:00:00.000Z",
      metrics: { views: 5, likes: 0, comments: null, shares: 0 }
    }
  ]);

  // 3. Invalid channel ID format (non-UC) -> 400
  const badId = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=youtube&accountId=1234567890", { headers })
  );
  assert.equal(badId.status, 400);

  // 4. Unknown valid UC channel ID -> 404
  const notFound = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=youtube&accountId=UC0000000000000000000000", { headers })
  );
  assert.equal(notFound.status, 404);

  // 5. Multi-channel fetch: reuses cached token for channel 1, gracefully degrades Analytics 403 -> shares:null on channel 2, isolates revoked refresh_token on channel 3
  const multiRes = await route.GET(
    new Request("https://polaris.test/api/external/social-posts?platform=youtube&since=2026-12-01&until=2026-12-10&limit=2", {
      headers
    })
  );
  assert.equal(multiRes.status, 200);
  const multiBody = await multiRes.json();
  assert.equal(refreshCalls1, 1); // Reused 50-min cached access token!
  assert.equal(multiBody.accounts.length, 3);
  assert.equal(multiBody.accounts[0].posts.length, 2);
  assert.deepEqual(multiBody.accounts[1].posts, [
    {
      postId: "vidTw1",
      url: "https://www.youtube.com/watch?v=vidTw1",
      publishedAt: "2026-12-08T08:00:00.000Z",
      metrics: { views: 42, likes: 4, comments: 1, shares: null }
    }
  ]);
  assert.equal(multiBody.accounts[2].accountId, "UCSBYoQ8QWOn6Nd5k-FfLidA");
  assert.deepEqual(multiBody.accounts[2].posts, []);
  assert.match(multiBody.accounts[2].error, /refresh token|revoked/i);
  assert.equal(dbReads >= 2, true);
});
