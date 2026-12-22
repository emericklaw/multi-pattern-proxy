// Loads and validates the proxy configuration from environment variables.
//
// Service configuration sources (exactly one must be set):
//   CONFIG_FILE   - path to a JSON file containing a list of services
//   URL_PATTERNS  - a JSON list of services, or the legacy "NAME=URL|cache:N,NAME2=URL2" string
//   URL_PATTERN   - a single pattern served at the root (service name "DEFAULT")
import fs from "node:fs";
import net from "node:net";

/** Thrown for invalid configuration. `lines` are the messages to log, in order, before exiting. */
export class ConfigError extends Error {
  constructor(lines) {
    super(lines.join("\n"));
    this.name = "ConfigError";
    this.lines = lines;
  }
}

// RFC 7230 header field-name characters
export const HEADER_NAME_REGEX = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

// Service names become URL path segments and cache directory names, so keep them simple
export const SERVICE_NAME_REGEX = /^[A-Za-z0-9_.-]+$/;

const ENV_REF_REGEX = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ALLOWED_FIELDS = new Set(["name", "url", "cache", "chunked_size", "description", "headers", "forward_headers", "forward_query"]);

// Query parameter names for forward_query: anything that can't split or end a query string
const QUERY_NAME_REGEX = /^[^&=#?]+$/;

/** Resolve ${ENV_VAR} references in a header value. Returns { value, missing[] }. */
export function resolveEnvRefs(template, env) {
  const missing = [];
  const value = template.replace(ENV_REF_REGEX, (_, name) => {
    if (env[name] === undefined || env[name] === "") {
      missing.push(name);
      return "";
    }
    return env[name];
  });
  return { value, missing };
}

/** Describe a header value for logs without revealing secrets. */
export function describeHeaderValue(template) {
  return /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(template) ? template : "*** (literal value)";
}

// Legacy string patterns carry their options inline: URL|cache:N|chunked_size:N
export function parseCacheTimeout(pattern) {
  const cacheMatch = pattern.match(/\|cache:(\d+)/);
  return cacheMatch ? parseInt(cacheMatch[1], 10) : 0; // 0 = no caching
}

export function parseChunkedSize(pattern) {
  const chunkedMatch = pattern.match(/\|chunked_size:(\d+)/);
  return chunkedMatch ? parseInt(chunkedMatch[1], 10) : 0; // 0 = no chunking
}

export function removeConfigFlags(pattern) {
  return pattern.replace(/\|cache:\d+/, "").replace(/\|chunked_size:\d+/, "");
}

function legacyService(pattern) {
  return { url: removeConfigFlags(pattern), cache: parseCacheTimeout(pattern), chunkedSize: parseChunkedSize(pattern) };
}

/**
 * Validate a JSON list of service definitions:
 *   [{ "name": "github", "url": "https://...", "cache": 300, "chunked_size": 16384 }, ...]
 * Returns a null-prototype map of name -> service. Throws ConfigError listing every problem.
 */
export function parseJsonServices(services, sourceLabel, { env = {}, logger } = {}) {
  if (!Array.isArray(services)) {
    throw new ConfigError([`❌ ${sourceLabel}: expected a JSON array of services, got ${services === null ? "null" : typeof services}`]);
  }

  const result = Object.create(null);
  const errors = [];

  services.forEach((svc, index) => {
    const where = `service #${index + 1}${svc && typeof svc.name === "string" ? ` ("${svc.name}")` : ""}`;

    if (!svc || typeof svc !== "object" || Array.isArray(svc)) {
      errors.push(`${where}: must be an object`);
      return;
    }
    if (typeof svc.name !== "string" || !isValidServiceName(svc.name)) {
      errors.push(`${where}: "name" is required and may only contain letters, numbers, "_", "." and "-"`);
      return;
    }
    if (result[svc.name] !== undefined) {
      errors.push(`${where}: duplicate service name`);
      return;
    }
    if (typeof svc.url !== "string" || !svc.url.trim()) {
      errors.push(`${where}: "url" is required and must be a non-empty string`);
      return;
    }
    for (const field of ["cache", "chunked_size"]) {
      if (svc[field] !== undefined && !(Number.isInteger(svc[field]) && svc[field] >= 0)) {
        errors.push(`${where}: "${field}" must be a non-negative integer`);
      }
    }

    const resolvedHeaders = {};
    if (svc.headers !== undefined) {
      if (!svc.headers || typeof svc.headers !== "object" || Array.isArray(svc.headers)) {
        errors.push(`${where}: "headers" must be an object of header names to string values`);
      } else {
        for (const [headerName, template] of Object.entries(svc.headers)) {
          if (!HEADER_NAME_REGEX.test(headerName)) {
            errors.push(`${where}: invalid header name "${headerName}"`);
            continue;
          }
          if (typeof template !== "string") {
            errors.push(`${where}: header "${headerName}" must be a string`);
            continue;
          }
          const { value, missing } = resolveEnvRefs(template, env);
          if (missing.length > 0) {
            errors.push(`${where}: header "${headerName}" references unset environment variable(s): ${missing.join(", ")}`);
            continue;
          }
          resolvedHeaders[headerName] = value;
        }
      }
    }

    const forwardHeaders = [];
    if (svc.forward_headers !== undefined) {
      if (!Array.isArray(svc.forward_headers)) {
        errors.push(`${where}: "forward_headers" must be an array of header names`);
      } else {
        for (const headerName of svc.forward_headers) {
          if (typeof headerName !== "string" || !HEADER_NAME_REGEX.test(headerName)) {
            errors.push(`${where}: invalid forward_headers entry ${JSON.stringify(headerName)}`);
          } else if (["range", "if-range"].includes(headerName.toLowerCase())) {
            errors.push(`${where}: "${headerName}" can't be in forward_headers: the proxy handles ranges (resumed downloads) itself`);
          } else if (!forwardHeaders.includes(headerName.toLowerCase())) {
            forwardHeaders.push(headerName.toLowerCase());
          }
        }
      }
    }

    // forward_query: true (every client query parameter), false, or a list of parameter names
    let forwardQuery;
    if (svc.forward_query === true) {
      forwardQuery = "all";
    } else if (Array.isArray(svc.forward_query) && svc.forward_query.length > 0) {
      forwardQuery = [];
      for (const name of svc.forward_query) {
        if (typeof name !== "string" || !QUERY_NAME_REGEX.test(name)) {
          errors.push(`${where}: invalid forward_query entry ${JSON.stringify(name)}`);
        } else if (!forwardQuery.includes(name)) {
          forwardQuery.push(name);
        }
      }
    } else if (svc.forward_query !== undefined && svc.forward_query !== false) {
      errors.push(`${where}: "forward_query" must be true, false or a list of parameter names`);
    }

    const unknown = Object.keys(svc).filter((k) => !ALLOWED_FIELDS.has(k));
    if (unknown.length > 0) {
      logger?.warn(`⚠️  ${sourceLabel}: ${where} has unknown field(s) ignored: ${unknown.join(", ")}`);
    }

    result[svc.name] = {
      url: svc.url.trim(),
      cache: svc.cache ?? 0,
      chunkedSize: svc.chunked_size ?? 0,
      // Resolved values may contain secrets: never log these. The templates are safe to log when env-based.
      headers: Object.keys(resolvedHeaders).length > 0 ? resolvedHeaders : undefined,
      headerTemplates: Object.keys(resolvedHeaders).length > 0 ? svc.headers : undefined,
      // Lower-cased client request header names passed through to the upstream
      forwardHeaders: forwardHeaders.length > 0 ? forwardHeaders : undefined,
      // Client query parameters merged into the upstream URL: "all" or a list of names
      forwardQuery,
    };
  });

  if (errors.length > 0) {
    throw new ConfigError([`❌ Invalid service configuration in ${sourceLabel}:`, ...errors.map((e) => `   - ${e}`)]);
  }
  if (Object.keys(result).length === 0) {
    throw new ConfigError([`❌ ${sourceLabel}: no services defined`]);
  }
  return result;
}

function parseJson(text, sourceLabel) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ConfigError([`❌ ${sourceLabel}: invalid JSON - ${err.message}`]);
  }
}

