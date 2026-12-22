// HTTP behaviour of proxied requests: URL building, caching, headers, errors, CORS.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startProxy } from "./helpers/proxy.js";
import { startUpstream, unusedPortUrl } from "./helpers/upstream.js";

let upstream;
let proxy;

beforeAll(async () => {
  upstream = await startUpstream();
});
afterAll(() => upstream.close());
afterEach(async () => {
  await proxy?.stop();
  proxy = undefined;
});

async function get(path, headers = {}) {
  const res = await fetch(proxy.url + path, { headers });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}

const positional = { USE_POSITIONAL_PARAMS: "true" };

describe("URL building", () => {
  it("keeps query strings in JSON patterns intact", async () => {
    proxy = await startProxy({
      env: positional,
      services: [{ name: "gs", url: `${upstream.url}/search/repositories?q={1}&per_page=10&page={2}` }],
    });
    const res = await get("/service/gs/flipper/2");
    expect(res.status).toBe(200);
    expect(res.json.url).toBe("/search/repositories?q=flipper&per_page=10&page=2");
  });

  it("keeps query strings in legacy URL_PATTERNS entries (split on the first '=' only)", async () => {
    proxy = await startProxy({
      env: { ...positional, URL_PATTERNS: `gs=${upstream.url}/search?q={1}&page={2}, gh=${upstream.url}/repos/{1}?ref={2}` },
    });
    expect((await get("/service/gs/flipper/3")).json.url).toBe("/search?q=flipper&page=3");
    expect((await get("/service/gh/repo/dev")).json.url).toBe("/repos/repo?ref=dev");
  });

  it("maps named key/value pairs to placeholders", async () => {
    proxy = await startProxy({ services: [{ name: "api", url: `${upstream.url}/r/{owner}/{repo}` }] });
    expect((await get("/service/api/owner/twbs/repo/bootstrap")).json.url).toBe("/r/twbs/bootstrap");
  });

  it("keeps slashes in a named <key>-last capture", async () => {
    proxy = await startProxy({ services: [{ name: "api", url: `${upstream.url}/files/{service}/{path}` }] });
    const res = await get("/service/api/service/files/path-last/docs/api/v1/readme.md");
    expect(res.json.url).toBe("/files/files/docs/api/v1/readme.md");
  });

  it("captures remaining segments in the highest positional placeholder, encoding each segment", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "p", url: `${upstream.url}/p/{1}/{2}` }] });
    const res = await get("/service/p/a/docs/my%20file/readme.md");
    expect(res.json.url).toBe("/p/a/docs/my%20file/readme.md");
  });

  it("encodes single values", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "p", url: `${upstream.url}/p/{1}/{2}` }] });
    expect((await get("/service/p/a%20b/c")).json.url).toBe("/p/a%20b/c");
  });

  it("serves a single URL_PATTERN from the root", async () => {
    proxy = await startProxy({ env: { ...positional, URL_PATTERN: `${upstream.url}/single/{1}/{2}` } });
    expect((await get("/x/y")).json.url).toBe("/single/x/y");
  });
});

