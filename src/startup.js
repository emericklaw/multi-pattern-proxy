// The startup log: version, configuration source, services, cache and allow-list settings.
// Also starts the cache cleanup scheduler when any service has caching enabled.
import { describeHeaderValue } from "./config.js";
import { placeholdersOf } from "./params.js";

export function logStartup(config, { logger, cache }) {
  const log = (msg) => logger.info(msg);

  log("✅ Proxy running on port 3000");
  log(`🏷️  Version: ${config.version}`);
  log(`📊 Log level: ${logger.levelName}`);
  if (config.accessLogJson) log(`📝 Access log (JSON): ${config.accessLogJson}`);
  if (config.accessLogText) log(`📝 Access log (text): ${config.accessLogText}`);
  if (!config.accessLogJson && !config.accessLogText) {
    log("📝 Access log: disabled (set ACCESS_LOG_FILE_JSON or ACCESS_LOG_FILE_TEXT to enable)");
  }
  log(`🗂️  Service configuration: ${config.source}`);
  log(`🔢 Parameter mode: ${config.positional ? "Positional ({1}, {2}, {3}, ...)" : "Named (key/value pairs)"}`);
  log(`💾 Cache directory: ${cache.dir}`);
  log(`⏱️  Upstream timeout: ${config.upstreamTimeout > 0 ? `${config.upstreamTimeout} seconds without data` : "disabled"}`);
  if (config.trustProxy === false) {
    log("🌐 Trusted proxies: none (client IP is the connecting address; X-Forwarded-For is ignored)");
  } else {
    log(`🌐 Trusted proxies: ${config.trustProxySetting}`);
    if (config.trustProxy === true) {
      logger.warn("⚠️  TRUST_PROXY=true believes X-Forwarded-For from any client: only use it if every request reaches the proxy through your load balancer");
    }
  }

  const services = Object.entries(config.services);
  const cachingEnabled = services.some(([, svc]) => svc.cache > 0);

  if (config.cacheApiKey) {
    const maskedApiKey = `${config.cacheApiKey.slice(0, 4)}***`;
    log(`🔐 Cache management API key: ${maskedApiKey}`);
    log("🔧 Cache management endpoints enabled");
    log("🗑️  Cache invalidation URLs:");
    for (const [service] of services) {
      log(`     DELETE /invalidate-cache/${service}`);
      log(`     curl -X DELETE http://localhost:3000/invalidate-cache/${service} -H "Authorization: Bearer ${maskedApiKey}"`);
    }
    log("     POST /cleanup-cache");
    log(`     curl -X POST http://localhost:3000/cleanup-cache -H "Authorization: Bearer ${maskedApiKey}"`);
  } else {
    log("🚫 Cache management disabled (no CACHE_API_KEY provided)");
  }

  if (cachingEnabled) {
    cache.startScheduler(config.cacheCleanupInterval);
  } else {
    log("🚫 Cache cleanup disabled (no services have caching enabled)");
  }

  log("📚 Available services and their parameters:");
  for (const [service, svc] of services) {
    const placeholders = placeholdersOf(svc.url);
    log(`  🔸 ${service}:`);
    log(`     URL pattern: ${svc.url}`);
    log(`     Parameters: ${placeholders.length > 0 ? placeholders.join(", ") : "none"}`);
    log(`     Cache timeout: ${svc.cache > 0 ? `${svc.cache} seconds` : "disabled"}`);
    log(`     Chunked size: ${svc.chunkedSize > 0 ? `${svc.chunkedSize} bytes` : "disabled"}`);
    if (svc.forwardHeaders) {
      log(`     Forwarded client headers: ${svc.forwardHeaders.join(", ")}${svc.cache > 0 ? " (requests sending these bypass the cache)" : ""}`);
    }
    if (svc.forwardQuery) {
      const names = svc.forwardQuery === "all" ? "all" : svc.forwardQuery.join(", ");
      log(`     Forwarded query parameters: ${names}${svc.cache > 0 ? " (each combination is cached separately)" : ""}`);
    }
    if (svc.headerTemplates) {
      log(`     Upstream headers:`);
      for (const [headerName, template] of Object.entries(svc.headerTemplates)) {
        log(`       ${headerName}: ${describeHeaderValue(template)}`);
      }
    }
    if (config.positional && placeholders.some((p) => /^\d+$/.test(p))) {
      const examplePath = placeholders.filter((p) => /^\d+$/.test(p)).map((p) => `<value${p}>`).join("/");
      log(`     Example URL: ${config.multiService ? `/service/${service}/${examplePath}` : `/${examplePath}`}`);
    }
  }

  if (config.allowed.length > 0) {
    log("🛡️  Allow-list rules:");
    config.allowed.forEach((rule, index) => {
      const ruleStr = Object.entries(rule).map(([key, regex]) => `${key}=${regex.source}`).join("; ");
      log(`  🔸 Rule ${index + 1}: ${ruleStr}`);
    });
  } else {
    log("🛡️  Allow-list: All requests allowed (no restrictions)");
  }
}
