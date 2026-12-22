// Black-box tests of the real entry point: `node server.js` startup, configuration errors and logging.
// These always spawn the process (port 3000), so they run one at a time.
import { afterEach, describe, expect, it } from "vitest";
import { runServer, writeConfigFile } from "./helpers/proxy.js";

let running;
afterEach(async () => {
  if (running && running.child.exitCode === null) {
    await new Promise((resolve) => {
      running.child.once("exit", resolve);
      running.child.kill("SIGTERM");
    });
  }
  running = undefined;
});

async function start(env) {
  running = runServer(env);
  const result = await running.ready;
  return { ...result, output: running.output() };
}

describe("configuration errors stop startup with exit code 1", () => {
  const cases = [
    ["no configuration", {}, ["❌ Missing service configuration: set CONFIG_FILE, URL_PATTERNS or URL_PATTERN"]],
    [
      "more than one source",
      { URL_PATTERNS: "a=http://x", URL_PATTERN: "http://y" },
      ["❌ Only one of CONFIG_FILE, URL_PATTERNS or URL_PATTERN may be set (found: URL_PATTERNS, URL_PATTERN)"],
    ],
    ["invalid JSON", { URL_PATTERNS: '[{"name":' }, ["❌ URL_PATTERNS: invalid JSON - "]],
    ["a list entry that is not an object", { URL_PATTERNS: "[1]" }, ["   - service #1: must be an object"]],
    ["an empty list", { URL_PATTERNS: "[]" }, ["❌ URL_PATTERNS: no services defined"]],
    ["an invalid TRUST_PROXY", { URL_PATTERN: "http://x", TRUST_PROXY: "cloudfare" }, ['❌ TRUST_PROXY: not an IP address, CIDR range or preset: "cloudfare"']],
    ["an invalid UPSTREAM_TIMEOUT", { URL_PATTERN: "http://x", UPSTREAM_TIMEOUT: "30s" }, ['❌ UPSTREAM_TIMEOUT must be a number of seconds between 0 (no timeout) and 2147483 (got "30s")']],
    ["an unreadable CONFIG_FILE", { CONFIG_FILE: "/nonexistent/services.json" }, ["❌ CONFIG_FILE: unable to read /nonexistent/services.json - ENOENT"]],
    [
      "invalid service entries (all listed)",
      {
        URL_PATTERNS: JSON.stringify([
          { name: "ok", url: "http://x/{1}" },
          { name: "../etc", url: "http://y" },
          { name: "..", url: "http://y" },
          { name: "ok", url: "http://z" },
          { name: "c", url: "http://c", cache: "300" },
          { name: "d", url: "" },
          { name: "h", url: "http://h", headers: { "Bad Name": "v", "X-Num": 5, Authorization: "Bearer ${MISSING_TOKEN}" } },
          { name: "f", url: "http://f", forward_headers: "Authorization" },
          { name: "g", url: "http://g", forward_headers: ["ok", "bad name"] },
        ]),
      },
      [
        "❌ Invalid service configuration in URL_PATTERNS:",
        '   - service #2 ("../etc"): "name" is required',
        '   - service #3 (".."): "name" is required',
        '   - service #4 ("ok"): duplicate service name',
        '   - service #5 ("c"): "cache" must be a non-negative integer',
        '   - service #6 ("d"): "url" is required and must be a non-empty string',
        '   - service #7 ("h"): invalid header name "Bad Name"',
        '   - service #7 ("h"): header "X-Num" must be a string',
        '   - service #7 ("h"): header "Authorization" references unset environment variable(s): MISSING_TOKEN',
        '   - service #8 ("f"): "forward_headers" must be an array of header names',
        '   - service #9 ("g"): invalid forward_headers entry "bad name"',
      ],
    ],
  ];

  it.each(cases)("%s", async (_name, env, expected) => {
    const { exitCode, output } = await start(env);
    expect(exitCode).toBe(1);
    for (const line of expected) expect(output).toContain(line);
  });

  it("rejects a non-array JSON config file", async () => {
    const { exitCode, output } = await start({ CONFIG_FILE: writeConfigFile({ services: [] }) });
    expect(exitCode).toBe(1);
    expect(output).toContain("expected a JSON array of services, got object");
  });
});