function isValidServiceName(name) {
  return SERVICE_NAME_REGEX.test(name) && !/^\.+$/.test(name);
}

/** Legacy format: SERVICE=URL|cache:N,SERVICE2=URL2 */
export function parseLegacyPatterns(value) {
  const result = Object.create(null);
  const errors = [];
  for (const entry of value.split(",")) {
    // Split on the first "=" only — URLs may contain "=" in their query string
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    const url = entry.slice(eq + 1).trim();
    if (!key || !url) continue;
    if (!isValidServiceName(key)) {
      errors.push(`   - service "${key}": "name" may only contain letters, numbers, "_", "." and "-"`);
      continue;
    }
    result[key] = legacyService(url);
  }
  if (errors.length > 0) throw new ConfigError(["❌ Invalid service configuration in URL_PATTERNS:", ...errors]);
  return result;
}

// setInterval only accepts delays up to 2^31-1 ms; larger (or invalid) values silently become 1 ms
const MAX_INTERVAL_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

function parseCleanupInterval(value) {
  if (value === undefined || value === "") return 1800;
  const trimmed = String(value).trim();
  const seconds = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!(seconds >= 1 && seconds <= MAX_INTERVAL_SECONDS)) {
    throw new ConfigError([
      `❌ CACHE_CLEANUP_INTERVAL must be a whole number of seconds between 1 and ${MAX_INTERVAL_SECONDS} (got "${value}")`,
    ]);
  }
  return seconds;
}

