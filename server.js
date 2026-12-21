import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";

const app = express();

// Parse LOG_LEVEL from env (DEBUG, INFO, WARN, ERROR)
const LOG_LEVEL = (process.env.LOG_LEVEL || "INFO").toUpperCase();
const logLevels = { TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4 };
const currentLogLevel = logLevels[LOG_LEVEL] ?? logLevels.INFO;

// App version: set to the GitHub release tag by the build workflow, defaults to DEV locally
const APP_VERSION = process.env.APP_VERSION || "DEV";

// Parse cache-related environment variables
const CACHE_API_KEY = process.env.CACHE_API_KEY; // Only use if explicitly provided
const CACHE_DIR = "/cache";
const CACHE_CLEANUP_INTERVAL = parseInt(process.env.CACHE_CLEANUP_INTERVAL || "1800", 10); // Default: 30 minutes (1800 seconds)

// Access log configuration
const ACCESS_LOG_FILE_JSON = process.env.ACCESS_LOG_FILE_JSON || null;
const ACCESS_LOG_FILE_TEXT = process.env.ACCESS_LOG_FILE_TEXT || null;

function openLogStream(filePath, label) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const stream = fs.createWriteStream(filePath, { flags: "a" });
  stream.on("error", (err) => logError(`${label} write error: ${err.message}`));
  return stream;
}

let accessLogStream = ACCESS_LOG_FILE_JSON ? openLogStream(ACCESS_LOG_FILE_JSON, "Access log (JSON)") : null;
let accessLogTextStream = ACCESS_LOG_FILE_TEXT ? openLogStream(ACCESS_LOG_FILE_TEXT, "Access log (text)") : null;

// Logging functions
function getTimestamp() {
  return new Date().toISOString();
}

function logTrace(...args) {
  if (currentLogLevel <= logLevels.TRACE) console.log(`[${getTimestamp()}] [TRACE]`, ...args);
}

function logDebug(...args) {
  if (currentLogLevel <= logLevels.DEBUG) console.log(`[${getTimestamp()}] [DEBUG]`, ...args);
}

function logInfo(...args) {
  if (currentLogLevel <= logLevels.INFO) console.log(`[${getTimestamp()}] [INFO]`, ...args);
}

function logWarn(...args) {
  if (currentLogLevel <= logLevels.WARN) console.warn(`[${getTimestamp()}] [WARN]`, ...args);
}

function logError(...args) {
  if (currentLogLevel <= logLevels.ERROR) console.error(`[${getTimestamp()}] [ERROR]`, ...args);
}

function writeAccessLog(entry) {
  if (accessLogStream) {
    try {
      accessLogStream.write(JSON.stringify(entry) + "\n");
    } catch (err) {
      logError(`Failed to write JSON access log entry: ${err.message}`);
    }
  }
  if (accessLogTextStream) {
    try {
      const { timestamp, method, path: reqPath, ip, status, durationMs, service = "-", targetUrl = "-", bytes = "-", cache = "-" } = entry;
      const clean = (v) => String(v).replace(/[\r\n]+/g, "");
      const line = `[${clean(timestamp)}] ${clean(status)} ${clean(method)} ${clean(reqPath)} ${clean(ip)} ${clean(bytes)}B ${clean(durationMs)}ms cache=${clean(cache)} service=${clean(service)} target=${clean(targetUrl)}\n`;
      accessLogTextStream.write(line);
    } catch (err) {
      logError(`Failed to write text access log entry: ${err.message}`);
    }
  }
}

// Headers whose values must never appear in logs (client credentials, cache API key, forwarded headers)
const SENSITIVE_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key"]);
function redactHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADERS.has(name.toLowerCase()) ? "***" : value;
  }
  return out;
}

// Add request logging middleware
app.use((req, res, next) => {
  // Set CORS on every response, including errors, so browser clients can read error statuses
  res.setHeader("Access-Control-Allow-Origin", "*");
  logInfo(`${req.method} ${req.url}`);
  if (currentLogLevel <= logLevels.TRACE) logTrace(`Request headers:`, redactHeaders(req.headers));
  logDebug(`Request path: ${req.path}`);
  logDebug(`Request params:`, req.params);

  if (accessLogStream || accessLogTextStream) {
    req._startTime = Date.now();
    req._clientIp = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.ip || "";
    res.on("finish", () => {
      const durationMs = Date.now() - req._startTime;
      const entry = {
        timestamp: new Date(req._startTime).toISOString(),
        method: req.method,
        path: req.originalUrl || req.url,
        ip: req._clientIp,
        status: res.statusCode,
        durationMs,
        ...(res.locals.accessLog || {}),
      };
      writeAccessLog(entry);
    });
  }

  next();
});

// Service configuration sources (exactly one must be set):
//   CONFIG_FILE   - path to a JSON file containing a list of services
//   URL_PATTERNS  - a JSON list of services, or the legacy "NAME=URL|cache:N,NAME2=URL2" string
//   URL_PATTERN   - a single pattern served at the root (service name "DEFAULT")
const CONFIG_FILE = process.env.CONFIG_FILE;
const URL_PATTERNS_ENV = process.env.URL_PATTERNS;
const URL_PATTERN_ENV = process.env.URL_PATTERN;
const USE_POSITIONAL_PARAMS = process.env.USE_POSITIONAL_PARAMS === "true";

