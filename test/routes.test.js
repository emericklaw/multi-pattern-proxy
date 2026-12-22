// Cache management endpoints and access logging, over HTTP.
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startProxy, tempDir } from "./helpers/proxy.js";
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

const KEY = "test-cache-key-123";
const positional = { USE_POSITIONAL_PARAMS: "true" };

/** A request that finishes only once the whole response has arrived, so requests run strictly one after another. */
function request(url, options) {
  return fetch(url, options).then((res) => res.text());
}

function admin(method, path, key) {
  const headers = key === undefined ? {} : { Authorization: key };
  return fetch(proxy.url + path, { method, headers }).then(async (res) => ({ status: res.status, json: await res.json().catch(() => undefined) }));
}

describe("cache management endpoints", () => {
  it("are not registered without CACHE_API_KEY", async () => {
    proxy = await startProxy({ env: positional, services: [{ name: "c", url: `${upstream.url}/{1}`, cache: 60 }] });
    expect((await admin("DELETE", "/invalidate-cache/c", `Bearer ${KEY}`)).status).toBe(404);
    expect((await admin("POST", "/cleanup-cache", `Bearer ${KEY}`)).status).toBe(404);
  });

  it("reject missing, malformed and wrong keys", async () => {
    proxy = await startProxy({ env: { ...positional, CACHE_API_KEY: KEY }, services: [{ name: "c", url: `${upstream.url}/{1}` }] });
    for (const [method, url] of [["DELETE", "/invalidate-cache/c"], ["POST", "/cleanup-cache"]]) {
      expect(await admin(method, url)).toEqual({ status: 401, json: { error: "Missing or invalid Authorization header" } });
      expect(await admin(method, url, KEY)).toEqual({ status: 401, json: { error: "Missing or invalid Authorization header" } });
      expect(await admin(method, url, "Bearer wrong")).toEqual({ status: 401, json: { error: "Invalid API key" } });
    }
  });

  it("invalidates a service's cached files", async () => {
    proxy = await startProxy({
      env: { ...positional, CACHE_API_KEY: KEY },
      services: [{ name: "c", url: `${upstream.url}/inv/{1}`, cache: 60 }, { name: "empty", url: `${upstream.url}/{1}`, cache: 60 }],
    });
    await request(`${proxy.url}/service/c/1`);
    await request(`${proxy.url}/service/c/2`);
    expect((await fetch(`${proxy.url}/service/c/1`)).headers.get("x-cache")).toBe("HIT");

    expect(await admin("DELETE", "/invalidate-cache/c", `Bearer ${KEY}`)).toEqual({
      status: 200,
      json: { success: true, message: "Invalidated 2 cache files for service: c", deletedFiles: 2 },
    });
    expect((await fetch(`${proxy.url}/service/c/1`)).headers.get("x-cache")).toBe("MISS");

    expect(await admin("DELETE", "/invalidate-cache/empty", `Bearer ${KEY}`)).toEqual({
      status: 200,
      json: { success: true, message: "No cache files found for service: empty", deletedFiles: 0 },
    });
    expect((await admin("DELETE", "/invalidate-cache/nope", `Bearer ${KEY}`)).status).toBe(400);
  });

  it("runs a manual cleanup", async () => {
    proxy = await startProxy({ env: { ...positional, CACHE_API_KEY: KEY }, services: [{ name: "c", url: `${upstream.url}/cl/{1}`, cache: 60 }] });
    await request(`${proxy.url}/service/c/1`);
    expect(await admin("POST", "/cleanup-cache", `Bearer ${KEY}`)).toEqual({
      status: 200,
      json: { success: true, message: "Cache cleanup completed: removed 0 expired files", cleanedFiles: 0 },
    });
  });
});