describe("forwarded query strings", () => {
  it("are ignored unless the service sets forward_query", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "s", url: `${upstream.url}/fq-off/{1}?fixed=1` }] });
    expect((await get("/service/s/a?sort=stars")).json.url).toBe("/fq-off/a?fixed=1");
  });

  it("are merged into the pattern's query string, or added when it has none", async () => {
    proxy = await startProxy({
      env: positional,
      services: [
        { name: "q", url: `${upstream.url}/fq-merge/search?q={1}&per_page=10`, forward_query: true },
        { name: "p", url: `${upstream.url}/fq-plain/{1}`, forward_query: true },
      ],
    });
    expect((await get("/service/q/flipper?sort=stars&order=desc")).json.url).toBe("/fq-merge/search?q=flipper&per_page=10&sort=stars&order=desc");
    expect((await get("/service/p/a?x=a+b&y=%2B1")).json.url).toBe("/fq-plain/a?x=a+b&y=%2B1");
  });

  it("only pass listed names, and never override the pattern's own parameters", async () => {
    proxy = await startProxy({
      env: positional,
      services: [{ name: "q", url: `${upstream.url}/fq-list/search?q={1}&per_page=10`, forward_query: ["sort", "per_page", "q"] }],
    });
    const res = await get("/service/q/flipper?sort=stars&per_page=100&q=other&nocache=123");
    expect(res.json.url).toBe("/fq-list/search?q=flipper&per_page=10&sort=stars");
  });

  it("are part of the cache key", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "c", url: `${upstream.url}/fq-cache/{1}`, cache: 60, forward_query: ["sort"] }] });
    expect((await get("/service/c/a?sort=stars")).headers.get("x-cache")).toBe("MISS");
    expect((await get("/service/c/a?sort=forks")).headers.get("x-cache")).toBe("MISS");
    const hit = await get("/service/c/a?sort=stars");
    expect(hit.headers.get("x-cache")).toBe("HIT");
    expect(hit.json.url).toBe("/fq-cache/a?sort=stars");
    // A parameter that isn't forwarded doesn't create a new entry
    expect((await get("/service/c/a?sort=stars&nocache=1")).headers.get("x-cache")).toBe("HIT");
  });

  it("don't affect ALLOWED, which still checks the path parameters", async () => {
    proxy = await startProxy({
      env: { ...positional, ALLOWED: "1=twbs" },
      services: [{ name: "a", url: `${upstream.url}/fq-allowed/{1}`, forward_query: true }],
    });
    expect((await get("/service/a/other?1=twbs")).status).toBe(403);
    expect((await get("/service/a/twbs?x=1")).json.url).toBe("/fq-allowed/twbs?x=1");
  });
});

describe("request validation", () => {
  it("returns 400 for an unknown service", async () => {
    proxy = await startProxy({ services: [{ name: "a", url: `${upstream.url}/{x}` }] });
    const res = await get("/service/nope/x/1");
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "Invalid service" });
  });

  it("returns 400 when a placeholder is missing", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "p", url: `${upstream.url}/{1}/{2}` }] });
    const res = await get("/service/p/only-one");
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "Missing required parameter: 2" });
  });

  it("returns 400 for a key without a value in named mode", async () => {
    proxy = await startProxy({ services: [{ name: "n", url: `${upstream.url}/{a}/{b}` }] });
    const res = await get("/service/n/a/1/b");
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "Missing value for key: b" });
  });

  it("treats Object prototype names as unknown services", async () => {
    proxy = await startProxy({
      env: { CACHE_API_KEY: "k" },
      services: [{ name: "a", url: `${upstream.url}/{x}`, forward_headers: ["Authorization"] }],
    });
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const res = await get(`/service/${name}/x/1`);
      expect(res.status, name).toBe(400);
      expect(res.json, name).toEqual({ error: "Invalid service" });
      expect((await fetch(`${proxy.url}/service/${name}/x`, { method: "OPTIONS" })).status, name).toBe(404);
      expect((await fetch(`${proxy.url}/invalidate-cache/${name}`, { method: "DELETE", headers: { Authorization: "Bearer k" } })).status, name).toBe(400);
    }
  });

  it("returns 400 Path required for '/' in URL_PATTERN mode", async () => {
    proxy = await startProxy({ env: { ...positional, URL_PATTERN: `${upstream.url}/{1}` } });
    const res = await get("/");
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "Path required" });
  });

  it("applies ALLOWED rules", async () => {
    proxy = await startProxy({
      env: { ...positional, ALLOWED: "1=twbs;2=boot*,1=facebook" },
      services: [{ name: "p", url: `${upstream.url}/allow/{1}/{2}` }],
    });
    expect((await get("/service/p/twbs/bootstrap")).status).toBe(200);
    expect((await get("/service/p/facebook/react")).status).toBe(200);
    const denied = await get("/service/p/twbs/other");
    expect(denied.status).toBe(403);
    expect(denied.json).toEqual({ error: "Request not allowed" });
  });
});