const configSources = [
  CONFIG_FILE && "CONFIG_FILE",
  URL_PATTERNS_ENV && "URL_PATTERNS",
  URL_PATTERN_ENV && "URL_PATTERN",
].filter(Boolean);

if (configSources.length > 1) {
  logError(`❌ Only one of CONFIG_FILE, URL_PATTERNS or URL_PATTERN may be set (found: ${configSources.join(", ")})`);
  process.exit(1);
}

if (configSources.length === 0) {
  logError("❌ Missing service configuration: set CONFIG_FILE, URL_PATTERNS or URL_PATTERN");
  process.exit(1);
}

// Multi-service mode serves /service/<name>/...; single URL_PATTERN mode serves from the root
const MULTI_SERVICE = !URL_PATTERN_ENV;

const URL_PATTERNS = {};
const CACHE_TIMEOUTS = {};
const CHUNKED_SIZES = {};
const SERVICE_HEADERS = {}; // service -> resolved headers sent upstream (may contain secrets: never log)
const SERVICE_HEADER_TEMPLATES = {}; // service -> header templates as written in config (safe to log when env-based)
const SERVICE_FORWARD_HEADERS = {}; // service -> lower-cased client request header names passed through to upstream
let CONFIG_SOURCE_DESCRIPTION;

// Resolve ${ENV_VAR} references in a header value. Returns { value, missing[] }.
const ENV_REF_REGEX = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
function resolveEnvRefs(template) {
  const missing = [];
  const value = template.replace(ENV_REF_REGEX, (_, name) => {
    if (process.env[name] === undefined || process.env[name] === "") {
      missing.push(name);
      return "";
    }
    return process.env[name];
  });
  return { value, missing };
}

// Describe a header value for logs without revealing secrets
function describeHeaderValue(template) {
  return /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(template) ? template : "*** (literal value)";
}

// RFC 7230 header field-name characters
const HEADER_NAME_REGEX = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

// Service names become URL path segments and cache directory names, so keep them simple
const SERVICE_NAME_REGEX = /^[A-Za-z0-9_.-]+$/;

// Validate and load a JSON list of service definitions:
//   [{ "name": "github", "url": "https://...", "cache": 300, "chunked_size": 16384 }, ...]
function loadJsonServices(services, sourceLabel) {
  if (!Array.isArray(services)) {
    logError(`❌ ${sourceLabel}: expected a JSON array of services, got ${services === null ? "null" : typeof services}`);
    process.exit(1);
  }

  const errors = [];
  const allowedFields = new Set(["name", "url", "cache", "chunked_size", "description", "headers", "forward_headers"]);

  services.forEach((svc, index) => {
    const where = `service #${index + 1}${svc && typeof svc.name === "string" ? ` ("${svc.name}")` : ""}`;

    if (!svc || typeof svc !== "object" || Array.isArray(svc)) {
      errors.push(`${where}: must be an object`);
      return;
    }
    if (typeof svc.name !== "string" || !SERVICE_NAME_REGEX.test(svc.name) || /^\.+$/.test(svc.name)) {
      errors.push(`${where}: "name" is required and may only contain letters, numbers, "_", "." and "-"`);
      return;
    }
    if (URL_PATTERNS[svc.name] !== undefined) {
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
          const { value, missing } = resolveEnvRefs(template);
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
          } else if (!forwardHeaders.includes(headerName.toLowerCase())) {
            forwardHeaders.push(headerName.toLowerCase());
          }
        }
      }
    }

    const unknown = Object.keys(svc).filter((k) => !allowedFields.has(k));
    if (unknown.length > 0) {
      logWarn(`⚠️  ${sourceLabel}: ${where} has unknown field(s) ignored: ${unknown.join(", ")}`);
    }

    URL_PATTERNS[svc.name] = svc.url.trim();
    CACHE_TIMEOUTS[svc.name] = svc.cache ?? 0;
    CHUNKED_SIZES[svc.name] = svc.chunked_size ?? 0;
    if (Object.keys(resolvedHeaders).length > 0) {
      SERVICE_HEADERS[svc.name] = resolvedHeaders;
      SERVICE_HEADER_TEMPLATES[svc.name] = svc.headers;
    }
    if (forwardHeaders.length > 0) {
      SERVICE_FORWARD_HEADERS[svc.name] = forwardHeaders;
      // Forwarded values are client credentials more often than not: keep them out of logs
      forwardHeaders.forEach((h) => SENSITIVE_HEADERS.add(h));
    }
  });

  if (errors.length > 0) {
    logError(`❌ Invalid service configuration in ${sourceLabel}:`);
    errors.forEach((e) => logError(`   - ${e}`));
    process.exit(1);
  }
  if (Object.keys(URL_PATTERNS).length === 0) {
    logError(`❌ ${sourceLabel}: no services defined`);
    process.exit(1);
  }
}