// setTimeout has the same limit as setInterval
function parseUpstreamTimeout(value) {
  if (value === undefined || value === "") return 30;
  const trimmed = String(value).trim();
  const seconds = /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!(seconds >= 0 && seconds <= MAX_INTERVAL_SECONDS)) {
    throw new ConfigError([
      `❌ UPSTREAM_TIMEOUT must be a number of seconds between 0 (no timeout) and ${MAX_INTERVAL_SECONDS} (got "${value}")`,
    ]);
  }
  return seconds;
}

// Cloudflare's published edge ranges (https://www.cloudflare.com/ips/), checked 2026-12-22
export const CLOUDFLARE_IP_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
  "2a06:98c0::/29", "2c0f:f248::/32",
];

// Named ranges understood by Express's "trust proxy" setting
const TRUST_PROXY_PRESETS = new Set(["loopback", "linklocal", "uniquelocal"]);

function isIpOrCidr(value) {
  const [ip, prefix, extra] = value.split("/");
  const family = net.isIP(ip);
  if (!family || extra !== undefined) return false;
  return prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128));
}

/**
 * Parse TRUST_PROXY into a value for Express's "trust proxy" setting, which decides when
 * X-Forwarded-For is believed for the client IP:
 *   unset / "false"  -> false: the client IP is the connecting address
 *   "true"           -> true: always trust X-Forwarded-For (only safe if every request comes via your proxy)
 *   "2"              -> trust that many proxy hops in front of the app
 *   "a, b, ..."      -> trust connections from these IPs, CIDR ranges and presets
 *                       (loopback, linklocal, uniquelocal, cloudflare)
 */
export function parseTrustProxy(value) {
  const trimmed = (value ?? "").trim();
  if (trimmed === "" || trimmed.toLowerCase() === "false") return false;
  if (trimmed.toLowerCase() === "true") return true;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);

  const trusted = [];
  const invalid = [];
  for (const entry of trimmed.split(",").map((s) => s.trim()).filter(Boolean)) {
    const lower = entry.toLowerCase();
    if (lower === "cloudflare") trusted.push(...CLOUDFLARE_IP_RANGES);
    else if (TRUST_PROXY_PRESETS.has(lower)) trusted.push(lower);
    else if (isIpOrCidr(entry)) trusted.push(entry);
    else invalid.push(`"${entry}"`);
  }
  if (invalid.length > 0) {
    throw new ConfigError([
      `❌ TRUST_PROXY: not an IP address, CIDR range or preset: ${invalid.join(", ")}`,
      "   Use true, a number of proxy hops, or a comma-separated list of IPs, CIDR ranges and presets (loopback, linklocal, uniquelocal, cloudflare)",
    ]);
  }
  return trusted;
}

