// Byte ranges (resuming downloads), from the cache and from the upstream.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ifRangeMatches, isSingleRange, parseRange } from "../src/range.js";
import { startProxy } from "./helpers/proxy.js";
import { RANGED_BODY, startUpstream } from "./helpers/upstream.js";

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

async function get(urlPath, headers = {}, method = "GET") {
  const res = await fetch(proxy.url + urlPath, { headers, method });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
}

/** Upstream requests for a path, with the range-related headers they carried. */
function upstreamRangeHeaders(urlPath) {
  return upstream.requests
    .filter((r) => r.url === urlPath)
    .map((r) => ({ range: r.headers.range, ifRange: r.headers["if-range"], acceptEncoding: r.headers["accept-encoding"] }));
}

describe("parseRange", () => {
  it.each([
    ["bytes=0-99", { start: 0, end: 99 }],
    ["bytes=100-", { start: 100, end: 999 }],
    ["bytes=-100", { start: 900, end: 999 }],
    ["bytes=-5000", { start: 0, end: 999 }],
    ["bytes=990-5000", { start: 990, end: 999 }],
    [" Bytes=5-5 ", { start: 5, end: 5 }],
    ["bytes=1000-", { unsatisfiable: true }],
    ["bytes=-0", { unsatisfiable: true }],
    ["bytes=0-1,5-6", null],
    ["bytes=9-1", null],
    ["bytes=-", null],
    ["items=0-1", null],
    ["bytes=a-b", null],
    [undefined, null],
  ])("%j of 1000 bytes -> %j", (header, expected) => {
    expect(parseRange(header, 1000)).toEqual(expected);
  });

  it("treats every range of an empty file as unsatisfiable", () => {
    expect(parseRange("bytes=0-", 0)).toEqual({ unsatisfiable: true });
  });

  it("recognises single ranges without knowing the size", () => {
    expect(isSingleRange("bytes=5-")).toBe(true);
    expect(isSingleRange("bytes=0-1,2-3")).toBe(false);
  });
});

describe("ifRangeMatches", () => {
  const file = { etag: '"r1"', lastModified: "Tue, 01 Dec 2026 10:00:00 GMT" };
  it("matches a strong ETag or the exact Last-Modified date", () => {
    expect(ifRangeMatches(undefined, file)).toBe(true);
    expect(ifRangeMatches('"r1"', file)).toBe(true);
    expect(ifRangeMatches("Tue, 01 Dec 2026 10:00:00 GMT", file)).toBe(true);
    expect(ifRangeMatches('"r0"', file)).toBe(false);
    expect(ifRangeMatches('W/"r1"', file)).toBe(false);
    expect(ifRangeMatches('"r1"', { etag: 'W/"r1"' })).toBe(false);
    expect(ifRangeMatches("Wed, 02 Dec 2026 10:00:00 GMT", file)).toBe(false);
    expect(ifRangeMatches('"r1"', {})).toBe(false);
  });
});

describe("ranges from the upstream (not cached)", () => {
  it("forwards the range uncompressed and relays the 206", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "r", url: `${upstream.url}/ranged/fwd-{1}` }] });
    const full = await get("/service/r/1");
    expect(full.status).toBe(200);
    expect(full.headers.get("accept-ranges")).toBe("bytes");

    const res = await get("/service/r/1", { Range: "bytes=100-199" });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 100-199/1000");
    expect(res.headers.get("content-length")).toBe("100");
    expect(res.body.equals(RANGED_BODY.subarray(100, 200))).toBe(true);
    expect(upstreamRangeHeaders("/ranged/fwd-1").at(-1)).toEqual({ range: "bytes=100-199", ifRange: undefined, acceptEncoding: "identity" });
  });

  it("resumes an interrupted download", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "r", url: `${upstream.url}/ranged/resume-{1}` }] });
    const first = RANGED_BODY.subarray(0, 400); // what the client got before the connection dropped
    const rest = await get("/service/r/1", { Range: `bytes=${first.length}-` });
    expect(rest.status).toBe(206);
    expect(Buffer.concat([first, rest.body]).equals(RANGED_BODY)).toBe(true);
  });

  it("relays 416 for a range past the end", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "r", url: `${upstream.url}/ranged/416-{1}` }] });
    const res = await get("/service/r/1", { Range: "bytes=5000-" });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */1000");
    expect(JSON.parse(res.body)).toEqual({ error: "Range not satisfiable" });
  });

  it("forwards If-Range, and sends the whole file when the upstream's version has changed", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "r", url: `${upstream.url}/ranged/ifr-{1}` }] });
    expect((await get("/service/r/1", { Range: "bytes=10-19", "If-Range": '"r1"' })).status).toBe(206);
    const changed = await get("/service/r/1", { Range: "bytes=10-19", "If-Range": '"old"' });
    expect(changed.status).toBe(200);
    expect(changed.body.equals(RANGED_BODY)).toBe(true);
    expect(upstreamRangeHeaders("/ranged/ifr-1").map((h) => h.ifRange)).toEqual(['"r1"', '"old"']);
  });

  it("sends the whole file for multiple ranges, without asking the upstream for them", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "r", url: `${upstream.url}/ranged/multi-{1}` }] });
    const res = await get("/service/r/1", { Range: "bytes=0-1,5-6" });
    expect(res.status).toBe(200);
    expect(res.body.equals(RANGED_BODY)).toBe(true);
    expect(upstreamRangeHeaders("/ranged/multi-1")[0].range).toBeUndefined();
  });

  it("sends the whole file when the upstream doesn't support ranges", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "b", url: `${upstream.url}/big/norange-{1}` }] });
    const res = await get("/service/b/1", { Range: "bytes=0-9" });
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(100_000);
    expect(res.headers.get("accept-ranges")).toBeNull();
  });

  it("rejects a compressed partial response, which can't be relayed correctly", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "g", url: `${upstream.url}/gzrange/{1}` }] });
    const res = await get("/service/g/1", { Range: "bytes=0-9" });
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body)).toEqual({ error: "Invalid partial response from upstream" });
  });

  it("doesn't cache a partial response from the upstream", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "r", url: `${upstream.url}/ranged/nocache-{1}`, cache: 60 }] });
    const partial = await get("/service/r/1", { Range: "bytes=0-9" });
    expect(partial.status).toBe(206);
    expect(partial.body.length).toBe(10);

    const full = await get("/service/r/1");
    expect(full.headers.get("x-cache")).toBe("MISS");
    expect(full.body.equals(RANGED_BODY)).toBe(true);
    expect((await get("/service/r/1")).headers.get("x-cache")).toBe("HIT");
  });
});