function parseJsonOrExit(text, sourceLabel) {
  try {
    return JSON.parse(text);
  } catch (err) {
    logError(`❌ ${sourceLabel}: invalid JSON - ${err.message}`);
    process.exit(1);
  }
}

// Legacy string patterns carry their options inline: URL|cache:N|chunked_size:N
function addLegacyPattern(service, pattern) {
  CACHE_TIMEOUTS[service] = parseCacheTimeout(pattern);
  CHUNKED_SIZES[service] = parseChunkedSize(pattern);
  URL_PATTERNS[service] = removeConfigFlags(pattern);
}

if (CONFIG_FILE) {
  let text;
  try {
    text = fs.readFileSync(CONFIG_FILE, "utf8");
  } catch (err) {
    logError(`❌ CONFIG_FILE: unable to read ${CONFIG_FILE} - ${err.message}`);
    process.exit(1);
  }
  loadJsonServices(parseJsonOrExit(text, `CONFIG_FILE (${CONFIG_FILE})`), `CONFIG_FILE (${CONFIG_FILE})`);
  CONFIG_SOURCE_DESCRIPTION = `CONFIG_FILE (${CONFIG_FILE})`;
} else if (URL_PATTERNS_ENV && URL_PATTERNS_ENV.trim().startsWith("[")) {
  loadJsonServices(parseJsonOrExit(URL_PATTERNS_ENV, "URL_PATTERNS"), "URL_PATTERNS");
  CONFIG_SOURCE_DESCRIPTION = "URL_PATTERNS (JSON)";
} else if (URL_PATTERNS_ENV) {
  // Legacy format: SERVICE=URL,SERVICE2=URL2
  for (const entry of URL_PATTERNS_ENV.split(",")) {
    // Split on the first "=" only — URLs may contain "=" in their query string
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    const url = entry.slice(eq + 1).trim();
    if (key && url) addLegacyPattern(key, url);
  }
  CONFIG_SOURCE_DESCRIPTION = "URL_PATTERNS (legacy string format)";
} else {
  // Single pattern: use "DEFAULT" as the service key
  addLegacyPattern("DEFAULT", URL_PATTERN_ENV);
  CONFIG_SOURCE_DESCRIPTION = "URL_PATTERN (single pattern)";
}

// Parse ALLOWED rules with wildcard regex
const ALLOWED = (process.env.ALLOWED || "")
  .split(",")
  .map((rule) => {
    const parts = rule.split(";").map((kv) => kv.trim());
    const obj = {};
    for (const part of parts) {
      if (part) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const key = part.slice(0, eq);
        const value = part.slice(eq + 1);
        if (value) {
          const regexValue = value.replace(/\*/g, ".*");
          obj[key] = new RegExp(`^${regexValue}$`);
        }
      }
    }
    return obj;
  })
  .filter((r) => Object.keys(r).length > 0);

// Cache utility functions
function ensureCacheDir(service) {
  const serviceDir = path.join(CACHE_DIR, service);
  if (!fs.existsSync(serviceDir)) {
    fs.mkdirSync(serviceDir, { recursive: true });
  }
  return serviceDir;
}

function generateCacheKey(targetUrl, params) {
  const hash = crypto.createHash('md5').update(targetUrl).digest('hex');
  return hash;
}

function getCacheFilePaths(service, cacheKey) {
  const serviceDir = ensureCacheDir(service);
  return {
    content: path.join(serviceDir, `${cacheKey}.cache`),
    metadata: path.join(serviceDir, `${cacheKey}.meta`)
  };
}

function isCacheValid(cacheFilePaths, cacheTimeout) {
  if (!fs.existsSync(cacheFilePaths.content) || !fs.existsSync(cacheFilePaths.metadata)) {
    return false;
  }
  
  const stats = fs.statSync(cacheFilePaths.metadata);
  const ageSeconds = (Date.now() - stats.mtime.getTime()) / 1000;
  return ageSeconds < cacheTimeout;
}

function readCacheFile(cacheFilePaths) {
  try {
    const metadata = JSON.parse(fs.readFileSync(cacheFilePaths.metadata, 'utf8'));
    const content = fs.readFileSync(cacheFilePaths.content);
    return { metadata, content };
  } catch (err) {
    logError(`Error reading cache files: ${err.message}`);
    return null;
  }
}

function writeCacheFile(cacheFilePaths, content, contentType, originalHeaders = {}, proxiedUrl = '', requestUrl = '') {
  try {
    const metadata = { 
      proxiedUrl: proxiedUrl,
      requestUrl: requestUrl,
      contentType, 
      timestamp: Date.now(),
      originalHeaders: originalHeaders
    };
    fs.writeFileSync(cacheFilePaths.metadata, JSON.stringify(metadata, null, 2));
    fs.writeFileSync(cacheFilePaths.content, content);
    logDebug(`📁 Cached files: ${cacheFilePaths.content} and ${cacheFilePaths.metadata}`);
  } catch (err) {
    logError(`Error writing cache files: ${err.message}`);
  }
}