describe("access logs", () => {
  async function waitForLines(file, count) {
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(file)) {
        const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
        if (lines.length >= count) return lines;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for ${count} lines in ${file}`);
  }

  it("writes JSON and text lines with cache status, without secrets", async () => {
    const dir = tempDir("mpp-logs-");
    const jsonLog = path.join(dir, "nested", "access.json");
    const textLog = path.join(dir, "access.txt");
    proxy = await startProxy({
      env: { ...positional, ACCESS_LOG_FILE_JSON: jsonLog, ACCESS_LOG_FILE_TEXT: textLog },
      services: [{ name: "s", url: `${upstream.url}/log/{1}`, cache: 60, forward_headers: ["Authorization"] }],
    });

    await request(`${proxy.url}/service/s/a`);
    await request(`${proxy.url}/service/s/a`);
    await request(`${proxy.url}/service/s/a`, { headers: { Authorization: "Bearer SECRET-TOKEN" } });
    await request(`${proxy.url}/service/nope/a`);

    const entries = (await waitForLines(jsonLog, 4)).map((l) => JSON.parse(l));
    expect(entries.map((e) => e.cache)).toEqual(["MISS", "HIT", "BYPASS", undefined]);
    expect(entries[0]).toMatchObject({
      method: "GET",
      path: "/service/s/a",
      status: 200,
      service: "s",
      params: { 1: "a" },
      targetUrl: `${upstream.url}/log/a`,
    });
    expect(typeof entries[0].durationMs).toBe("number");
    expect(entries[0].bytes).toBeGreaterThan(0);
    expect(entries[3]).toMatchObject({ status: 400, path: "/service/nope/a" });
    expect(entries[3].service).toBeUndefined();

    const text = await waitForLines(textLog, 4);
    expect(text[0]).toMatch(/^\[\S+\] 200 GET \/service\/s\/a \S+ \d+B \d+ms cache=MISS service=s target=http:\/\/127\.0\.0\.1:\d+\/log\/a$/);
    expect(text[3]).toMatch(/ 400 GET \/service\/nope\/a \S+ -B \d+ms cache=- service=- target=-$/);

    for (const file of [jsonLog, textLog]) expect(fs.readFileSync(file, "utf8")).not.toContain("SECRET-TOKEN");
  });

  describe("client IP", () => {
    // The test client connects from 127.0.0.1 (or ::ffff:127.0.0.1 when the server listens on all interfaces)
    const LOCAL = /^(::ffff:)?127\.0\.0\.1$/;
    const cases = [
      [undefined, LOCAL],
      ["loopback", "203.0.113.9"],
      ["1", "203.0.113.9"],
      ["127.0.0.1, ::1", "203.0.113.9"],
      ["true", "198.51.100.7"],
      ["cloudflare", LOCAL],
      ["10.0.0.0/8", LOCAL],
    ];

    it.each(cases)("with TRUST_PROXY=%j it is %s", async (trustProxy, expected) => {
      const jsonLog = path.join(tempDir("mpp-logs-"), "access.json");
      const env = { ...positional, ACCESS_LOG_FILE_JSON: jsonLog };
      if (trustProxy !== undefined) env.TRUST_PROXY = trustProxy;
      proxy = await startProxy({ env, services: [{ name: "s", url: `${upstream.url}/ip/{1}` }] });

      // The client claims an address; the load balancer appends the address it saw
      await request(`${proxy.url}/service/s/a`, { headers: { "X-Forwarded-For": "198.51.100.7, 203.0.113.9" } });
      const [entry] = (await waitForLines(jsonLog, 1)).map((l) => JSON.parse(l));
      expect(entry.ip).toMatch(expected instanceof RegExp ? expected : new RegExp(`^${expected.replace(/\./g, "\\.")}$`));
    });
  });

  it("marks responses that were cut off as incomplete", async () => {
    const dir = tempDir("mpp-logs-");
    const jsonLog = path.join(dir, "access.json");
    const textLog = path.join(dir, "access.txt");
    proxy = await startProxy({
      env: { ...positional, UPSTREAM_TIMEOUT: "0.3", ACCESS_LOG_FILE_JSON: jsonLog, ACCESS_LOG_FILE_TEXT: textLog },
      services: [{ name: "s", url: `${upstream.url}/stall/1000/{1}` }],
    });
    await fetch(`${proxy.url}/service/s/a`).then((res) => res.text()).catch(() => {});

    const [entry] = (await waitForLines(jsonLog, 1)).map((l) => JSON.parse(l));
    expect(entry).toMatchObject({ status: 200, bytes: 7, incomplete: true });
    expect((await waitForLines(textLog, 1))[0]).toMatch(/ 7B \d+ms cache=DISABLED service=s target=\S+ incomplete$/);
  });
});
