// Security-relevant behaviour: path traversal, header injection, credential handling, hardening headers.
import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startProxy } from "./helpers/proxy.js";
import { startUpstream } from "./helpers/upstream.js";

let upstream;
let other; // a second upstream on a different port = a different origin
let proxy;

beforeAll(async () => {
  upstream = await startUpstream();
  other = await startUpstream();
});
afterAll(async () => {
  await upstream.close();
  await other.close();
});
afterEach(async () => {
  await proxy?.stop();
  proxy = undefined;
});

/** Raw request so the client doesn't normalise "..". */
function raw(rawPath, headers = {}) {
  const { hostname, port } = new URL(proxy.url);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: rawPath, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        let json;
        try {
          json = JSON.parse(body);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("path traversal into other upstream paths", () => {
  const traversals = [
    ["a captured path climbing out", "/service/p/twbs/x/../../../secret"],
    ["a '..' segment", "/service/p/twbs/.."],
    ["an encoded '..' segment", "/service/p/twbs/%2e%2e"],
    ["an encoded '..' with encoded slashes", "/service/p/twbs/x%2F..%2F..%2Fsecret"],
    ["a '.' segment", "/service/p/./x"],
  ];

  it.each(traversals)("rejects %s", async (_name, path) => {
    proxy = await startProxy({ env: { USE_POSITIONAL_PARAMS: "true" }, services: [{ name: "p", url: `${upstream.url}/allowed/{1}/{2}` }] });
    const before = upstream.requests.length;
    const res = await raw(path);
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "Invalid path segment" });
    expect(upstream.requests.length).toBe(before);
  });

  it("cannot bypass ALLOWED rules with '..'", async () => {
    proxy = await startProxy({
      env: { USE_POSITIONAL_PARAMS: "true", ALLOWED: "1=twbs;2=bootstrap" },
      services: [{ name: "gh", url: `${upstream.url}/repos/{1}/{2}/releases/download/{3}/{4}` }],
    });
    const before = upstream.requests.length;
    const res = await raw("/service/gh/twbs/bootstrap/v1/x/../../../../../evil/repo/releases/download/v1/payload.bin");
    expect(res.status).toBe(400);
    expect(upstream.requests.length).toBe(before);
  });

  it("rejects '..' in named mode, including <key>-last captures", async () => {
    proxy = await startProxy({ services: [{ name: "n", url: `${upstream.url}/n/{a}/{path}` }] });
    expect((await raw("/service/n/a/../path/x")).status).toBe(400);
    expect((await raw("/service/n/a/1/path-last/x/../../y")).status).toBe(400);
  });

  it("allows '..' as a value in the query string, where it has no effect on the path", async () => {
    proxy = await startProxy({ env: { USE_POSITIONAL_PARAMS: "true" }, services: [{ name: "gs", url: `${upstream.url}/search?q={1}&page={2}` }] });
    const res = await raw("/service/gs/../1");
    expect(res.status).toBe(200);
    expect(res.json.url).toBe("/search?q=..&page=1");
  });

  it("still allows dots inside names", async () => {
    proxy = await startProxy({ env: { USE_POSITIONAL_PARAMS: "true" }, services: [{ name: "p", url: `${upstream.url}/f/{1}/{2}` }] });
    const res = await raw("/service/p/v1.2.3/bootstrap-5.3.8-dist.zip");
    expect(res.status).toBe(200);
    expect(res.json.url).toBe("/f/v1.2.3/bootstrap-5.3.8-dist.zip");
    expect((await raw("/service/p/a/...hidden..")).status).toBe(200);
  });
});

describe("Content-Disposition", () => {
  it("encodes non-ASCII filenames instead of failing", async () => {
    proxy = await startProxy({ services: [{ name: "d", url: `${upstream.url}/dl/{filename}` }] });
    const res = await raw("/service/d/filename/" + encodeURIComponent("日本語 ファイル.zip"));
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="___ ____.zip"; filename*=UTF-8''${encodeURIComponent("日本語 ファイル.zip")}`,
    );
  });

  it("can't be used to inject header parameters", async () => {
    proxy = await startProxy({ services: [{ name: "d", url: `${upstream.url}/dl/{filename}` }] });
    const res = await raw("/service/d/filename/" + encodeURIComponent('a"; evil="1.zip'));
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toBe(`attachment; filename="a_; evil=_1.zip"; filename*=UTF-8''a%22%3B%20evil%3D%221.zip`);
  });

  it("keeps plain ASCII filenames unchanged", async () => {
    proxy = await startProxy({ services: [{ name: "d", url: `${upstream.url}/dl/{filename}` }] });
    expect((await raw("/service/d/filename/app-1.0.bin")).headers["content-disposition"]).toBe('attachment; filename="app-1.0.bin"');
  });
});

describe("credentials", () => {
  // The upstream answers with a 302 to a second server on another port (a different origin)
  const redirecting = (extra) => ({ name: "r", url: `${upstream.url}/redirect?to=${encodeURIComponent(`${other.url}/landed`)}&n={1}`, ...extra });

  it("does not send a forwarded token to a different origin after a redirect", async () => {
    proxy = await startProxy({ env: { USE_POSITIONAL_PARAMS: "true" }, services: [redirecting({ forward_headers: ["Authorization"] })] });
    const res = await raw("/service/r/1", { Authorization: "Bearer user-token" });
    expect(res.status).toBe(200);
    expect(res.json.url).toMatch(/^\/landed/);
    expect(other.requests.at(-1).headers.authorization).toBeUndefined();
  });

  it("does not send a configured token to a different origin after a redirect", async () => {
    proxy = await startProxy({
      env: { USE_POSITIONAL_PARAMS: "true", TOKEN: "server-token" },
      services: [redirecting({ headers: { Authorization: "Bearer ${TOKEN}" } })],
    });
    const res = await raw("/service/r/2");
    expect(res.json.url).toMatch(/^\/landed/);
    expect(upstream.requests.at(-1).headers.authorization).toBe("Bearer server-token");
    expect(other.requests.at(-1).headers.authorization).toBeUndefined();
  });

  it("rejects the cache API key regardless of length or prefix", async () => {
    proxy = await startProxy({ env: { CACHE_API_KEY: "correct-key" }, services: [{ name: "a", url: `${upstream.url}/{x}` }] });
    for (const key of ["correct-ke", "correct-key2", "CORRECT-KEY", ""]) {
      const res = await fetch(`${proxy.url}/cleanup-cache`, { method: "POST", headers: { Authorization: `Bearer ${key}` } });
      expect(res.status, key).toBe(401);
    }
    expect((await fetch(`${proxy.url}/cleanup-cache`, { method: "POST", headers: { Authorization: "Bearer correct-key" } })).status).toBe(200);
  });
});

describe("hardening headers", () => {
  it("sends nosniff and doesn't advertise Express", async () => {
    proxy = await startProxy({ env: { USE_POSITIONAL_PARAMS: "true" }, services: [{ name: "p", url: `${upstream.url}/h/{1}` }] });
    for (const path of ["/service/p/1", "/service/nope/1"]) {
      const res = await raw(path);
      expect(res.headers["x-content-type-options"], path).toBe("nosniff");
      expect(res.headers["x-powered-by"], path).toBeUndefined();
    }
  });
});
