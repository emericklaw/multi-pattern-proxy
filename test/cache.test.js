import fs from "node:fs";
import { text } from "node:stream/consumers";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCache } from "../src/cache.js";
import { tempDir } from "./helpers/proxy.js";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function makeCache(timeouts = { svc: 60 }) {
  const dir = tempDir("mpp-cache-unit-");
  return { dir, cache: createCache({ dir, timeouts, logger }) };
}

/** Make a cache entry look `seconds` old. */
function age(filePaths, seconds) {
  const t = new Date(Date.now() - seconds * 1000);
  fs.utimesSync(filePaths.metadata, t, t);
}

afterEach(() => vi.useRealTimers());

describe("createCache", () => {
  it("keys entries by the MD5 of the target URL", () => {
    const { cache } = makeCache();
    expect(cache.keyFor("https://x/a")).toMatch(/^[0-9a-f]{32}$/);
    expect(cache.keyFor("https://x/a")).toBe(cache.keyFor("https://x/a"));
    expect(cache.keyFor("https://x/a")).not.toBe(cache.keyFor("https://x/b"));
  });

  it("stores files under <dir>/<service>/", () => {
    const { dir, cache } = makeCache();
    const p = cache.paths("svc", "abc");
    expect(p).toEqual({ content: path.join(dir, "svc", "abc.cache"), metadata: path.join(dir, "svc", "abc.meta") });
    expect(fs.existsSync(path.join(dir, "svc"))).toBe(true);
  });

  it("writes and reads back content and metadata", async () => {
    const { cache } = makeCache();
    const p = cache.paths("svc", cache.keyFor("https://x/a"));
    cache.write(p, Buffer.from("hello"), "text/plain", { etag: "1" }, "https://x/a", "/service/svc/a");

    const { metadata, size, createStream } = cache.open(p);
    expect(size).toBe(5);
    expect(await text(createStream())).toBe("hello");
    expect(metadata).toMatchObject({ proxiedUrl: "https://x/a", requestUrl: "/service/svc/a", contentType: "text/plain", originalHeaders: { etag: "1" } });
    expect(typeof metadata.timestamp).toBe("number");
  });

  it("replaces cache files atomically, so readers never see a partly written file", async () => {
    const { dir, cache } = makeCache();
    const p = cache.paths("svc", "atomic");
    cache.write(p, Buffer.from("old content"), "text/plain");

    // A reader that opened the old file keeps seeing the complete old content
    const fd = fs.openSync(p.content, "r");
    cache.write(p, Buffer.from("new"), "text/plain");
    const buf = Buffer.alloc(32);
    const n = fs.readSync(fd, buf, 0, 32, 0);
    fs.closeSync(fd);
    expect(buf.subarray(0, n).toString()).toBe("old content");

    expect(await text(cache.open(p).createStream())).toBe("new");
    expect(fs.readdirSync(path.join(dir, "svc")).sort()).toEqual(["atomic.cache", "atomic.meta"]);
  });

  it("streams a new entry into place only when it is committed", async () => {
    const { dir, cache } = makeCache();
    const p = cache.paths("svc", "streamed");
    const writer = cache.openWriter(p);
    await writer.write(Buffer.from("hel"));
    await writer.write(Buffer.from("lo"));
    expect(cache.isValid(p, 60)).toBe(false);
    expect(fs.readdirSync(path.join(dir, "svc"))).toEqual([expect.stringMatching(/^streamed\.cache\.\d+\.[0-9a-f]+\.tmp$/)]);

    await writer.commit({ contentType: "text/plain", proxiedUrl: "https://x/s", requestUrl: "/r" });
    expect(cache.isValid(p, 60)).toBe(true);
    const entry = cache.open(p);
    expect(entry.metadata).toMatchObject({ contentType: "text/plain", proxiedUrl: "https://x/s", requestUrl: "/r" });
    expect(await text(entry.createStream())).toBe("hello");
    expect(fs.readdirSync(path.join(dir, "svc")).sort()).toEqual(["streamed.cache", "streamed.meta"]);
  });

  it("leaves no trace of an aborted entry, and keeps the previous one", async () => {
    const { dir, cache } = makeCache();
    const p = cache.paths("svc", "aborted");
    cache.write(p, Buffer.from("previous"), "text/plain");
    const writer = cache.openWriter(p);
    await writer.write(Buffer.from("partial"));
    writer.abort();
    expect(await text(cache.open(p).createStream())).toBe("previous");
    expect(fs.readdirSync(path.join(dir, "svc")).sort()).toEqual(["aborted.cache", "aborted.meta"]);
  });

  it("logs, rather than throws, when a streamed entry can't be written", async () => {
    const { cache } = makeCache();
    const writer = cache.openWriter({ content: "/nonexistent/dir/x.cache", metadata: "/nonexistent/dir/x.meta" });
    await writer.write(Buffer.from("data"));
    await writer.commit({ contentType: "text/plain" });
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/^Error writing cache files: .*ENOENT/));
  });

  it("removes temporary files abandoned for over an hour during cleanup", () => {
    const { dir, cache } = makeCache();
    const serviceDir = path.join(dir, "svc");
    cache.paths("svc", "x");
    const abandoned = path.join(serviceDir, "a.cache.1.abc.tmp");
    const live = path.join(serviceDir, "b.cache.1.def.tmp");
    fs.writeFileSync(abandoned, "x");
    fs.writeFileSync(live, "x");
    const old = new Date(Date.now() - 61 * 60 * 1000);
    fs.utimesSync(abandoned, old, old);

    cache.cleanExpired();
    expect(fs.existsSync(abandoned)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
  });

  it("treats entries as valid until the timeout passes", () => {
    const { cache } = makeCache();
    const p = cache.paths("svc", "k");
    expect(cache.isValid(p, 60)).toBe(false);
    cache.write(p, Buffer.from("x"), "text/plain");
    expect(cache.isValid(p, 60)).toBe(true);
    age(p, 61);
    expect(cache.isValid(p, 60)).toBe(false);
  });

  it("returns null and logs when cache files can't be read", () => {
    const { cache } = makeCache();
    const p = cache.paths("svc", "broken");
    fs.writeFileSync(p.metadata, "not json");
    fs.writeFileSync(p.content, "x");
    expect(cache.open(p)).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/^Error reading cache files: /));
  });

  it("invalidates every entry for a service", () => {
    const { cache } = makeCache();
    for (const k of ["a", "b"]) cache.write(cache.paths("svc", k), Buffer.from(k), "text/plain");
    expect(cache.invalidate("svc")).toEqual({ found: true, deleted: 2 });
    expect(cache.invalidate("svc")).toEqual({ found: true, deleted: 0 });
    expect(cache.invalidate("other")).toEqual({ found: false, deleted: 0 });
  });

  it("cleans only expired entries, and only for services with a timeout", () => {
    const { dir, cache } = makeCache({ svc: 60, nocache: 0 });
    const fresh = cache.paths("svc", "fresh");
    const stale = cache.paths("svc", "stale");
    const other = cache.paths("nocache", "old");
    for (const p of [fresh, stale, other]) cache.write(p, Buffer.from("x"), "text/plain");
    age(stale, 120);
    age(other, 120);
    fs.mkdirSync(path.join(dir, "unknown-service"));

    expect(cache.cleanExpired()).toBe(1);
    expect(fs.existsSync(fresh.content)).toBe(true);
    expect(fs.existsSync(stale.content) || fs.existsSync(stale.metadata)).toBe(false);
    expect(fs.existsSync(other.content)).toBe(true);
  });

  it("returns 0 when the cache directory doesn't exist", () => {
    expect(createCache({ dir: "/nonexistent/mpp-cache", timeouts: { svc: 60 }, logger }).cleanExpired()).toBe(0);
  });

  it("schedules the first cleanup after 5 minutes, then every interval", () => {
    vi.useFakeTimers();
    const { cache } = makeCache();
    const p = cache.paths("svc", "stale");
    cache.write(p, Buffer.from("x"), "text/plain");
    age(p, 120);

    const stop = cache.startScheduler(600);
    expect(logger.info).toHaveBeenCalledWith("⏰ Cache cleanup scheduler started (runs every 10 minutes)");

    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    expect(fs.existsSync(p.content)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(fs.existsSync(p.content)).toBe(false);

    cache.write(p, Buffer.from("x"), "text/plain");
    age(p, 120);
    vi.advanceTimersByTime(600 * 1000);
    expect(fs.existsSync(p.content)).toBe(false);

    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