describe("ranges from the cache", () => {
  async function cachedProxy(name, extra = {}) {
    proxy = await startProxy({ env: positional, services: [{ name: "r", url: `${upstream.url}/ranged/${name}-{1}`, cache: 60, ...extra }] });
    const full = await get("/service/r/1");
    expect(full.headers.get("x-cache")).toBe("MISS");
    return `/ranged/${name}-1`;
  }

  it("serves ranges from the cached file without contacting the upstream", async () => {
    const upstreamPath = await cachedProxy("hit");
    for (const [range, start, end] of [
      ["bytes=100-199", 100, 199],
      ["bytes=990-", 990, 999],
      ["bytes=-5", 995, 999],
      ["bytes=0-0", 0, 0],
    ]) {
      const res = await get("/service/r/1", { Range: range });
      expect(res.status, range).toBe(206);
      expect(res.headers.get("x-cache")).toBe("HIT");
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/1000`);
      expect(res.headers.get("content-length")).toBe(String(end - start + 1));
      expect(res.body.equals(RANGED_BODY.subarray(start, end + 1))).toBe(true);
    }
    expect(upstream.hits(upstreamPath)).toBe(1);
  });

  it("advertises Accept-Ranges on full cached responses", async () => {
    await cachedProxy("adv");
    const res = await get("/service/r/1");
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
  });

  it("answers 416 for a range past the end of the cached file", async () => {
    await cachedProxy("c416");
    const res = await get("/service/r/1", { Range: "bytes=1000-" });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */1000");
    expect(res.headers.get("content-disposition")).toBeNull();
    expect(JSON.parse(res.body)).toEqual({ error: "Range not satisfiable" });
  });

  it("checks If-Range against the cached copy's ETag", async () => {
    await cachedProxy("cifr");
    expect((await get("/service/r/1", { Range: "bytes=0-9", "If-Range": '"r1"' })).status).toBe(206);
    for (const ifRange of ['"old"', 'W/"r1"']) {
      const res = await get("/service/r/1", { Range: "bytes=0-9", "If-Range": ifRange });
      expect(res.status, ifRange).toBe(200);
      expect(res.body.equals(RANGED_BODY)).toBe(true);
    }
  });

  it("sends the whole file for multiple or invalid ranges", async () => {
    await cachedProxy("cmulti");
    for (const range of ["bytes=0-1,5-6", "bytes=9-1", "items=0-5"]) {
      const res = await get("/service/r/1", { Range: range });
      expect(res.status, range).toBe(200);
      expect(res.body.length).toBe(1000);
    }
  });

  it("ignores Range on HEAD requests", async () => {
    await cachedProxy("chead");
    const res = await get("/service/r/1", { Range: "bytes=0-9" }, "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("1000");
  });

  it("serves ranges in exact chunks when chunked_size is set", async () => {
    await cachedProxy("cchunk", { chunked_size: 64 });
    const res = await get("/service/r/1", { Range: "bytes=500-" });
    expect(res.status).toBe(206);
    expect(res.headers.get("transfer-encoding")).toBe("chunked");
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.body.equals(RANGED_BODY.subarray(500))).toBe(true);
  });
});
