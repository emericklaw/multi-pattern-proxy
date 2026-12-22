// Streaming responses, the upstream idle timeout, HEAD requests and conditional (304) responses.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createChunker, usableContentLength } from "../src/proxy.js";
import { startProxy } from "./helpers/proxy.js";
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

const positional = { USE_POSITIONAL_PARAMS: "true" };

async function get(urlPath, { headers = {}, method = "GET" } = {}) {
  const res = await fetch(proxy.url + urlPath, { headers, method });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}

/**
 * A raw GET that reports how the response ended. `onData(received, req)` sees each chunk as it arrives.
 * Resolves { status, headers, body, complete } (complete is false if the connection was cut off).
 */
function rawGet(urlPath, onData = () => {}, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(proxy.url + urlPath, { headers }, (res) => {
      const chunks = [];
      let received = 0;
      res.on("data", (chunk) => {
        chunks.push(chunk);
        received += chunk.length;
        onData(received, req);
      });
      const done = () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete: res.complete });
      res.on("end", done);
      res.on("aborted", done);
      res.on("error", done);
    });
    req.on("error", reject);
  });
}

/** Wait until `condition()` is true, or fail after `ms`. */
async function waitFor(condition, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function tempFilesIn(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")) : [];
}

describe("upstream timeout", () => {
  it("returns 504 when the upstream doesn't respond", async () => {
    proxy = await startProxy({ env: { ...positional, UPSTREAM_TIMEOUT: "0.3" }, services: [{ name: "h", url: `${upstream.url}/hang/{1}` }] });
    const started = Date.now();
    const res = await get("/service/h/1");
    expect(res.status).toBe(504);
    expect(res.json).toEqual({ error: "Upstream timed out" });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(proxy.logs()).toContain("⏱️ Upstream sent no data for 0.3s");
  });

  it("returns 504 when a small response stops part way, before anything was sent", async () => {
    proxy = await startProxy({ env: { ...positional, UPSTREAM_TIMEOUT: "0.3" }, services: [{ name: "s", url: `${upstream.url}/stall/0/{1}`, cache: 60 }] });
    const res = await get("/service/s/1");
    expect(res.status).toBe(504);
    expect(res.json).toEqual({ error: "Upstream timed out" });
    expect(res.headers.get("x-cache")).toBeNull();
  });

  it("cuts off a streamed response when the upstream stops sending", async () => {
    proxy = await startProxy({ env: { ...positional, UPSTREAM_TIMEOUT: "0.3" }, services: [{ name: "s", url: `${upstream.url}/stall/1000/{1}` }] });
    const res = await rawGet("/service/s/1");
    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe("1000");
    expect(res.body.toString()).toBe("partial");
    expect(res.complete).toBe(false);
  });

  it("caches nothing from a response that stopped part way", async () => {
    proxy = await startProxy({ env: { ...positional, UPSTREAM_TIMEOUT: "0.3" }, services: [{ name: "s", url: `${upstream.url}/stall/1000/{1}`, cache: 60 }] });
    const res = await rawGet("/service/s/1");
    expect(res.body.toString()).toBe("partial");
    expect(res.complete).toBe(false);
    expect(tempFilesIn(path.join(proxy.cacheDir, "s"))).toEqual([]);
    expect((await rawGet("/service/s/1")).headers["x-cache"]).toBe("MISS");
  });

  it("doesn't time out a slow upstream that keeps sending data", async () => {
    proxy = await startProxy({ env: { ...positional, UPSTREAM_TIMEOUT: "0.5" }, services: [{ name: "d", url: `${upstream.url}/drip/{1}/{2}` }] });
    // 8 bytes, 150ms apart: 1.2s in total, but never 0.5s without data
    const res = await get("/service/d/8/150");
    expect(res.status).toBe(200);
    expect(res.text).toBe("abcdefgh");
  });
});

describe("streaming", () => {
  it.each([0, 60])("sends data before the upstream has finished (cache: %i)", async (cache) => {
    const name = `stream-${cache}`;
    proxy = await startProxy({ env: positional, services: [{ name: "g", url: `${upstream.url}/gate/{1}`, cache }] });
    // The upstream sends half the body, then waits: the client must receive data before it continues
    const res = await rawGet(`/service/g/${name}`, (received) => {
      if (received >= 128 * 1024) upstream.release(name);
    });
    expect(res.complete).toBe(true);
    expect(res.headers["content-length"]).toBe(String(512 * 1024));
    expect(res.body.length).toBe(512 * 1024);
    expect(res.body.subarray(-1).toString()).toBe("b");

    if (cache) {
      const again = await rawGet(`/service/g/${name}`);
      expect(again.headers["x-cache"]).toBe("HIT");
      expect(again.body.equals(res.body)).toBe(true);
    }
  });

  it("sends a Content-Length for small responses that arrive without one", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "u", url: `${upstream.url}/unsized/{1}` }] });
    const res = await rawGet("/service/u/1000");
    expect(res.headers["content-length"]).toBe("1000");
    expect(res.body.length).toBe(1000);
  });

  it("streams large responses that arrive without a Content-Length using chunked encoding", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "u", url: `${upstream.url}/unsized/{1}`, cache: 60 }] });
    const size = 3 * 1024 * 1024;
    const res = await rawGet(`/service/u/${size}`);
    expect(res.headers["content-length"]).toBeUndefined();
    expect(res.headers["transfer-encoding"]).toBe("chunked");
    expect(res.body.length).toBe(size);
    expect(res.body.every((b) => b === 117)).toBe(true); // "u"

    // The cached copy knows its size
    const hit = await rawGet(`/service/u/${size}`);
    expect(hit.headers["x-cache"]).toBe("HIT");
    expect(hit.headers["content-length"]).toBe(String(size));
    expect(hit.body.equals(res.body)).toBe(true);
  });

  it("stops the upstream download when the client disconnects, and caches nothing", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "g", url: `${upstream.url}/gate/{1}`, cache: 60 }] });
    const res = await rawGet("/service/g/disconnect", (received, req) => {
      if (received > 0) req.destroy();
    });
    expect(res.complete).toBe(false);
    await waitFor(() => upstream.aborted.some((u) => u === "/gate/disconnect"));
    await waitFor(() => proxy.logs().includes("🔌 Client disconnected"));

    expect(tempFilesIn(path.join(proxy.cacheDir, "g"))).toEqual([]);
    upstream.release("disconnect");
    expect((await rawGet("/service/g/disconnect")).headers["x-cache"]).toBe("MISS");
  });
});

