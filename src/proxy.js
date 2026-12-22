// Handles one proxied request: parameters -> target URL -> cache or upstream -> response.
import {
  buildUrl,
  deriveFilenameFromUrl,
  hasDotSegment,
  isAllowed,
  mergeQuery,
  parseNamed,
  parsePositional,
  validatePlaceholders,
} from "./params.js";
import { ifRangeMatches, isSingleRange, parseRange } from "./range.js";

// Responses with no usable upstream Content-Length are held in memory up to this size, so small
// responses (most API calls) can still be sent with a Content-Length. Larger ones are streamed.
export const BUFFER_LIMIT = 1024 * 1024;

class UpstreamTimeoutError extends Error {}
class ClientGoneError extends Error {}

/**
 * The upstream Content-Length, if it is the length of the body fetch gives us. fetch decompresses
 * gzip/br responses, so a Content-Length alongside a Content-Encoding is the compressed size.
 */
export function usableContentLength(headers) {
  const encoding = headers.get("content-encoding");
  if (encoding && encoding.trim().toLowerCase() !== "identity") return null;
  const length = headers.get("content-length");
  return length !== null && /^\d+$/.test(length.trim()) ? Number(length) : null;
}

/** Splits incoming buffers into pieces of exactly `size` bytes; flush() returns the shorter remainder. */
export function createChunker(size) {
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      const pieces = [];
      while (pending.length >= size) {
        pieces.push(pending.subarray(0, size));
        pending = pending.subarray(size);
      }
      return pieces;
    },
    flush() {
      const rest = pending;
      pending = Buffer.alloc(0);
      return rest.length > 0 ? [rest] : [];
    },
  };
}

/** Write to the response, waiting while the client catches up. Rejects if the client disconnects. */
function writeToClient(res, data) {
  if (res.destroyed) return Promise.reject(new ClientGoneError());
  if (res.write(data)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new ClientGoneError());
    };
    res.on("drain", onDrain);
    res.on("close", onClose);
  });
}

/** A timer that only runs between start() and stop(). `ms` of 0 disables it. */
function idleTimer(ms, onTimeout) {
  let timer = null;
  return {
    start() {
      if (ms > 0) {
        clearTimeout(timer);
        timer = setTimeout(onTimeout, ms);
      }
    },
    stop() {
      clearTimeout(timer);
      timer = null;
    },
  };
}

/** Sends body chunks to the client, in exact `chunkSize` pieces when chunking is enabled. */
function createClientWriter(res, chunkSize) {
  const chunker = chunkSize > 0 ? createChunker(chunkSize) : null;
  return {
    async write(chunk) {
      for (const piece of chunker ? chunker.push(chunk) : [chunk]) await writeToClient(res, piece);
    },
    async end() {
      for (const piece of chunker ? chunker.flush() : []) await writeToClient(res, piece);
      res.end();
    },
  };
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

/** The request's query string as the client sent it (still percent-encoded), or "". */
function rawQueryOf(req) {
  const url = req.originalUrl || req.url;
  const index = url.indexOf("?");
  return index < 0 ? "" : url.slice(index + 1);
}

/** Set a header in a plain headers object, replacing any existing one with the same name in another case. */
function replaceHeader(headers, name, value) {
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === name) delete headers[existing];
  }
  headers[name] = value;
}

function setContentDisposition(res, filename) {
  if (filename) res.setHeader("Content-Disposition", contentDisposition(filename));
}

/**
 * Validators from the upstream (or the cached copy's original headers), so clients can revalidate
 * with If-None-Match / If-Modified-Since and get a 304.
 */
function setValidators(res, headers) {
  if (headers.etag) res.setHeader("ETag", headers.etag);
  if (headers["last-modified"]) res.setHeader("Last-Modified", headers["last-modified"]);
}

/**
 * @param {{ config: object, cache: object, logger: object, fetchImpl?: typeof fetch }} deps
 * @returns {(req, res, service: string, segments: string[]) => Promise<void>}
 */
