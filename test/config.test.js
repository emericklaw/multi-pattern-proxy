import { describe, expect, it, vi } from "vitest";
import {
  CLOUDFLARE_IP_RANGES,
  ConfigError,
  describeHeaderValue,
  loadConfig,
  parseAllowed,
  parseJsonServices,
  parseLegacyPatterns,
  parseTrustProxy,
  resolveEnvRefs,
} from "../src/config.js";

/** Run fn and return the ConfigError it throws. */
function configError(fn) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err;
  }
  throw new Error("expected a ConfigError");
}

describe("loadConfig: configuration source", () => {
  it("requires exactly one source", () => {
    expect(configError(() => loadConfig({})).lines).toEqual([
      "❌ Missing service configuration: set CONFIG_FILE, URL_PATTERNS or URL_PATTERN",
    ]);
    expect(configError(() => loadConfig({ CONFIG_FILE: "/x", URL_PATTERN: "y" })).lines).toEqual([
      "❌ Only one of CONFIG_FILE, URL_PATTERNS or URL_PATTERN may be set (found: CONFIG_FILE, URL_PATTERN)",
    ]);
  });

  it("reads CONFIG_FILE through the injected reader", () => {
    const readFile = vi.fn(() => JSON.stringify([{ name: "a", url: "http://x/{1}" }]));
    const config = loadConfig({ CONFIG_FILE: "/etc/services.json" }, { readFile });
    expect(readFile).toHaveBeenCalledWith("/etc/services.json");
    expect(config.source).toBe("CONFIG_FILE (/etc/services.json)");
    expect(config.multiService).toBe(true);
    expect(config.services.a.url).toBe("http://x/{1}");
  });

  it("reports an unreadable CONFIG_FILE", () => {
    const readFile = () => {
      throw new Error("ENOENT: no such file");
    };
    expect(configError(() => loadConfig({ CONFIG_FILE: "/missing" }, { readFile })).lines).toEqual([
      "❌ CONFIG_FILE: unable to read /missing - ENOENT: no such file",
    ]);
  });

  it("parses URL_PATTERNS as JSON when it starts with '['", () => {
    const config = loadConfig({ URL_PATTERNS: '  \n [{"name":"a","url":"http://x"}]' });
    expect(config.source).toBe("URL_PATTERNS (JSON)");
    expect(Object.keys(config.services)).toEqual(["a"]);
  });

  it("reports invalid JSON", () => {
    expect(configError(() => loadConfig({ URL_PATTERNS: "[nope" })).lines[0]).toMatch(/^❌ URL_PATTERNS: invalid JSON - /);
  });

  it("uses the legacy parser otherwise", () => {
    const config = loadConfig({ URL_PATTERNS: "a=http://x/{1}|cache:5" });
    expect(config.source).toBe("URL_PATTERNS (legacy string format)");
    expect(config.services.a).toEqual({ url: "http://x/{1}", cache: 5, chunkedSize: 0 });
  });

  it("maps URL_PATTERN to a DEFAULT service in single-service mode", () => {
    const config = loadConfig({ URL_PATTERN: "http://x/{1}|chunked_size:64" });
    expect(config.source).toBe("URL_PATTERN (single pattern)");
    expect(config.multiService).toBe(false);
    expect(config.services.DEFAULT).toEqual({ url: "http://x/{1}", cache: 0, chunkedSize: 64 });
  });

  it("reads the other settings with their defaults", () => {
    expect(loadConfig({ URL_PATTERN: "http://x" })).toMatchObject({
      positional: false,
      allowed: [],
      cacheApiKey: undefined,
      cacheCleanupInterval: 1800,
      upstreamTimeout: 30,
      trustProxy: false,
      accessLogJson: null,
      accessLogText: null,
      version: "DEV",
    });
    expect(
      loadConfig({
        URL_PATTERN: "http://x",
        USE_POSITIONAL_PARAMS: "true",
        CACHE_API_KEY: "k",
        CACHE_CLEANUP_INTERVAL: "60",
        ACCESS_LOG_FILE_JSON: "/l.json",
        ACCESS_LOG_FILE_TEXT: "/l.txt",
        APP_VERSION: "1.7.0",
      }),
    ).toMatchObject({ positional: true, cacheApiKey: "k", cacheCleanupInterval: 60, accessLogJson: "/l.json", accessLogText: "/l.txt", version: "1.7.0" });
  });

  it("returns a services map without Object prototype keys", () => {
    const { services } = loadConfig({ URL_PATTERN: "http://x" });
    expect(services.constructor).toBeUndefined();
    expect(services.toString).toBeUndefined();
  });
});

