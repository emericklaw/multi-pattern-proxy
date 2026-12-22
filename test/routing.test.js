// Routing edge cases: how request paths are matched and split into segments. These pin down
// behaviour that depends on the router (e.g. across Express major versions), using raw HTTP
// requests so the client doesn't normalise the path first.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MODE, startProxy, tempDir } from "./helpers/proxy.js";
import { startUpstream } from "./helpers/upstream.js";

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

/** Send `method rawPath` exactly as given. Resolves { status, headers, body, json }. */
function raw(rawPath, { method = "GET", headers = {} } = {}) {
  const { hostname, port } = new URL(proxy.url);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: rawPath, method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        let json;
        try {
          json = JSON.parse(body);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, body, json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

/** The path the upstream received for a proxied request (or the error response). */
async function upstreamPath(rawPath) {
  const res = await raw(rawPath);
  return res.status === 200 ? res.json.url : `${res.status} ${res.json?.error ?? ""}`.trim();
}

describe("multi-service routes (positional)", () => {
  beforeEach(async () => {
    proxy = await startProxy({
      env: { USE_POSITIONAL_PARAMS: "true" },
      services: [
        { name: "p", url: `${upstream.url}/p/{1}/{2}` },
        { name: "one", url: `${upstream.url}/one/{1}` },
        { name: "my.svc", url: `${upstream.url}/dot/{1}` },
      ],
    });
  });

  it("treats an encoded slash in a segment as a path separator", async () => {
    expect(await upstreamPath("/service/p/a%2Fb/c")).toBe("/p/a/b/c");
    expect(await upstreamPath("/service/one/a%2Fb")).toBe("/one/a/b");
  });

  it("keeps empty segments from double slashes", async () => {
    expect(await upstreamPath("/service/p/a//b")).toBe("/p/a//b");
  });

  it("keeps a trailing slash in the captured path", async () => {
    expect(await upstreamPath("/service/p/a/b/")).toBe("/p/a/b/");
  });

  it("decodes and re-encodes unicode and special characters", async () => {
    expect(await upstreamPath("/service/p/caf%C3%A9/a%20b")).toBe("/p/caf%C3%A9/a%20b");
    expect(await upstreamPath("/service/p/a+b/c&d")).toBe("/p/a%2Bb/c%26d");
  });

  it("ignores the request query string", async () => {
    expect(await upstreamPath("/service/p/a/b?extra=1")).toBe("/p/a/b");
  });

  it("returns 400 for a service with an empty path", async () => {
    expect(await upstreamPath("/service/one/")).toBe("400 Missing required parameter: 1");
  });

  it("returns 404 for a service with no path at all", async () => {
    expect((await raw("/service/one")).status).toBe(404);
    expect((await raw("/service")).status).toBe(404);
    expect((await raw("/service/")).status).toBe(404);
  });

  it("returns 404 for paths outside /service/", async () => {
    expect((await raw("/")).status).toBe(404);
    expect((await raw("/one/a")).status).toBe(404);
  });

  it("matches the /service prefix case-insensitively, but service names exactly", async () => {
    expect(await upstreamPath("/SERVICE/one/x")).toBe("/one/x");
    expect(await upstreamPath("/service/ONE/x")).toBe("400 Invalid service");
  });

  it("accepts service names containing dots", async () => {
    expect(await upstreamPath("/service/my.svc/x")).toBe("/dot/x");
  });

  it("returns 400 for malformed percent-encoding", async () => {
    const before = upstream.requests.length;
    const res = await raw("/service/one/%E0%A4%A");
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "Bad request" });
    expect(upstream.requests.length).toBe(before);
  });

  it("answers HEAD requests with headers and no body", async () => {
    const res = await raw("/service/one/head-test", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.body).toBe("");
    expect(res.headers["x-cache"]).toBe("DISABLED");
  });

  it("does not proxy other methods", async () => {
    expect((await raw("/service/one/x", { method: "POST" })).status).toBe(404);
    expect((await raw("/service/one/x", { method: "DELETE" })).status).toBe(404);
  });
});

describe("multi-service routes (named)", () => {
  beforeEach(async () => {
    proxy = await startProxy({ services: [{ name: "n", url: `${upstream.url}/n/{a}/{path}` }] });
  });

  it("splits encoded slashes into separate key/value segments", async () => {
    // "a%2F1" decodes to "a/1", which becomes the key "a" and value "1"
    expect(await upstreamPath("/service/n/a%2F1/path-last/x/y")).toBe("/n/1/x/y");
  });

  it("captures a trailing slash with <key>-last", async () => {
    expect(await upstreamPath("/service/n/a/1/path-last/x/")).toBe("/n/1/x/");
  });
});

describe("single URL_PATTERN routes", () => {
  beforeEach(async () => {
    proxy = await startProxy({ env: { USE_POSITIONAL_PARAMS: "true", URL_PATTERN: `${upstream.url}/s/{1}/{2}` } });
  });

  it("drops empty segments", async () => {
    expect(await upstreamPath("//a//b/")).toBe("/s/a/b");
  });

  it("treats an encoded slash as a separator", async () => {
    expect(await upstreamPath("/a%2Fb")).toBe("/s/a/b");
  });

  it("serves paths that start with 'service'", async () => {
    expect(await upstreamPath("/service/x")).toBe("/s/service/x");
  });

  it("returns 400 Path required for '/' and for a path of only slashes", async () => {
    expect(await upstreamPath("/")).toBe("400 Path required");
    expect(await upstreamPath("///")).toBe("400 Missing required parameter: 1");
  });
});

describe("other routes", () => {
  it("returns 404 for the cache API without a service name", async () => {
    proxy = await startProxy({ env: { CACHE_API_KEY: "k" }, services: [{ name: "a", url: `${upstream.url}/{x}` }] });
    expect((await raw("/invalidate-cache/", { method: "DELETE", headers: { Authorization: "Bearer k" } })).status).toBe(404);
    expect((await raw("/invalidate-cache/a/extra", { method: "DELETE", headers: { Authorization: "Bearer k" } })).status).toBe(404);
  });

  it("answers OPTIONS preflight only under /service/<name>/", async () => {
    proxy = await startProxy({ services: [{ name: "f", url: `${upstream.url}/{x}`, forward_headers: ["Authorization"] }] });
    expect((await raw("/service/f/x/1", { method: "OPTIONS" })).status).toBe(204);
    expect((await raw("/service/f/", { method: "OPTIONS" })).status).toBe(204);
    expect((await raw("/service/f", { method: "OPTIONS" })).status).not.toBe(204);
  });
});

describe("unexpected errors", () => {
  // Needs a custom cache directory, which only the in-process mode supports
  it.skipIf(MODE === "spawn")("returns a JSON 500 without a stack trace, and keeps serving", async () => {
    // A regular file where the cache directory should be, so creating /<cache>/<service> fails
    const notADir = path.join(tempDir(), "file");
    fs.writeFileSync(notADir, "");
    proxy = await startProxy({
      env: { USE_POSITIONAL_PARAMS: "true" },
      cacheDir: notADir,
      services: [
        { name: "cached", url: `${upstream.url}/err-cached/{1}`, cache: 60 },
        { name: "plain", url: `${upstream.url}/err-plain/{1}` },
      ],
    });

    const res = await raw("/service/cached/1");
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: "Internal server error" });
    expect(res.body).not.toMatch(/ENOTDIR|at .*\.js/);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(proxy.logs()).toContain("💥 Unhandled error for GET /service/cached/1:");

    // The server is still up
    expect(await upstreamPath("/service/plain/ok")).toBe("/err-plain/ok");
  });
});