/** Parse ALLOWED rules ("key=value;key=value,...") into objects of key -> anchored RegExp, with * wildcards. */
export function parseAllowed(value = "") {
  return value
    .split(",")
    .map((rule) => {
      const parts = rule.split(";").map((kv) => kv.trim());
      const obj = {};
      for (const part of parts) {
        if (!part) continue;
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const key = part.slice(0, eq);
        const val = part.slice(eq + 1);
        if (val) obj[key] = new RegExp(`^${val.replace(/\*/g, ".*")}$`);
      }
      return obj;
    })
    .filter((r) => Object.keys(r).length > 0);
}

/**
 * Build the full configuration from environment variables.
 * @param {Record<string, string|undefined>} env  usually process.env
 * @param {{ logger?: object, readFile?: (path: string) => string }} [options]
 * @throws {ConfigError}
 */
export function loadConfig(env, { logger, readFile = (p) => fs.readFileSync(p, "utf8") } = {}) {
  const { CONFIG_FILE, URL_PATTERNS, URL_PATTERN } = env;

  const sources = [CONFIG_FILE && "CONFIG_FILE", URL_PATTERNS && "URL_PATTERNS", URL_PATTERN && "URL_PATTERN"].filter(Boolean);
  if (sources.length > 1) {
    throw new ConfigError([`❌ Only one of CONFIG_FILE, URL_PATTERNS or URL_PATTERN may be set (found: ${sources.join(", ")})`]);
  }
  if (sources.length === 0) {
    throw new ConfigError(["❌ Missing service configuration: set CONFIG_FILE, URL_PATTERNS or URL_PATTERN"]);
  }

  let services;
  let source;
  if (CONFIG_FILE) {
    const label = `CONFIG_FILE (${CONFIG_FILE})`;
    let text;
    try {
      text = readFile(CONFIG_FILE);
    } catch (err) {
      throw new ConfigError([`❌ CONFIG_FILE: unable to read ${CONFIG_FILE} - ${err.message}`]);
    }
    services = parseJsonServices(parseJson(text, label), label, { env, logger });
    source = label;
  } else if (URL_PATTERNS && URL_PATTERNS.trim().startsWith("[")) {
    services = parseJsonServices(parseJson(URL_PATTERNS, "URL_PATTERNS"), "URL_PATTERNS", { env, logger });
    source = "URL_PATTERNS (JSON)";
  } else if (URL_PATTERNS) {
    services = parseLegacyPatterns(URL_PATTERNS);
    source = "URL_PATTERNS (legacy string format)";
  } else {
    services = Object.create(null);
    services.DEFAULT = legacyService(URL_PATTERN);
    source = "URL_PATTERN (single pattern)";
  }

  return {
    services,
    source,
    // Multi-service mode serves /service/<name>/...; single URL_PATTERN mode serves from the root
    multiService: !URL_PATTERN,
    positional: env.USE_POSITIONAL_PARAMS === "true",
    allowed: parseAllowed(env.ALLOWED || ""),
    cacheApiKey: env.CACHE_API_KEY,
    cacheCleanupInterval: parseCleanupInterval(env.CACHE_CLEANUP_INTERVAL),
    upstreamTimeout: parseUpstreamTimeout(env.UPSTREAM_TIMEOUT),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    trustProxySetting: (env.TRUST_PROXY ?? "").trim(),
    accessLogJson: env.ACCESS_LOG_FILE_JSON || null,
    accessLogText: env.ACCESS_LOG_FILE_TEXT || null,
    version: env.APP_VERSION || "DEV",
  };
}
