// Handles one proxied request: parameters -> target URL -> cache or upstream -> response.
import {
  buildUrl,
  deriveFilenameFromUrl,
  hasDotSegment,
  isAllowed,
  parseNamed,
  parsePositional,
  validatePlaceholders,
} from "./params.js";

/** Write `buffer` to the response in `chunkSize` pieces using chunked transfer encoding. */
export function sendChunkedResponse(res, buffer, chunkSize) {
  res.setHeader("Transfer-Encoding", "chunked");
  let offset = 0;

  function sendNextChunk() {
    if (offset >= buffer.length) {
      res.end();
      return;
    }
    res.write(buffer.slice(offset, offset + chunkSize));
    offset += chunkSize;
    setImmediate(sendNextChunk);
  }
  sendNextChunk();
}

/**
 * Upstream request headers for a service: its configured `headers`, with any client headers listed
 * in `forward_headers` replacing configured headers of the same name.
 * Returns { headers, clientHeadersForwarded }.
 */
export function buildUpstreamHeaders(svc, requestHeaders) {
  const headers = { ...(svc.headers || {}) };
  let clientHeadersForwarded = false;
  for (const headerName of svc.forwardHeaders || []) {
    const value = requestHeaders[headerName];
    if (value === undefined || value === "") continue;
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === headerName) delete headers[existing];
    }
    headers[headerName] = Array.isArray(value) ? value.join(", ") : value;
    clientHeadersForwarded = true;
  }
  return { headers, clientHeadersForwarded };
}

/**
 * Content-Disposition value for a download (RFC 6266). Plain ASCII names are sent as-is. Anything
 * else (non-ASCII, quotes, backslashes, control characters) gets an ASCII fallback with those
 * characters replaced by "_", plus the exact name UTF-8 encoded in filename*.
 */
export function contentDisposition(filename) {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/gu, "_");
  if (fallback === filename) return `attachment; filename="${filename}"`;
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function setContentDisposition(res, filename) {
  if (filename) res.setHeader("Content-Disposition", contentDisposition(filename));
}

/**
 * @param {{ config: object, cache: object, logger: object, fetchImpl?: typeof fetch }} deps
 * @returns {(req, res, service: string, segments: string[]) => Promise<void>}
 */
