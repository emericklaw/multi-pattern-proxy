// Express routes: proxied service requests and the cache management API.
import crypto from "node:crypto";

/** Constant-time string comparison (hashing first makes the lengths equal). */
function safeEqual(a, b) {
  const hash = (s) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

/**
 * The rest of the request path as one decoded string, from an optional `{*path}` wildcard.
 * Express 5 gives the wildcard as an array of decoded segments; joining them back keeps the
 * Express 4 behaviour of splitting on "/" after decoding (so "%2F" also separates segments).
 */
function restOfPath(req) {
  return (req.params.path ?? []).join("/");
}

/**
 * Single URL_PATTERN mode: GET /<segments...>
 * Multi-service mode:      GET /service/<name>/<segments...>, plus CORS preflight for services with forward_headers
 */
export function registerServiceRoutes(app, { config, handle, logger }) {
  if (!config.multiService) {
    app.get("/{*path}", async (req, res) => {
      const reqPath = restOfPath(req);
      if (!reqPath) {
        logger.warn(`❌ Empty path provided`);
        return res.status(400).json({ error: "Path required" });
      }
      const segments = reqPath.split("/").filter((s) => s); // Remove empty segments
      await handle(req, res, "DEFAULT", segments);
    });
    return;
  }

  // Browsers send OPTIONS before any cross-origin request carrying e.g. an Authorization header
  const anyForwardHeaders = Object.values(config.services).some((svc) => svc.forwardHeaders);
  if (anyForwardHeaders) {
    app.options("/service/:service/{*path}", (req, res) => {
      const forwardHeaders = config.services[req.params.service]?.forwardHeaders;
      if (!forwardHeaders) return res.sendStatus(404);
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", forwardHeaders.join(", "));
      res.setHeader("Access-Control-Max-Age", "86400");
      res.sendStatus(204);
    });
  }

  app.get("/service/:service/{*path}", async (req, res) => {
    const service = req.params.service;
    if (!config.services[service]) {
      logger.warn(`❌ Invalid service requested: ${service}`);
      return res.status(400).json({ error: "Invalid service" });
    }
    const segments = restOfPath(req).split("/");
    await handle(req, res, service, segments);
  });
}

/** Cache management endpoints, only registered when CACHE_API_KEY is set. */
export function registerCacheAdminRoutes(app, { config, cache, logger }) {
  if (!config.cacheApiKey) return;

  // Returns true if the request carries "Authorization: Bearer <CACHE_API_KEY>"; otherwise responds 401.
  function authorize(req, res, action) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      logger.warn(`🚫 Missing or invalid Authorization header`);
      res.status(401).json({ error: "Missing or invalid Authorization header" });
      return false;
    }
    if (!safeEqual(authHeader.slice(7), config.cacheApiKey)) {
      logger.warn(`🚫 Invalid API key for ${action}`);
      res.status(401).json({ error: "Invalid API key" });
      return false;
    }
    return true;
  }

  app.delete("/invalidate-cache/:service", async (req, res) => {
    const { service } = req.params;
    if (!authorize(req, res, "cache invalidation")) return;

    if (!config.services[service]) {
      logger.warn(`❌ Invalid service for cache invalidation: ${service}`);
      return res.status(400).json({ error: "Invalid service" });
    }

    try {
      const { found, deleted } = cache.invalidate(service);
      if (!found) {
        return res.json({ success: true, message: `No cache files found for service: ${service}`, deletedFiles: 0 });
      }
      logger.info(`🗑️ Invalidated ${deleted} cache files for service: ${service}`);
      res.json({ success: true, message: `Invalidated ${deleted} cache files for service: ${service}`, deletedFiles: deleted });
    } catch (err) {
      logger.error(`💥 Error invalidating cache for service ${service}: ${err.message}`);
      res.status(500).json({ error: "Failed to invalidate cache" });
    }
  });

  app.post("/cleanup-cache", async (req, res) => {
    if (!authorize(req, res, "cache cleanup")) return;
    try {
      logger.info("🧹 Manual cache cleanup triggered via API");
      const cleanedCount = cache.cleanExpired();
      res.json({ success: true, message: `Cache cleanup completed: removed ${cleanedCount} expired files`, cleanedFiles: cleanedCount });
    } catch (err) {
      logger.error(`💥 Error during manual cache cleanup: ${err.message}`);
      res.status(500).json({ error: "Failed to cleanup cache" });
    }
  });
}