function parseCacheTimeout(pattern) {
  const cacheMatch = pattern.match(/\|cache:(\d+)/);
  if (cacheMatch) {
    return parseInt(cacheMatch[1], 10);
  }
  return 0; // No caching
}

function parseChunkedSize(pattern) {
  const chunkedMatch = pattern.match(/\|chunked_size:(\d+)/);
  if (chunkedMatch) {
    return parseInt(chunkedMatch[1], 10);
  }
  return 0; // No chunking
}

function removeConfigFlags(pattern) {
  return pattern.replace(/\|cache:\d+/, '').replace(/\|chunked_size:\d+/, '');
}

// Cache cleanup functions
function cleanExpiredCacheFiles() {
  let totalCleaned = 0;
  
  try {
    if (!fs.existsSync(CACHE_DIR)) {
      return totalCleaned;
    }
    
    const services = fs.readdirSync(CACHE_DIR, { withFileTypes: true })
      .filter(dirent => dirent.isDirectory())
      .map(dirent => dirent.name);
    
    for (const service of services) {
      const serviceDir = path.join(CACHE_DIR, service);
      const cacheTimeout = CACHE_TIMEOUTS[service];
      
      // Skip cleanup if no cache timeout is set for this service
      if (!cacheTimeout || cacheTimeout <= 0) {
        continue;
      }
      
      try {
        const files = fs.readdirSync(serviceDir);
        let serviceCleaned = 0;
        
        for (const file of files) {
          if (file.endsWith('.cache')) {
            const baseName = file.slice(0, -6); // Remove .cache extension
            const cacheFilePaths = {
              content: path.join(serviceDir, file),
              metadata: path.join(serviceDir, `${baseName}.meta`)
            };
            
            // Check if cache file is expired
            if (!isCacheValid(cacheFilePaths, cacheTimeout)) {
              // Remove both content and metadata files
              if (fs.existsSync(cacheFilePaths.content)) {
                fs.unlinkSync(cacheFilePaths.content);
              }
              if (fs.existsSync(cacheFilePaths.metadata)) {
                fs.unlinkSync(cacheFilePaths.metadata);
              }
              serviceCleaned++;
              totalCleaned++;
              logDebug(`🗑️ Cleaned expired cache files: ${baseName}`);
            }
          }
        }
        
        if (serviceCleaned > 0) {
          logInfo(`🧹 Cleaned ${serviceCleaned} expired cache files for service: ${service}`);
        }
      } catch (err) {
        logError(`Error cleaning cache for service ${service}: ${err.message}`);
      }
    }
    
    if (totalCleaned > 0) {
      logInfo(`✨ Cache cleanup completed: removed ${totalCleaned} expired files`);
    }
  } catch (err) {
    logError(`Error during cache cleanup: ${err.message}`);
  }
  
  return totalCleaned;
}

function startCacheCleanupScheduler() {
  // Use configurable cleanup interval (convert seconds to milliseconds)
  const CLEANUP_INTERVAL_MS = CACHE_CLEANUP_INTERVAL * 1000;
  
  // Run initial cleanup after 5 minutes
  setTimeout(() => {
    logInfo("🧹 Starting initial cache cleanup...");
    cleanExpiredCacheFiles();
    
    // Then run periodically
    setInterval(() => {
      logDebug("🧹 Running scheduled cache cleanup...");
      cleanExpiredCacheFiles();
    }, CLEANUP_INTERVAL_MS);
    
  }, 5 * 60 * 1000); // 5 minutes delay for initial cleanup
  
  logInfo(`⏰ Cache cleanup scheduler started (runs every ${CACHE_CLEANUP_INTERVAL / 60} minutes)`);
}

// Helper function to send chunked response
function sendChunkedResponse(res, buffer, chunkSize) {
  res.setHeader('Transfer-Encoding', 'chunked');
  
  let offset = 0;
  
  function sendNextChunk() {
    if (offset >= buffer.length) {
      res.end(); // End the response
      return;
    }
    
    const chunk = buffer.slice(offset, offset + chunkSize);
    offset += chunkSize;
    
    res.write(chunk);
    
    // Schedule next chunk asynchronously
    setImmediate(sendNextChunk);
  }
  
  sendNextChunk();
}

// Helper: validate required placeholders
function validatePlaceholders(pattern, params) {
  const placeholders = [...pattern.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  for (const placeholder of placeholders) {
    if (!params[placeholder]) return placeholder;
  }
  return null;
}

// Helper: build URL
function buildUrl(pattern, params) {
  return pattern.replace(/\{(\w+)\}/g, (_, key) => {
    const value = params[key] || "";
    
    // Captured paths (highest positional placeholder, or a named "<key>-last") contain "/":
    // encode each segment but keep the slashes. Other values can't contain "/", because
    // the request path has already been split on it.
    if (value.includes('/')) {
      // Split by /, encode each segment, then rejoin with /
      return value.split('/').map(segment => encodeURIComponent(segment)).join('/');
    } else {
      return encodeURIComponent(value);
    }
  });
}

// Helper: derive a sensible filename from the last path segment of a URL.
// Used as a fallback for Content-Disposition when the request doesn't
// supply an explicit {filename} parameter (e.g. fixed URL_PATTERNS entries
// with no placeholders at all).
function deriveFilenameFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const lastSegment = pathname.split('/').filter(Boolean).pop();
    if (!lastSegment) return null;
    return decodeURIComponent(lastSegment);
  } catch (err) {
    return null;
  }
}