describe("caching", () => {
  it("serves MISS then HIT, fetching upstream only once", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "c", url: `${upstream.url}/cached-a/{1}`, cache: 60 }] });
    const first = await get("/service/c/1");
    expect(first.headers.get("x-cache")).toBe("MISS");
    expect(first.headers.get("x-cache-age")).toBe("0");
    expect(first.headers.get("x-cache-expires-in")).toBe("60");
    expect(first.headers.get("cache-control")).toBe("public, max-age=60");

    const second = await get("/service/c/1");
    expect(second.headers.get("x-cache")).toBe("HIT");
    expect(second.headers.get("cache-control")).toMatch(/^public, max-age=\d+$/);
    expect(second.text).toBe(first.text);
    expect(upstream.hits("/cached-a/1")).toBe(1);
  });

  it("reports DISABLED with no-cache when caching is off", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "n", url: `${upstream.url}/nocache/{1}` }] });
    const res = await get("/service/n/1");
    expect(res.headers.get("x-cache")).toBe("DISABLED");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it("does not cache upstream errors", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "e", url: `${upstream.url}/status/{1}`, cache: 60 }] });
    const before = upstream.hits("/status/404");
    await get("/service/e/404");
    await get("/service/e/404");
    expect(upstream.hits("/status/404") - before).toBe(2);
  });

  it("caches responses for legacy patterns with |cache:N", async () => {
    proxy = await startProxy({ env: { ...positional, URL_PATTERNS: `lc=${upstream.url}/legacy-cache/{1}|cache:30` } });
    expect((await get("/service/lc/1")).headers.get("x-cache")).toBe("MISS");
    expect((await get("/service/lc/1")).headers.get("x-cache")).toBe("HIT");
  });
});

describe("upstream headers and client tokens", () => {
  it("sends configured headers, substituting ${VAR} from the environment", async () => {
    proxy = await startProxy({
      env: { ...positional, SERVER_TOKEN: "server-secret" },
      services: [{ name: "h", url: `${upstream.url}/hdr/{1}`, headers: { Authorization: "Bearer ${SERVER_TOKEN}", "X-Api-Version": "2022" } }],
    });
    const res = await get("/service/h/1");
    expect(res.json.headers.authorization).toBe("Bearer server-secret");
    expect(res.json.headers["x-api-version"]).toBe("2022");
  });

  it("forwards only the listed client headers", async () => {
    proxy = await startProxy({
      env: positional,
      services: [{ name: "f", url: `${upstream.url}/fwd/{1}`, forward_headers: ["Authorization"] }],
    });
    const res = await get("/service/f/1", { Authorization: "Bearer user-token", Cookie: "session=1", "X-Other": "x" });
    expect(res.json.headers.authorization).toBe("Bearer user-token");
    expect(res.json.headers.cookie).toBeUndefined();
    expect(res.json.headers["x-other"]).toBeUndefined();
    expect(res.headers.get("x-cache")).toBe("DISABLED");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("ignores client tokens for services without forward_headers", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "l", url: `${upstream.url}/locked/{1}` }] });
    const res = await get("/service/l/1", { Authorization: "Bearer user-token" });
    expect(res.json.headers.authorization).toBeUndefined();
  });

  it("bypasses the cache for requests with forwarded headers, in both directions", async () => {
    proxy = await startProxy({
      env: positional,
      services: [{ name: "b", url: `${upstream.url}/bypass/{1}`, cache: 60, forward_headers: ["Authorization"] }],
    });
    // A user's response is not cached...
    const user = await get("/service/b/1", { Authorization: "Bearer user-a" });
    expect(user.headers.get("x-cache")).toBe("BYPASS");
    expect(user.headers.get("cache-control")).toBe("private, no-store");
    expect((await get("/service/b/1")).headers.get("x-cache")).toBe("MISS");

    // ...and a cached anonymous response is not served to a user
    expect((await get("/service/b/1")).headers.get("x-cache")).toBe("HIT");
    const userAgain = await get("/service/b/1", { Authorization: "Bearer user-b" });
    expect(userAgain.headers.get("x-cache")).toBe("BYPASS");
    expect(userAgain.json.headers.authorization).toBe("Bearer user-b");
    expect(upstream.hits("/bypass/1")).toBe(3);
  });

  it("lets a forwarded client header override the configured one", async () => {
    proxy = await startProxy({
      env: { ...positional, SERVER_TOKEN: "server-secret" },
      services: [{
        name: "o",
        url: `${upstream.url}/override/{1}`,
        headers: { Authorization: "Bearer ${SERVER_TOKEN}" },
        forward_headers: ["authorization"],
      }],
    });
    expect((await get("/service/o/1")).json.headers.authorization).toBe("Bearer server-secret");
    expect((await get("/service/o/1", { Authorization: "Bearer mine" })).json.headers.authorization).toBe("Bearer mine");
  });
});