describe("parseJsonServices", () => {
  const parse = (list, opts) => parseJsonServices(list, "TEST", opts);

  it("reads forward_query", () => {
    const logger = { warn: vi.fn() };
    const services = parse(
      [
        { name: "all", url: "http://x", forward_query: true },
        { name: "list", url: "http://x", forward_query: ["sort", "order", "sort"] },
        { name: "off", url: "http://x", forward_query: false },
        { name: "unset", url: "http://x" },
      ],
      { logger },
    );
    expect(services.all.forwardQuery).toBe("all");
    expect(services.list.forwardQuery).toEqual(["sort", "order"]);
    expect(services.off.forwardQuery).toBeUndefined();
    expect(services.unset.forwardQuery).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("normalises a valid service", () => {
    expect(parse([{ name: "a", url: " http://x/{1} ", cache: 10, chunked_size: 20, description: "d" }]).a).toEqual({
      url: "http://x/{1}",
      cache: 10,
      chunkedSize: 20,
      headers: undefined,
      headerTemplates: undefined,
      forwardHeaders: undefined,
    });
  });

  it("rejects a non-array", () => {
    expect(configError(() => parse({})).lines).toEqual(["❌ TEST: expected a JSON array of services, got object"]);
    expect(configError(() => parse(null)).lines).toEqual(["❌ TEST: expected a JSON array of services, got null"]);
  });

  it("rejects an empty list", () => {
    expect(configError(() => parse([])).lines).toEqual(["❌ TEST: no services defined"]);
  });

  it.each([
    [[1], 'service #1: must be an object'],
    [[{ url: "http://x" }], 'service #1: "name" is required'],
    [[{ name: "a b", url: "http://x" }], 'service #1 ("a b"): "name" is required'],
    [[{ name: ".", url: "http://x" }], 'service #1 ("."): "name" is required'],
    [[{ name: "..", url: "http://x" }], 'service #1 (".."): "name" is required'],
    [[{ name: "a", url: "http://x" }, { name: "a", url: "http://y" }], 'service #2 ("a"): duplicate service name'],
    [[{ name: "a" }], 'service #1 ("a"): "url" is required and must be a non-empty string'],
    [[{ name: "a", url: "   " }], 'service #1 ("a"): "url" is required'],
    [[{ name: "a", url: "http://x", cache: 1.5 }], '"cache" must be a non-negative integer'],
    [[{ name: "a", url: "http://x", cache: -1 }], '"cache" must be a non-negative integer'],
    [[{ name: "a", url: "http://x", chunked_size: "8" }], '"chunked_size" must be a non-negative integer'],
    [[{ name: "a", url: "http://x", forward_headers: ["Range"] }], `"Range" can't be in forward_headers: the proxy handles ranges (resumed downloads) itself`],
    [[{ name: "a", url: "http://x", forward_headers: ["if-range"] }], `"if-range" can't be in forward_headers: the proxy handles ranges (resumed downloads) itself`],
    [[{ name: "a", url: "http://x", headers: ["x"] }], '"headers" must be an object of header names to string values'],
    [[{ name: "a", url: "http://x", headers: { "Bad Name": "v" } }], 'invalid header name "Bad Name"'],
    [[{ name: "a", url: "http://x", headers: { "X-N": 5 } }], 'header "X-N" must be a string'],
    [[{ name: "a", url: "http://x", headers: { A: "${NOPE} ${ALSO_NOPE}" } }], 'header "A" references unset environment variable(s): NOPE, ALSO_NOPE'],
    [[{ name: "a", url: "http://x", forward_headers: "Authorization" }], '"forward_headers" must be an array of header names'],
    [[{ name: "a", url: "http://x", forward_headers: ["ok", 3] }], "invalid forward_headers entry 3"],
    [[{ name: "a", url: "http://x", forward_query: "sort" }], '"forward_query" must be true, false or a list of parameter names'],
    [[{ name: "a", url: "http://x", forward_query: [] }], '"forward_query" must be true, false or a list of parameter names'],
    [[{ name: "a", url: "http://x", forward_query: ["ok", 3] }], "invalid forward_query entry 3"],
    [[{ name: "a", url: "http://x", forward_query: ["a=b"] }], 'invalid forward_query entry "a=b"'],
    [[{ name: "a", url: "http://x", forward_query: [""] }], 'invalid forward_query entry ""'],
  ])("rejects %j", (list, message) => {
    const err = configError(() => parse(list));
    expect(err.lines[0]).toBe("❌ Invalid service configuration in TEST:");
    expect(err.lines.slice(1).join("\n")).toContain(message);
  });

  it("lists every problem at once", () => {
    const err = configError(() => parse([{ name: "a" }, { name: "b", url: "http://x", cache: "x", chunked_size: -2 }]));
    expect(err.lines).toHaveLength(4);
  });

  it("allows a service name that matches an Object prototype key", () => {
    expect(parse([{ name: "constructor", url: "http://x" }]).constructor.url).toBe("http://x");
  });

  it("resolves ${VAR} in headers from the given env and keeps the templates", () => {
    const svc = parse([{ name: "a", url: "http://x", headers: { Authorization: "Bearer ${TOKEN}", Accept: "json" } }], {
      env: { TOKEN: "secret" },
    }).a;
    expect(svc.headers).toEqual({ Authorization: "Bearer secret", Accept: "json" });
    expect(svc.headerTemplates).toEqual({ Authorization: "Bearer ${TOKEN}", Accept: "json" });
  });

  it("treats an empty environment variable as unset", () => {
    expect(configError(() => parse([{ name: "a", url: "http://x", headers: { A: "${T}" } }], { env: { T: "" } })).lines[1]).toContain(
      "references unset environment variable(s): T",
    );
  });

  it("lower-cases and de-duplicates forward_headers", () => {
    expect(parse([{ name: "a", url: "http://x", forward_headers: ["Authorization", "authorization", "X-Key"] }]).a.forwardHeaders).toEqual([
      "authorization",
      "x-key",
    ]);
  });

  it("warns about unknown fields but still loads the service", () => {
    const logger = { warn: vi.fn() };
    const services = parse([{ name: "a", url: "http://x", colour: "red", size: 1 }], { logger });
    expect(services.a).toBeDefined();
    expect(logger.warn).toHaveBeenCalledWith('⚠️  TEST: service #1 ("a") has unknown field(s) ignored: colour, size');
  });
});

describe("parseLegacyPatterns", () => {
  it("splits each entry on the first '=' only", () => {
    expect(parseLegacyPatterns("gs=https://api/search?q={1}&page={2},gh=https://api/repos?ref={3}")).toEqual({
      gs: { url: "https://api/search?q={1}&page={2}", cache: 0, chunkedSize: 0 },
      gh: { url: "https://api/repos?ref={3}", cache: 0, chunkedSize: 0 },
    });
  });

  it("trims whitespace from folded YAML values", () => {
    expect(Object.keys(parseLegacyPatterns("\n a=http://x,\n  b=http://y\n"))).toEqual(["a", "b"]);
  });

  it("extracts |cache: and |chunked_size: options", () => {
    expect(parseLegacyPatterns("a=http://x/{1}|cache:300|chunked_size:16384").a).toEqual({ url: "http://x/{1}", cache: 300, chunkedSize: 16384 });
  });

  it("skips entries without a name or URL", () => {
    expect(Object.keys(parseLegacyPatterns("=http://x,b=,noequals,c=http://y"))).toEqual(["c"]);
  });
});

describe("parseAllowed", () => {
  it("parses rules into anchored regular expressions with * wildcards", () => {
    const rules = parseAllowed("owner=twbs;repository=boot*, owner=facebook");
    expect(rules).toHaveLength(2);
    expect(rules[0].owner.source).toBe("^twbs$");
    expect(rules[0].repository.source).toBe("^boot.*$");
    expect(rules[1].owner.test("facebook")).toBe(true);
  });

  it("keeps '=' inside values", () => {
    expect(parseAllowed("q=a=b")[0].q.source).toBe("^a=b$");
  });

  it("ignores empty input and malformed parts", () => {
    expect(parseAllowed("")).toEqual([]);
    expect(parseAllowed("=x;novalue=;;,")).toEqual([]);
  });
});

describe("header helpers", () => {
  it("resolveEnvRefs substitutes and reports missing variables", () => {
    expect(resolveEnvRefs("Bearer ${A}-${B}", { A: "1" })).toEqual({ value: "Bearer 1-", missing: ["B"] });
  });

  it("describeHeaderValue shows env templates and masks literals", () => {
    expect(describeHeaderValue("Bearer ${TOKEN}")).toBe("Bearer ${TOKEN}");
    expect(describeHeaderValue("literal-secret")).toBe("*** (literal value)");
  });
});

describe("loadConfig: validation of other settings", () => {
  it.each(["abc", "0", "-5", "1.5", "10s", "2147484"])("rejects CACHE_CLEANUP_INTERVAL=%j", (value) => {
    expect(configError(() => loadConfig({ URL_PATTERN: "http://x", CACHE_CLEANUP_INTERVAL: value })).lines).toEqual([
      `❌ CACHE_CLEANUP_INTERVAL must be a whole number of seconds between 1 and 2147483 (got "${value}")`,
    ]);
  });

  it("accepts a valid CACHE_CLEANUP_INTERVAL", () => {
    expect(loadConfig({ URL_PATTERN: "http://x", CACHE_CLEANUP_INTERVAL: " 3600 " }).cacheCleanupInterval).toBe(3600);
    expect(loadConfig({ URL_PATTERN: "http://x", CACHE_CLEANUP_INTERVAL: "2147483" }).cacheCleanupInterval).toBe(2147483);
  });

  it.each(["abc", "-1", "10s", "1e3", "2147484"])("rejects UPSTREAM_TIMEOUT=%j", (value) => {
    expect(configError(() => loadConfig({ URL_PATTERN: "http://x", UPSTREAM_TIMEOUT: value })).lines).toEqual([
      `❌ UPSTREAM_TIMEOUT must be a number of seconds between 0 (no timeout) and 2147483 (got "${value}")`,
    ]);
  });

  it("accepts UPSTREAM_TIMEOUT in seconds, including 0 (disabled) and fractions", () => {
    const timeout = (value) => loadConfig({ URL_PATTERN: "http://x", UPSTREAM_TIMEOUT: value }).upstreamTimeout;
    expect(timeout(" 60 ")).toBe(60);
    expect(timeout("0")).toBe(0);
    expect(timeout("2.5")).toBe(2.5);
  });

  it("reads TRUST_PROXY", () => {
    const config = loadConfig({ URL_PATTERN: "http://x", TRUST_PROXY: " loopback, cloudflare " });
    expect(config.trustProxy).toEqual(["loopback", ...CLOUDFLARE_IP_RANGES]);
    expect(config.trustProxySetting).toBe("loopback, cloudflare");
  });

  it("validates legacy URL_PATTERNS service names like JSON ones", () => {
    expect(configError(() => loadConfig({ URL_PATTERNS: "ok=http://a,../../etc=http://b,my svc=http://c,..=http://d" })).lines).toEqual([
      "❌ Invalid service configuration in URL_PATTERNS:",
      '   - service "../../etc": "name" may only contain letters, numbers, "_", "." and "-"',
      '   - service "my svc": "name" may only contain letters, numbers, "_", "." and "-"',
      '   - service "..": "name" may only contain letters, numbers, "_", "." and "-"',
    ]);
  });
});


describe("parseTrustProxy", () => {
  it("trusts nothing by default", () => {
    for (const value of [undefined, "", "  ", "false", "FALSE"]) expect(parseTrustProxy(value)).toBe(false);
  });

  it("accepts true and a number of hops", () => {
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy("2")).toBe(2);
  });

  it("accepts IPs, CIDR ranges and presets, expanding cloudflare to its published ranges", () => {
    expect(parseTrustProxy("10.0.0.1, 172.16.0.0/12,::1, fd00::/8, LinkLocal, uniquelocal")).toEqual([
      "10.0.0.1",
      "172.16.0.0/12",
      "::1",
      "fd00::/8",
      "linklocal",
      "uniquelocal",
    ]);
    const cloudflare = parseTrustProxy("cloudflare");
    expect(cloudflare).toEqual(CLOUDFLARE_IP_RANGES);
    expect(cloudflare).toContain("173.245.48.0/20");
    expect(cloudflare).toContain("2606:4700::/32");
  });

  it("rejects anything else, listing every invalid entry", () => {
    expect(configError(() => parseTrustProxy("loopback, 10.0.0.0/33, 1.2.3, cloudfare, ::1/129, 10.0.0.1/8/2")).lines).toEqual([
      '❌ TRUST_PROXY: not an IP address, CIDR range or preset: "10.0.0.0/33", "1.2.3", "cloudfare", "::1/129", "10.0.0.1/8/2"',
      "   Use true, a number of proxy hops, or a comma-separated list of IPs, CIDR ranges and presets (loopback, linklocal, uniquelocal, cloudflare)",
    ]);
  });
});
