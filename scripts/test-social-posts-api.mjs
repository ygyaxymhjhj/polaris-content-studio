// Unit and route regression tests for GET /api/external/social-posts (mocked Meta Graph API, no network).
import assert from "node:assert/strict";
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

function loadStack() {
  const types = compileModule("../src/lib/social-analytics/types.ts", {});
  const cache = compileModule("../src/lib/social-analytics/cache.ts", {});
  const facebook = compileModule("../src/lib/social-analytics/providers/facebook.ts", {
    "../cache": cache,
    "../types": types
  });
  const analytics = compileModule("../src/lib/social-analytics/index.ts", {
    "./cache": cache,
    "./providers/facebook": facebook,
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
  return { analytics, route, accountsRoute };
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
    "META_GRAPH_API_VERSION"
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  t.after(() => {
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