// Helper: check if request matches allow list
function isAllowed(params) {
  if (ALLOWED.length === 0) return true;
  return ALLOWED.some((rule) =>
    Object.entries(rule).every(([k, regex]) => params[k] && regex.test(params[k]))
  );
}
// Helper: process request with given service pattern
async function processRequest(req, res, service, segments) {
  logDebug(`🔄 Processing request for service: ${service}`);
  logDebug(`📝 URL segments:`, segments);
  
  const params = {};
  
  if (USE_POSITIONAL_PARAMS) {
    // Use positional parameters: {1}, {2}, {3}, etc.
    // Get all placeholders from the pattern to determine the highest number
    const placeholders = [...URL_PATTERNS[service].matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    const numericPlaceholders = placeholders.filter(p => /^\d+$/.test(p)).map(Number).sort((a, b) => a - b);
    const maxPlaceholder = Math.max(...numericPlaceholders);
    
    for (let i = 0; i < segments.length; i++) {
      const paramIndex = i + 1;
      
      // If this is the last (highest numbered) placeholder and there are more segments,
      // join all remaining segments with "/"
      if (paramIndex === maxPlaceholder && i < segments.length - 1) {
        params[paramIndex.toString()] = segments.slice(i).join('/');
        logDebug(`📋 Parameter {${paramIndex}} captures remaining path: ${params[paramIndex.toString()]}`);
        break;
      } else {
        params[paramIndex.toString()] = segments[i];
      }
    }
    logDebug(`📋 Parsed positional parameters:`, params);
  } else {
    // Use named key/value pairs: key/value/key2/value2
    // Check if any parameter has -last suffix (captures remaining segments)
    const placeholders = [...URL_PATTERNS[service].matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    const hasLastParam = placeholders.some(p => p.endsWith('-last'));
    
    let foundLastParam = false;
    
    for (let i = 0; i < segments.length; i += 2) {
      const key = segments[i];
      
      // If this key ends with -last, capture all remaining segments
      if (key.endsWith('-last') && i + 1 < segments.length) {
        const cleanKey = key.slice(0, -5); // Remove '-last' suffix
        params[cleanKey] = segments.slice(i + 1).join('/');
        logDebug(`📋 Parameter ${cleanKey} captures remaining path: ${params[cleanKey]}`);
        foundLastParam = true;
        break;
      } else if (i + 1 < segments.length) {
        params[key] = segments[i + 1];
      } else {
        // Odd number of segments and we're at the last one
        logWarn(`❌ Missing value for key: ${key}`);
        return res.status(400).json({ error: `Missing value for key: ${key}` });
      }
    }
    
    // Check for odd segments only if we didn't find a -last parameter
    if (!foundLastParam && segments.length % 2 !== 0) {
      logWarn(`❌ Invalid number of URL segments: ${segments.length}`);
      return res.status(400).json({ error: "Invalid number of URL segments" }); 
    }
    
    logDebug(`📋 Parsed named parameters:`, params);
  }

  // Validate placeholders
  const missing = validatePlaceholders(URL_PATTERNS[service], params);
  if (missing) {
    logWarn(`❌ Missing required parameter: ${missing}`);
    return res.status(400).json({ error: `Missing required parameter: ${missing}` });
  }

  // Allow-list check
  if (!isAllowed(params)) {
    logWarn(`🚫 Request not allowed for parameters:`, params);
    return res.status(403).json({ error: "Request not allowed" });
  }

  // Build target URL
  const targetUrl = buildUrl(URL_PATTERNS[service], params);
  logDebug(`🎯 Target URL: ${targetUrl}`);

  // Build upstream headers: configured service headers, overridden by any allowed client headers
  const upstreamHeaders = { ...(SERVICE_HEADERS[service] || {}) };
  let clientHeadersForwarded = false;
  for (const headerName of SERVICE_FORWARD_HEADERS[service] || []) {
    const value = req.headers[headerName];
    if (value === undefined || value === "") continue;
    for (const existing of Object.keys(upstreamHeaders)) {
      if (existing.toLowerCase() === headerName) delete upstreamHeaders[existing];
    }
    upstreamHeaders[headerName] = Array.isArray(value) ? value.join(", ") : value;
    clientHeadersForwarded = true;
  }

  const cacheTimeout = CACHE_TIMEOUTS[service];
  const chunkedSize = CHUNKED_SIZES[service];
  // Responses fetched with client-supplied headers (e.g. a user's own token) may be specific to
  // that client, so they are never read from or written to the shared cache.
  const cacheBypassed = clientHeadersForwarded && cacheTimeout > 0;
  const useCache = cacheTimeout > 0 && !cacheBypassed;
  if (cacheBypassed) logDebug(`🔑 Client headers forwarded: bypassing cache for this request`);
  const useChunking = chunkedSize > 0;
  
  // Check cache first if caching is enabled
  if (useCache) {
    const cacheKey = generateCacheKey(targetUrl, params);
    const cacheFilePaths = getCacheFilePaths(service, cacheKey);
    
    if (isCacheValid(cacheFilePaths, cacheTimeout)) {
      logDebug(`💾 Serving from cache: ${cacheFilePaths.content}`);
      const cached = readCacheFile(cacheFilePaths);
      if (cached) {
        // Calculate cache timing information
        const cacheAgeSeconds = Math.floor((Date.now() - cached.metadata.timestamp) / 1000);
        const cacheExpiresInSeconds = Math.max(0, cacheTimeout - cacheAgeSeconds);
        const cacheExpiresAt = new Date(cached.metadata.timestamp + (cacheTimeout * 1000));
        
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Content-Type", cached.metadata.contentType || "application/octet-stream");
        
        // Set cache-specific headers
        res.setHeader("X-Cache", "HIT");
        res.setHeader("X-Cache-Age", cacheAgeSeconds.toString());
        res.setHeader("X-Cache-Expires-In", cacheExpiresInSeconds.toString());
        res.setHeader("X-Cache-Expires-At", cacheExpiresAt.toISOString());
        res.setHeader("Cache-Control", `public, max-age=${cacheExpiresInSeconds}`);

        // Set content-length for the cached content size
        const cachedFilename = params.filename || deriveFilenameFromUrl(cached.metadata.proxiedUrl || "");
        if (cachedFilename) {
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${cachedFilename}"`
          );
        }
        
        // Send response with or without chunking
        res.locals.accessLog = {
          service,
          params,
          targetUrl: cached.metadata.proxiedUrl || "",
          bytes: cached.content.length,
          cache: "HIT",
        };
        if (useChunking) {
          logInfo(`✅ Served ${service} request from cache with chunking: ${cached.content.length} bytes (age: ${cacheAgeSeconds}s, chunk size: ${chunkedSize})`);
          sendChunkedResponse(res, cached.content, chunkedSize);
        } else {
          res.setHeader("Content-Length", cached.content.length.toString());
          logInfo(`✅ Served ${service} request from cache: ${cached.content.length} bytes (age: ${cacheAgeSeconds}s, expires in: ${cacheExpiresInSeconds}s)`);
          res.send(cached.content);
        }
        return;
      }
    }
  }

  try {
    logDebug(`🌐 Fetching from upstream...`);
    const response = await fetch(targetUrl, { headers: upstreamHeaders });
    logDebug(`📡 Upstream response status: ${response.status}`);
    
    if (!response.ok) {
      logError(`❌ Upstream fetch failed with status: ${response.status}`);
      return res.status(response.status).json({ error: "Upstream fetch failed" });
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get("content-type") || "application/octet-stream";
    logDebug(`✅ Successfully fetched ${buffer.length} bytes`);
    
    // Capture original headers for caching and forwarding
    const originalHeaders = {};
    for (const [key, value] of response.headers) {
      originalHeaders[key] = value;
    }
    
    // Cache the response if caching is enabled and response is 200
    if (useCache && response.status === 200) {
      const cacheKey = generateCacheKey(targetUrl, params);
      const cacheFilePaths = getCacheFilePaths(service, cacheKey);
      const requestUrl = req.originalUrl || req.url;
      writeCacheFile(cacheFilePaths, buffer, contentType, originalHeaders, targetUrl, requestUrl);
    }
    
    logInfo(`✅ Served ${service} request: ${buffer.length} bytes`);

    res.locals.accessLog = {
      service,
      params,
      targetUrl,
      bytes: buffer.length,
      cache: cacheBypassed ? "BYPASS" : useCache ? "MISS" : "DISABLED",
    };
    
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Content-Type", contentType);
    
    // Add cache headers based on cache state
    if (useCache) {
      res.setHeader("X-Cache", "MISS");
      res.setHeader("X-Cache-Age", "0");
      res.setHeader("X-Cache-Expires-In", cacheTimeout.toString());
      res.setHeader("X-Cache-Expires-At", new Date(Date.now() + (cacheTimeout * 1000)).toISOString());
      res.setHeader("Cache-Control", `public, max-age=${cacheTimeout}`);
    } else if (cacheBypassed) {
      res.setHeader("X-Cache", "BYPASS");
      res.setHeader("Cache-Control", "private, no-store");
    } else {
      res.setHeader("X-Cache", "DISABLED");
      res.setHeader("Cache-Control", clientHeadersForwarded ? "private, no-store" : "no-cache");
    }
    
    const responseFilename = params.filename || deriveFilenameFromUrl(targetUrl);
    if (responseFilename) {
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${responseFilename}"`
      );
    }

    // Send response with or without chunking
    if (useChunking) {
      logInfo(`📦 Sending chunked response: ${buffer.length} bytes in ${chunkedSize} byte chunks`);
      sendChunkedResponse(res, buffer, chunkedSize);
    } else {
      res.setHeader("Content-Length", buffer.length.toString());
      res.send(buffer);
    }
  } catch (err) {
    logError(`💥 Error fetching target: ${err.message}`);
    res.status(500).json({ error: "Failed to fetch target" });
  }
}

// Route for single URL_PATTERN (no service name required)
if (!MULTI_SERVICE) {
  app.get("/*", async (req, res) => {
    const path = req.params[0];
    
    if (!path) {
      logWarn(`❌ Empty path provided`);
      return res.status(400).json({ error: "Path required" });
    }

    // Parse path into key/value pairs
    const segments = path.split("/").filter(s => s); // Remove empty segments
    await processRequest(req, res, "DEFAULT", segments);
  });
}

// CORS preflight for services that accept client headers (browsers send OPTIONS before
// any cross-origin request carrying e.g. an Authorization header)
if (MULTI_SERVICE && Object.keys(SERVICE_FORWARD_HEADERS).length > 0) {
  app.options("/service/:service/*", (req, res) => {
    const forwardHeaders = SERVICE_FORWARD_HEADERS[req.params.service];
    if (!forwardHeaders) return res.sendStatus(404);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", forwardHeaders.join(", "));
    res.setHeader("Access-Control-Max-Age", "86400");
    res.sendStatus(204);
  });
}

// Catch all /service/<SERVICE>/key/value/... routes (multi-service mode: CONFIG_FILE or URL_PATTERNS)
if (MULTI_SERVICE) {
  app.get("/service/:service/*", async (req, res) => {
    const service = req.params.service;
    
    if (!URL_PATTERNS[service]) {
      logWarn(`❌ Invalid service requested: ${service}`);
      return res.status(400).json({ error: "Invalid service" });
    }

    // Parse remaining path into key/value pairs
    const segments = req.params[0].split("/");
    await processRequest(req, res, service, segments);
  });
}

// Cache management endpoints (only if CACHE_API_KEY is provided)
if (CACHE_API_KEY) {
  // Cache invalidation endpoint
  app.delete('/invalidate-cache/:service', async (req, res) => {
    const { service } = req.params;
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      logWarn(`🚫 Missing or invalid Authorization header`);
      return res.status(401).json({ error: "Missing or invalid Authorization header" });
    }
    
    const apiKey = authHeader.slice(7); // Remove 'Bearer ' prefix
    
    if (apiKey !== CACHE_API_KEY) {
      logWarn(`🚫 Invalid API key for cache invalidation`);
      return res.status(401).json({ error: "Invalid API key" });
    }
    
    if (!URL_PATTERNS[service]) {
      logWarn(`❌ Invalid service for cache invalidation: ${service}`);
      return res.status(400).json({ error: "Invalid service" });
    }
    
    try {
      const serviceDir = path.join(CACHE_DIR, service);
      if (fs.existsSync(serviceDir)) {
        const files = fs.readdirSync(serviceDir);
        let deletedCount = 0;
        
        for (const file of files) {
          if (file.endsWith('.cache')) {
            const baseName = file.slice(0, -6); // Remove .cache extension
            const contentFile = path.join(serviceDir, file);
            const metadataFile = path.join(serviceDir, `${baseName}.meta`);
            
            if (fs.existsSync(contentFile)) {
              fs.unlinkSync(contentFile);
            }
            if (fs.existsSync(metadataFile)) {
              fs.unlinkSync(metadataFile);
            }
            deletedCount++;
          }
        }
        
        logInfo(`🗑️ Invalidated ${deletedCount} cache files for service: ${service}`);
        res.json({ 
          success: true, 
          message: `Invalidated ${deletedCount} cache files for service: ${service}`,
          deletedFiles: deletedCount
        });
      } else {
        res.json({ 
          success: true, 
          message: `No cache files found for service: ${service}`,
          deletedFiles: 0
        });
      }
    } catch (err) {
      logError(`💥 Error invalidating cache for service ${service}: ${err.message}`);
      res.status(500).json({ error: "Failed to invalidate cache" });
    }
  });

  // Cache cleanup endpoint - manually trigger cleanup of expired files
  app.post('/cleanup-cache', async (req, res) => {
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      logWarn(`🚫 Missing or invalid Authorization header`);
      return res.status(401).json({ error: "Missing or invalid Authorization header" });
    }
    
    const apiKey = authHeader.slice(7); // Remove 'Bearer ' prefix
    
    if (apiKey !== CACHE_API_KEY) {
      logWarn(`🚫 Invalid API key for cache cleanup`);
      return res.status(401).json({ error: "Invalid API key" });
    }
    
    try {
      logInfo("🧹 Manual cache cleanup triggered via API");
      const cleanedCount = cleanExpiredCacheFiles();
      res.json({
        success: true,
        message: `Cache cleanup completed: removed ${cleanedCount} expired files`,
        cleanedFiles: cleanedCount
      });
    } catch (err) {
      logError(`💥 Error during manual cache cleanup: ${err.message}`);
      res.status(500).json({ error: "Failed to cleanup cache" });
    }
  });
}