describe("startup log", () => {
  it("describes the configuration without revealing secrets", async () => {
    const file = writeConfigFile([
      {
        name: "gs",
        url: "https://api.github.com/search/repositories?q={1}&page={2}",
        cache: 60,
        headers: { Authorization: "Bearer ${GH_TOKEN}", Accept: "application/json" },
        forward_headers: ["Authorization"],
        forward_query: ["sort", "order"],
        extra: true,
      },
      { name: "dl", url: "https://example.com/{1}", chunked_size: 4096, forward_query: true },
    ]);
    const { exitCode, output } = await start({
      CONFIG_FILE: file,
      USE_POSITIONAL_PARAMS: "true",
      GH_TOKEN: "ghp_SECRET",
      CACHE_API_KEY: "abcd-secret-key",
      ALLOWED: "1=twbs*",
      APP_VERSION: "9.9.9",
    });
    expect(exitCode).toBeUndefined();

    for (const line of [
      "✅ Proxy running on port 3000",
      "🏷️  Version: 9.9.9",
      `🗂️  Service configuration: CONFIG_FILE (${file})`,
      "🔢 Parameter mode: Positional ({1}, {2}, {3}, ...)",
      `⚠️  CONFIG_FILE (${file}): service #1 ("gs") has unknown field(s) ignored: extra`,
      "🔐 Cache management API key: abcd***",
      'curl -X DELETE http://localhost:3000/invalidate-cache/gs -H "Authorization: Bearer abcd***"',
      "⏰ Cache cleanup scheduler started (runs every 30 minutes)",
      "⏱️  Upstream timeout: 30 seconds without data",
      "🌐 Trusted proxies: none (client IP is the connecting address; X-Forwarded-For is ignored)",
      "     URL pattern: https://api.github.com/search/repositories?q={1}&page={2}",
      "     Cache timeout: 60 seconds",
      "     Forwarded client headers: authorization (requests sending these bypass the cache)",
      "     Forwarded query parameters: sort, order (each combination is cached separately)",
      "     Forwarded query parameters: all\n",
      "       Authorization: Bearer ${GH_TOKEN}",
      "       Accept: *** (literal value)",
      "     Example URL: /service/gs/<value1>/<value2>",
      "     Chunked size: 4096 bytes",
      "  🔸 Rule 1: 1=^twbs.*$",
    ]) {
      expect(output).toContain(line);
    }
    expect(output).not.toContain("ghp_SECRET");
    expect(output).not.toContain("abcd-secret-key");
  });

  it("describes legacy and single-pattern sources", async () => {
    let { output } = await start({ URL_PATTERNS: "a=http://x/{owner}?q={q}|cache:30" });
    expect(output).toContain("🗂️  Service configuration: URL_PATTERNS (legacy string format)");
    expect(output).toContain("     URL pattern: http://x/{owner}?q={q}");
    expect(output).toContain("     Cache timeout: 30 seconds");
    await new Promise((resolve) => {
      running.child.once("exit", resolve);
      running.child.kill("SIGTERM");
    });

    ({ output } = await start({ URL_PATTERN: "http://x/{a}" }));
    expect(output).toContain("🗂️  Service configuration: URL_PATTERN (single pattern)");
    expect(output).toContain("  🔸 DEFAULT:");
    expect(output).toContain("🚫 Cache management disabled (no CACHE_API_KEY provided)");
    expect(output).toContain("🛡️  Allow-list: All requests allowed (no restrictions)");
  });

  it("describes the upstream timeout and trusted proxies", async () => {
    let { output } = await start({ URL_PATTERN: "http://x/{a}", UPSTREAM_TIMEOUT: "0", TRUST_PROXY: "loopback, cloudflare" });
    expect(output).toContain("⏱️  Upstream timeout: disabled");
    expect(output).toContain("🌐 Trusted proxies: loopback, cloudflare");
    expect(output).not.toContain("TRUST_PROXY=true");
    await new Promise((resolve) => {
      running.child.once("exit", resolve);
      running.child.kill("SIGTERM");
    });

    ({ output } = await start({ URL_PATTERN: "http://x/{a}", TRUST_PROXY: "true" }));
    expect(output).toContain("🌐 Trusted proxies: true");
    expect(output).toContain("[WARN] ⚠️  TRUST_PROXY=true believes X-Forwarded-For from any client");
  });

  it("redacts credentials in TRACE request logs", async () => {
    const { exitCode } = await start({ URL_PATTERNS: JSON.stringify([{ name: "s", url: "http://127.0.0.1:1/{a}" }]), LOG_LEVEL: "TRACE" });
    expect(exitCode).toBeUndefined();
    await fetch("http://127.0.0.1:3000/service/s/a/1", {
      headers: { Authorization: "Bearer TRACE-SECRET", Cookie: "sid=COOKIE-SECRET", "X-Visible": "shown" },
    });
    await new Promise((r) => setTimeout(r, 200)); // let the log line arrive over the pipe
    const output = running.output();
    expect(output).toContain("authorization: '***'");
    expect(output).toContain("cookie: '***'");
    expect(output).toContain("'x-visible': 'shown'");
    expect(output).not.toContain("TRACE-SECRET");
    expect(output).not.toContain("COOKIE-SECRET");
  });
});