describe("responses", () => {
  it("passes upstream error statuses through with a generic body", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "e", url: `${upstream.url}/status/{1}` }] });
    const res = await get("/service/e/401");
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: "Upstream fetch failed" });
    expect(res.headers.get("x-ratelimit-remaining")).toBeNull();
  });

  it("returns 500 when the upstream is unreachable", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "down", url: `${await unusedPortUrl()}/{1}` }] });
    const res = await get("/service/down/1");
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: "Failed to fetch target" });
  });

  it("sets Content-Disposition from the last path segment, or the {filename} parameter", async () => {
    proxy = await startProxy({
      services: [
        { name: "s", url: `${upstream.url}/search/repositories?q={q}` },
        { name: "d", url: `${upstream.url}/dl/{tag}/{filename}` },
      ],
    });
    expect((await get("/service/s/q/x")).headers.get("content-disposition")).toBe('attachment; filename="repositories"');
    expect((await get("/service/d/tag/v1/filename/app.bin")).headers.get("content-disposition")).toBe('attachment; filename="app.bin"');
  });

  it("passes the upstream Content-Type through, defaulting to application/octet-stream", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "t", url: `${upstream.url}/{1}/x` }] });
    expect((await get("/service/t/echo")).headers.get("content-type")).toMatch(/^application\/json/);
    const raw = await get("/service/t/notype");
    expect(raw.headers.get("content-type")).toMatch(/^application\/octet-stream/);
    expect(raw.text).toBe("raw body");
  });

  it("returns binary bodies unchanged", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "bin", url: `${upstream.url}/binary/{1}` }] });
    const res = await fetch(`${proxy.url}/service/bin/1`);
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([0, 1, 2, 255]);
    expect(res.headers.get("content-length")).toBe("4");
  });

  it("uses chunked transfer encoding when chunked_size is set, fresh and cached", async () => {
    proxy = await startProxy({
      env: positional,
      services: [{ name: "big", url: `${upstream.url}/big/{1}`, chunked_size: 8192, cache: 60 }],
    });
    for (const expected of ["MISS", "HIT"]) {
      const res = await get("/service/big/1");
      expect(res.headers.get("x-cache")).toBe(expected);
      expect(res.headers.get("transfer-encoding")).toBe("chunked");
      expect(res.headers.get("content-length")).toBeNull();
      expect(res.text).toBe("x".repeat(100_000));
    }
  });
});

describe("CORS", () => {
  it("sends Access-Control-Allow-Origin on success and error responses", async () => {
    proxy = await startProxy({
      env: { ...positional, ALLOWED: "1=ok" },
      services: [{ name: "c", url: `${upstream.url}/cors/{1}` }, { name: "e", url: `${upstream.url}/status/{1}` }],
    });
    for (const path of ["/service/c/ok", "/service/c/denied", "/service/nope/1", "/service/e/502"]) {
      expect((await fetch(proxy.url + path)).headers.get("access-control-allow-origin"), path).toBe("*");
    }
  });

  it("answers OPTIONS preflight for services with forward_headers", async () => {
    proxy = await startProxy({
      env: positional,
      services: [
        { name: "f", url: `${upstream.url}/f/{1}`, forward_headers: ["Authorization", "X-Token"] },
        { name: "plain", url: `${upstream.url}/p/{1}` },
      ],
    });
    const res = await fetch(`${proxy.url}/service/f/1`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("authorization, x-token");
    expect(res.headers.get("access-control-max-age")).toBe("86400");

    expect((await fetch(`${proxy.url}/service/plain/1`, { method: "OPTIONS" })).status).toBe(404);
  });
});