export function createProxyHandler({ config, cache, logger, fetchImpl = fetch }) {
  return async function processRequest(req, res, service, segments) {
    logger.debug(`🔄 Processing request for service: ${service}`);
    logger.debug(`📝 URL segments:`, segments);

    const svc = config.services[service];

    let params;
    if (config.positional) {
      params = parsePositional(svc.url, segments, logger);
    } else {
      const parsed = parseNamed(segments, logger);
      if (parsed.error) return res.status(400).json({ error: parsed.error });
      params = parsed.params;
    }

    if (hasDotSegment(svc.url, params)) {
      logger.warn(`🚫 Rejected "." or ".." path segment:`, params);
      return res.status(400).json({ error: "Invalid path segment" });
    }

    const missing = validatePlaceholders(svc.url, params);
    if (missing) {
      logger.warn(`❌ Missing required parameter: ${missing}`);
      return res.status(400).json({ error: `Missing required parameter: ${missing}` });
    }

    if (!isAllowed(config.allowed, params)) {
      logger.warn(`🚫 Request not allowed for parameters:`, params);
      return res.status(403).json({ error: "Request not allowed" });
    }

    const targetUrl = buildUrl(svc.url, params);
    logger.debug(`🎯 Target URL: ${targetUrl}`);

    const { headers: upstreamHeaders, clientHeadersForwarded } = buildUpstreamHeaders(svc, req.headers);
    const cacheTimeout = svc.cache;
    const chunkedSize = svc.chunkedSize;
    // Responses fetched with client-supplied headers (e.g. a user's own token) may be specific to
    // that client, so they are never read from or written to the shared cache.
    const cacheBypassed = clientHeadersForwarded && cacheTimeout > 0;
    const useCache = cacheTimeout > 0 && !cacheBypassed;
    if (cacheBypassed) logger.debug(`🔑 Client headers forwarded: bypassing cache for this request`);
    const useChunking = chunkedSize > 0;

    if (useCache && serveFromCache()) return;

    try {
      logger.debug(`🌐 Fetching from upstream...`);
      const response = await fetchImpl(targetUrl, { headers: upstreamHeaders });
      logger.debug(`📡 Upstream response status: ${response.status}`);

      if (!response.ok) {
        logger.error(`❌ Upstream fetch failed with status: ${response.status}`);
        return res.status(response.status).json({ error: "Upstream fetch failed" });
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get("content-type") || "application/octet-stream";
      logger.debug(`✅ Successfully fetched ${buffer.length} bytes`);

      // Original headers are kept in the cache metadata
      const originalHeaders = {};
      for (const [key, value] of response.headers) originalHeaders[key] = value;

      if (useCache && response.status === 200) {
        const filePaths = cache.paths(service, cache.keyFor(targetUrl));
        cache.write(filePaths, buffer, contentType, originalHeaders, targetUrl, req.originalUrl || req.url);
      }

      logger.info(`✅ Served ${service} request: ${buffer.length} bytes`);

      res.locals.accessLog = {
        service,
        params,
        targetUrl,
        bytes: buffer.length,
        cache: cacheBypassed ? "BYPASS" : useCache ? "MISS" : "DISABLED",
      };

      res.setHeader("Content-Type", contentType);
      if (useCache) {
        res.setHeader("X-Cache", "MISS");
        res.setHeader("X-Cache-Age", "0");
        res.setHeader("X-Cache-Expires-In", cacheTimeout.toString());
        res.setHeader("X-Cache-Expires-At", new Date(Date.now() + cacheTimeout * 1000).toISOString());
        res.setHeader("Cache-Control", `public, max-age=${cacheTimeout}`);
      } else if (cacheBypassed) {
        res.setHeader("X-Cache", "BYPASS");
        res.setHeader("Cache-Control", "private, no-store");
      } else {
        res.setHeader("X-Cache", "DISABLED");
        res.setHeader("Cache-Control", clientHeadersForwarded ? "private, no-store" : "no-cache");
      }
      setContentDisposition(res, params.filename || deriveFilenameFromUrl(targetUrl));

      if (useChunking) {
        logger.info(`📦 Sending chunked response: ${buffer.length} bytes in ${chunkedSize} byte chunks`);
        sendChunkedResponse(res, buffer, chunkedSize);
      } else {
        res.setHeader("Content-Length", buffer.length.toString());
        res.send(buffer);
      }
    } catch (err) {
      logger.error(`💥 Error fetching target: ${err.message}`);
      res.status(500).json({ error: "Failed to fetch target" });
    }

    /** Send a fresh cached copy if there is one. Returns true if the response was sent. */
    function serveFromCache() {
      const filePaths = cache.paths(service, cache.keyFor(targetUrl));
      if (!cache.isValid(filePaths, cacheTimeout)) return false;

      logger.debug(`💾 Serving from cache: ${filePaths.content}`);
      const cached = cache.read(filePaths);
      if (!cached) return false;

      const cacheAgeSeconds = Math.floor((Date.now() - cached.metadata.timestamp) / 1000);
      const cacheExpiresInSeconds = Math.max(0, cacheTimeout - cacheAgeSeconds);
      const cacheExpiresAt = new Date(cached.metadata.timestamp + cacheTimeout * 1000);

      res.setHeader("Content-Type", cached.metadata.contentType || "application/octet-stream");
      res.setHeader("X-Cache", "HIT");
      res.setHeader("X-Cache-Age", cacheAgeSeconds.toString());
      res.setHeader("X-Cache-Expires-In", cacheExpiresInSeconds.toString());
      res.setHeader("X-Cache-Expires-At", cacheExpiresAt.toISOString());
      res.setHeader("Cache-Control", `public, max-age=${cacheExpiresInSeconds}`);
      setContentDisposition(res, params.filename || deriveFilenameFromUrl(cached.metadata.proxiedUrl || ""));

      res.locals.accessLog = {
        service,
        params,
        targetUrl: cached.metadata.proxiedUrl || "",
        bytes: cached.content.length,
        cache: "HIT",
      };
      if (useChunking) {
        logger.info(`✅ Served ${service} request from cache with chunking: ${cached.content.length} bytes (age: ${cacheAgeSeconds}s, chunk size: ${chunkedSize})`);
        sendChunkedResponse(res, cached.content, chunkedSize);
      } else {
        res.setHeader("Content-Length", cached.content.length.toString());
        logger.info(`✅ Served ${service} request from cache: ${cached.content.length} bytes (age: ${cacheAgeSeconds}s, expires in: ${cacheExpiresInSeconds}s)`);
        res.send(cached.content);
      }
      return true;
    }
  };
}