export function createProxyHandler({ config, cache, logger, fetchImpl = fetch }) {
  const timeoutMs = (config.upstreamTimeout ?? 0) * 1000;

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

    let targetUrl = buildUrl(svc.url, params);
    if (svc.forwardQuery) targetUrl = mergeQuery(targetUrl, rawQueryOf(req), svc.forwardQuery, logger);
    logger.debug(`🎯 Target URL: ${targetUrl}`);

    const isHead = req.method === "HEAD";
    const { headers: upstreamHeaders, clientHeadersForwarded } = buildUpstreamHeaders(svc, req.headers);
    const cacheTimeout = svc.cache;
    const chunkedSize = svc.chunkedSize;
    // Responses fetched with client-supplied headers (e.g. a user's own token) may be specific to
    // that client, so they are never read from or written to the shared cache.
    const cacheBypassed = clientHeadersForwarded && cacheTimeout > 0;
    const useCache = cacheTimeout > 0 && !cacheBypassed;
    if (cacheBypassed) logger.debug(`🔑 Client headers forwarded: bypassing cache for this request`);
    const useChunking = chunkedSize > 0;
    const cacheMode = cacheBypassed ? "BYPASS" : useCache ? "MISS" : "DISABLED";

    if (useCache && (await serveFromCache())) return;

    // Resuming a download: ask the upstream for the same byte range. (fetch also sends
    // "Accept-Encoding: identity" with a Range, as the Fetch standard requires: the range counts the
    // bytes as sent, and a compressed body would be decompressed into different bytes.)
    const rangeRequested = !isHead && isSingleRange(req.headers.range);
    if (rangeRequested) {
      replaceHeader(upstreamHeaders, "range", req.headers.range.trim());
      if (req.headers["if-range"]) replaceHeader(upstreamHeaders, "if-range", req.headers["if-range"]);
    }

    // Aborted if the upstream sends nothing for UPSTREAM_TIMEOUT, or the client disconnects
    const controller = new AbortController();
    const timer = idleTimer(timeoutMs, () => controller.abort(new UpstreamTimeoutError()));
    const onClientClose = () => {
      if (!res.writableFinished) controller.abort(new ClientGoneError());
    };
    res.on("close", onClientClose);
    let cacheWriter = null;
    let bytes = 0;

    try {
      logger.debug(`🌐 Fetching from upstream...`);
      let response;
      timer.start();
      try {
        // HEAD only needs the headers: ask the upstream for headers only, rather than downloading the body
        response = await fetchImpl(targetUrl, { method: isHead ? "HEAD" : "GET", headers: upstreamHeaders, signal: controller.signal });
      } finally {
        timer.stop();
      }
      logger.debug(`📡 Upstream response status: ${response.status}`);

      if (rangeRequested && response.status === 416) {
        response.body?.cancel().catch(() => {});
        logger.warn(`❌ Range not satisfiable: ${req.headers.range}`);
        const contentRange = response.headers.get("content-range");
        if (contentRange) res.setHeader("Content-Range", contentRange);
        return res.status(416).json({ error: "Range not satisfiable" });
      }

      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        logger.error(`❌ Upstream fetch failed with status: ${response.status}`);
        return res.status(response.status).json({ error: "Upstream fetch failed" });
      }

      // A partial response (the upstream honoured the range) is relayed as-is and never cached
      const partial = response.status === 206;
      if (partial) {
        const encoding = response.headers.get("content-encoding");
        const contentRange = response.headers.get("content-range");
        if ((encoding && encoding.trim().toLowerCase() !== "identity") || !contentRange) {
          response.body?.cancel().catch(() => {});
          logger.error(`❌ Upstream sent a partial response that can't be relayed (Content-Encoding: ${encoding}, Content-Range: ${contentRange})`);
          return res.status(502).json({ error: "Invalid partial response from upstream" });
        }
        res.status(206);
        res.setHeader("Content-Range", contentRange);
        logger.debug(`📐 Upstream returned range ${contentRange}`);
      }

      const contentType = response.headers.get("content-type") || "application/octet-stream";
      // Original headers are kept in the cache metadata
      const originalHeaders = {};
      for (const [key, value] of response.headers) originalHeaders[key] = value;
      const contentLength = usableContentLength(response.headers);

      res.locals.accessLog = { service, params, targetUrl, bytes: 0, cache: cacheMode };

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
      setValidators(res, originalHeaders);
      if (response.headers.get("accept-ranges")?.trim().toLowerCase() === "bytes") res.setHeader("Accept-Ranges", "bytes");
      if (useChunking) res.setHeader("Transfer-Encoding", "chunked");
      else if (contentLength !== null) res.setHeader("Content-Length", contentLength.toString());

      if (isHead) {
        logger.info(`✅ Served ${service} HEAD request`);
        return res.end();
      }

      // The client already has this version: answer 304. If caching, still download into the cache.
      const notModified = req.fresh;
      if (notModified) {
        res.removeHeader("Content-Length");
        res.removeHeader("Transfer-Encoding");
        res.status(304).end();
      }

      if (useCache && response.status === 200 && response.body) {
        cacheWriter = cache.openWriter(cache.paths(service, cache.keyFor(targetUrl)));
      }
      if (notModified && !cacheWriter) {
        response.body?.cancel().catch(() => {});
        logger.info(`✅ Served ${service} request: not modified`);
        return;
      }

      const client = createClientWriter(res, chunkedSize);
      // With a known length or chunking, stream from the first byte. Otherwise hold up to
      // BUFFER_LIMIT so a small response can still be sent with a Content-Length.
      let streaming = useChunking || contentLength !== null;
      let held = [];
      let heldBytes = 0;
      // A client that was sent a Content-Length has the whole response once the last byte arrives,
      // and its next request should find the cached copy: so when caching, the chunk that completes
      // the body is kept back until the entry is committed. (Without a Content-Length, the client
      // only knows the response is complete when it ends, which already happens after the commit.)
      const holdBackLast = cacheWriter && !useChunking && contentLength !== null;
      let lastChunk = null;

      const reader = response.body?.getReader();
      while (reader) {
        timer.start();
        let result;
        try {
          result = await reader.read();
        } finally {
          timer.stop();
        }
        if (result.done) break;

        const chunk = Buffer.from(result.value.buffer, result.value.byteOffset, result.value.byteLength);
        bytes += chunk.length;
        if (cacheWriter) await cacheWriter.write(chunk);
        if (notModified) continue;
        if (streaming) {
          if (holdBackLast && bytes >= contentLength) lastChunk = chunk;
          else await client.write(chunk);
        } else {
          held.push(chunk);
          heldBytes += chunk.length;
          if (heldBytes > BUFFER_LIMIT) {
            streaming = true;
            await client.write(Buffer.concat(held));
            held = [];
          }
        }
      }

      // Commit before finishing the response, so the client's next request finds the cached copy
      if (cacheWriter) {
        await cacheWriter.commit({ contentType, originalHeaders, proxiedUrl: targetUrl, requestUrl: req.originalUrl || req.url });
        cacheWriter = null;
      }
      res.locals.accessLog.bytes = bytes;
      if (notModified) {
        logger.info(`✅ Served ${service} request: not modified (cached ${bytes} bytes)`);
        return;
      }
      if (!streaming) res.setHeader("Content-Length", heldBytes.toString());
      for (const chunk of lastChunk ? [lastChunk] : held) await client.write(chunk);
      await client.end();
      const rangeNote = partial ? ` (range ${res.getHeader("Content-Range")})` : "";
      logger.info(`✅ Served ${service} request: ${bytes} bytes${rangeNote}${useChunking ? ` in ${chunkedSize} byte chunks` : ""}`);
    } catch (err) {
      cacheWriter?.abort();
      if (res.locals.accessLog) res.locals.accessLog.bytes = bytes;
      const reason = controller.signal.aborted ? controller.signal.reason : err;
      if (reason instanceof ClientGoneError) {
        logger.warn(`🔌 Client disconnected: stopped ${service} request after ${bytes} bytes`);
        controller.abort(reason);
      } else if (reason instanceof UpstreamTimeoutError) {
        logger.error(`⏱️ Upstream sent no data for ${timeoutMs / 1000}s: gave up on ${service} request after ${bytes} bytes`);
        respondWithError(504, "Upstream timed out");
      } else {
        logger.error(`💥 Error fetching target: ${err.message}`);
        controller.abort(err);
        respondWithError(500, "Failed to fetch target");
      }
    } finally {
      timer.stop();
      res.off("close", onClientClose);
    }

    /** An error status if nothing has been sent yet; otherwise cut the response off so the client sees it is incomplete. */
    function respondWithError(status, message) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      for (const name of res.getHeaderNames()) {
        if (!["access-control-allow-origin", "x-content-type-options"].includes(name)) res.removeHeader(name);
      }
      res.status(status).json({ error: message });
    }

    /** Send a fresh cached copy if there is one. Returns true if the cache is handling the response. */
    async function serveFromCache() {
      const filePaths = cache.paths(service, cache.keyFor(targetUrl));
      if (!cache.isValid(filePaths, cacheTimeout)) return false;

      logger.debug(`💾 Serving from cache: ${filePaths.content}`);
      const entry = cache.open(filePaths);
      if (!entry) return false;
      const { metadata, size } = entry;

      const cacheAgeSeconds = Math.floor((Date.now() - metadata.timestamp) / 1000);
      const cacheExpiresInSeconds = Math.max(0, cacheTimeout - cacheAgeSeconds);
      const cacheExpiresAt = new Date(metadata.timestamp + cacheTimeout * 1000);

      res.setHeader("Content-Type", metadata.contentType || "application/octet-stream");
      res.setHeader("X-Cache", "HIT");
      res.setHeader("X-Cache-Age", cacheAgeSeconds.toString());
      res.setHeader("X-Cache-Expires-In", cacheExpiresInSeconds.toString());
      res.setHeader("X-Cache-Expires-At", cacheExpiresAt.toISOString());
      res.setHeader("Cache-Control", `public, max-age=${cacheExpiresInSeconds}`);
      setContentDisposition(res, params.filename || deriveFilenameFromUrl(metadata.proxiedUrl || ""));
      setValidators(res, metadata.originalHeaders || {});

      res.locals.accessLog = { service, params, targetUrl: metadata.proxiedUrl || "", bytes: size, cache: "HIT" };

      if (req.fresh) {
        entry.close();
        res.locals.accessLog.bytes = 0;
        logger.info(`✅ Served ${service} request from cache: not modified (age: ${cacheAgeSeconds}s)`);
        res.status(304).end();
        return true;
      }

      // Cached copies are complete files on disk, so any single range can be served from them
      res.setHeader("Accept-Ranges", "bytes");
      const originalHeaders = metadata.originalHeaders || {};
      const range =
        !isHead && req.headers.range !== undefined && ifRangeMatches(req.headers["if-range"], { etag: originalHeaders.etag, lastModified: originalHeaders["last-modified"] })
          ? parseRange(req.headers.range, size)
          : null;

      if (range?.unsatisfiable) {
        entry.close();
        res.removeHeader("Content-Disposition");
        res.setHeader("Content-Range", `bytes */${size}`);
        logger.warn(`❌ Range not satisfiable: ${req.headers.range} (cached file is ${size} bytes)`);
        res.status(416).json({ error: "Range not satisfiable" });
        return true;
      }

      const length = range ? range.end - range.start + 1 : size;
      if (range) {
        res.status(206);
        res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
        res.locals.accessLog.bytes = length;
      }
      if (useChunking) res.setHeader("Transfer-Encoding", "chunked");
      else res.setHeader("Content-Length", length.toString());

      if (isHead) {
        entry.close();
        logger.info(`✅ Served ${service} HEAD request from cache (age: ${cacheAgeSeconds}s)`);
        res.end();
        return true;
      }

      const detail = useChunking ? `chunk size: ${chunkedSize}` : `expires in: ${cacheExpiresInSeconds}s`;
      const rangeNote = range ? `, range ${range.start}-${range.end}/${size}` : "";
      try {
        await streamFile(entry.createStream(range ? { start: range.start, end: range.end } : {}), createClientWriter(res, chunkedSize));
        logger.info(`✅ Served ${service} request from cache: ${length} bytes (age: ${cacheAgeSeconds}s, ${detail}${rangeNote})`);
      } catch (err) {
        if (err instanceof ClientGoneError) {
          logger.warn(`🔌 Client disconnected during cached ${service} response`);
        } else {
          logger.error(`Error reading cache files: ${err.message}`);
          res.destroy();
        }
      }
      return true;
    }
  };
}

/** Send a file stream to the client, closing the file if the client goes away. */
async function streamFile(stream, client) {
  try {
    for await (const chunk of stream) await client.write(chunk);
    await client.end();
  } finally {
    stream.destroy();
  }
}