describe("HEAD requests", () => {
  it("ask the upstream for headers only, and aren't cached", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "b", url: `${upstream.url}/big/head-{1}`, cache: 60 }] });
    const res = await get("/service/b/1", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("100000");
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(res.text).toBe("");
    expect(upstream.requests.filter((r) => r.url === "/big/head-1").map((r) => r.method)).toEqual(["HEAD"]);

    expect((await get("/service/b/1")).headers.get("x-cache")).toBe("MISS");
  });

  it("are answered from the cache without contacting the upstream", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "b", url: `${upstream.url}/big/headhit-{1}`, cache: 60 }] });
    await get("/service/b/1");
    const res = await get("/service/b/1", { method: "HEAD" });
    expect(res.headers.get("x-cache")).toBe("HIT");
    expect(res.headers.get("content-length")).toBe("100000");
    expect(res.text).toBe("");
    expect(upstream.hits("/big/headhit-1")).toBe(1);
  });
});

describe("conditional requests", () => {
  // Raw requests: fetch adds "Cache-Control: no-cache" to conditional requests, which (rightly) disables 304s
  const revalidate = (urlPath, etag) => rawGet(urlPath, undefined, { "If-None-Match": etag });

  it("pass ETag and Last-Modified through, and answer a matching If-None-Match with 304", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "e", url: `${upstream.url}/etag/{1}` }] });
    const res = await get("/service/e/1");
    expect(res.headers.get("etag")).toBe('"v1"');
    expect(res.headers.get("last-modified")).toBe("Tue, 01 Dec 2026 10:00:00 GMT");

    const notModified = await revalidate("/service/e/1", '"v1"');
    expect(notModified.status).toBe(304);
    expect(notModified.body.length).toBe(0);
    expect((await revalidate("/service/e/1", '"v0"')).body.toString()).toBe("versioned");
  });

  it("are answered from the cache, and a 304 on a miss still fills the cache", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "e", url: `${upstream.url}/etag/cached-{1}`, cache: 60 }] });
    const miss = await revalidate("/service/e/1", '"v1"');
    expect(miss.status).toBe(304);
    expect(miss.headers["x-cache"]).toBe("MISS");
    // The 304 is sent straight away; the body carries on downloading into the cache
    await waitFor(() => proxy.logs().includes("not modified (cached"));

    const hit = await get("/service/e/1");
    expect(hit.headers.get("x-cache")).toBe("HIT");
    expect(hit.text).toBe("versioned");

    const hitNotModified = await revalidate("/service/e/1", '"v1"');
    expect(hitNotModified.status).toBe(304);
    expect(hitNotModified.headers["x-cache"]).toBe("HIT");
    expect(upstream.hits("/etag/cached-1")).toBe(1);
  });
});

describe("usableContentLength", () => {
  const h = (obj) => new Headers(obj);
  it("uses Content-Length only when the body isn't encoded", () => {
    expect(usableContentLength(h({ "content-length": "42" }))).toBe(42);
    expect(usableContentLength(h({ "content-length": "42", "content-encoding": "identity" }))).toBe(42);
    expect(usableContentLength(h({ "content-length": "42", "content-encoding": "gzip" }))).toBeNull();
    expect(usableContentLength(h({}))).toBeNull();
  });
});

describe("createChunker", () => {
  it("splits and joins data into pieces of exactly the chunk size", () => {
    const chunker = createChunker(4);
    const sizes = [];
    for (const input of ["ab", "cdefghij", "k", "lmnop"]) sizes.push(...chunker.push(Buffer.from(input)).map((b) => b.toString()));
    sizes.push(...chunker.flush().map((b) => b.toString()));
    expect(sizes).toEqual(["abcd", "efgh", "ijkl", "mnop"]);
    expect(chunker.flush()).toEqual([]);
  });
});