app.listen(3000, () => {
  logInfo("✅ Proxy running on port 3000");
  logInfo(`🏷️  Version: ${APP_VERSION}`);
  logInfo(`📊 Log level: ${LOG_LEVEL}`);
  if (ACCESS_LOG_FILE_JSON) {
    logInfo(`📝 Access log (JSON): ${ACCESS_LOG_FILE_JSON}`);
  }
  if (ACCESS_LOG_FILE_TEXT) {
    logInfo(`📝 Access log (text): ${ACCESS_LOG_FILE_TEXT}`);
  }
  if (!ACCESS_LOG_FILE_JSON && !ACCESS_LOG_FILE_TEXT) {
    logInfo("📝 Access log: disabled (set ACCESS_LOG_FILE_JSON or ACCESS_LOG_FILE_TEXT to enable)");
  }
  logInfo(`🗂️  Service configuration: ${CONFIG_SOURCE_DESCRIPTION}`);
  logInfo(`🔢 Parameter mode: ${USE_POSITIONAL_PARAMS ? 'Positional ({1}, {2}, {3}, ...)' : 'Named (key/value pairs)'}`);
  logInfo(`💾 Cache directory: ${CACHE_DIR}`);
  
  // Check if any services have caching enabled
  const cachingEnabled = Object.values(CACHE_TIMEOUTS).some(timeout => timeout > 0);
  
  if (CACHE_API_KEY) {
    logInfo(`🔐 Cache management API key: ${CACHE_API_KEY.slice(0, 4)}***`);
    logInfo("🔧 Cache management endpoints enabled");
    logInfo("🗑️  Cache invalidation URLs:");
    const maskedApiKey = `${CACHE_API_KEY.slice(0, 4)}***`;
    for (const service of Object.keys(URL_PATTERNS)) {
      logInfo(`     DELETE /invalidate-cache/${service}`);
      logInfo(`     curl -X DELETE http://localhost:3000/invalidate-cache/${service} -H "Authorization: Bearer ${maskedApiKey}"`);
    }
    logInfo("     POST /cleanup-cache");
    logInfo(`     curl -X POST http://localhost:3000/cleanup-cache -H "Authorization: Bearer ${maskedApiKey}"`);
  } else {
    logInfo("🚫 Cache management disabled (no CACHE_API_KEY provided)");
  }
  
  if (cachingEnabled) {
    startCacheCleanupScheduler();
  } else {
    logInfo("🚫 Cache cleanup disabled (no services have caching enabled)");
  }
  
  logInfo("📚 Available services and their parameters:");
  
  for (const [service, pattern] of Object.entries(URL_PATTERNS)) {
    const placeholders = [...pattern.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    const cacheTimeout = CACHE_TIMEOUTS[service];
    const chunkedSize = CHUNKED_SIZES[service];
    logInfo(`  🔸 ${service}:`);
    logInfo(`     URL pattern: ${pattern}`);
    logInfo(`     Parameters: ${placeholders.length > 0 ? placeholders.join(', ') : 'none'}`);
    logInfo(`     Cache timeout: ${cacheTimeout > 0 ? `${cacheTimeout} seconds` : 'disabled'}`);
    logInfo(`     Chunked size: ${chunkedSize > 0 ? `${chunkedSize} bytes` : 'disabled'}`);
    if (SERVICE_FORWARD_HEADERS[service]) {
      logInfo(`     Forwarded client headers: ${SERVICE_FORWARD_HEADERS[service].join(", ")}${cacheTimeout > 0 ? " (requests sending these bypass the cache)" : ""}`);
    }
    if (SERVICE_HEADER_TEMPLATES[service]) {
      logInfo(`     Upstream headers:`);
      for (const [headerName, template] of Object.entries(SERVICE_HEADER_TEMPLATES[service])) {
        logInfo(`       ${headerName}: ${describeHeaderValue(template)}`);
      }
    }
    
    if (USE_POSITIONAL_PARAMS && placeholders.some(p => /^\d+$/.test(p))) {
      const examplePath = placeholders.filter(p => /^\d+$/.test(p)).map(p => `<value${p}>`).join('/');
      const exampleUrl = MULTI_SERVICE ? `/service/${service}/${examplePath}` : `/${examplePath}`;
      logInfo(`     Example URL: ${exampleUrl}`);
    }
  }
  
  if (ALLOWED.length > 0) {
    logInfo("🛡️  Allow-list rules:");
    ALLOWED.forEach((rule, index) => {
      const ruleStr = Object.entries(rule).map(([key, regex]) => `${key}=${regex.source}`).join('; ');
      logInfo(`  🔸 Rule ${index + 1}: ${ruleStr}`);
    });
  } else {
    logInfo("🛡️  Allow-list: All requests allowed (no restrictions)");
  }
});
