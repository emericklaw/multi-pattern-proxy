// Builds the Express app from a loaded configuration. No listening, no process exits.
import express from "express";
import { createAccessLog } from "./accessLog.js";
import { createCache } from "./cache.js";
import { createLogger, DEFAULT_SENSITIVE_HEADERS, redactHeaders } from "./logger.js";
import { createProxyHandler } from "./proxy.js";
import { registerCacheAdminRoutes, registerServiceRoutes } from "./routes.js";

export const DEFAULT_CACHE_DIR = "/cache";

/**
 * @param {object} config  from loadConfig()
 * @param {{ logger?: object, cacheDir?: string, fetchImpl?: typeof fetch }} [options]
 * @returns {import("express").Express}  with app.locals.cache and app.locals.close()
 */
export function createApp(config, { logger = createLogger("INFO"), cacheDir = DEFAULT_CACHE_DIR, fetchImpl } = {}) {
  const app = express();
  app.disable("x-powered-by");
  // Which proxies' X-Forwarded-For to believe for req.ip (TRUST_PROXY); by default none
  app.set("trust proxy", config.trustProxy ?? false);

  const timeouts = Object.fromEntries(Object.entries(config.services).map(([name, svc]) => [name, svc.cache]));
  const cache = createCache({ dir: cacheDir, timeouts, logger });
  const accessLog = createAccessLog({ jsonPath: config.accessLogJson, textPath: config.accessLogText, logger });

  // Forwarded header values are client credentials more often than not: keep them out of logs too
  const sensitiveHeaders = new Set(DEFAULT_SENSITIVE_HEADERS);
  for (const svc of Object.values(config.services)) svc.forwardHeaders?.forEach((h) => sensitiveHeaders.add(h));

  app.use((req, res, next) => {
    // Set CORS on every response, including errors, so browser clients can read error statuses
    res.setHeader("Access-Control-Allow-Origin", "*");
    // Proxied content is served from this origin: stop browsers guessing a different (e.g. HTML) type
    res.setHeader("X-Content-Type-Options", "nosniff");
    logger.info(`${req.method} ${req.url}`);
    if (logger.isEnabled("TRACE")) logger.trace(`Request headers:`, redactHeaders(req.headers, sensitiveHeaders));
    logger.debug(`Request path: ${req.path}`);
    logger.debug(`Request params:`, req.params);
    next();
  });
  app.use(accessLog.middleware);

  const handle = createProxyHandler({ config, cache, logger, fetchImpl });
  registerServiceRoutes(app, { config, handle, logger });
  registerCacheAdminRoutes(app, { config, cache, logger });

  // Unexpected errors (including rejected async handlers, which Express 5 passes here) get a JSON 500
  // rather than Express's default HTML page, which includes a stack trace outside production.
  // Client errors raised by Express itself (e.g. 400 for malformed percent-encoding) keep their status.
  app.use((err, req, res, next) => {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) logger.error(`💥 Unhandled error for ${req.method} ${req.url}: ${err.stack || err.message}`);
    if (res.headersSent) return next(err);
    res.status(status).json({ error: status === 500 ? "Internal server error" : "Bad request" });
  });

  app.locals.cache = cache;
  app.locals.close = () => accessLog.close();
  return app;
}
