// File cache: /cache/<service>/<md5(targetUrl)>.cache (body) + .meta (JSON metadata).
// Freshness is judged by the .meta file's modification time against the service's timeout.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * @param {{ dir?: string, timeouts: Record<string, number>, logger: object }} options
 *   timeouts: service name -> cache timeout in seconds (0 = caching disabled)
 */
export function createCache({ dir = "/cache", timeouts, logger }) {
  function ensureDir(service) {
    const serviceDir = path.join(dir, service);
    if (!fs.existsSync(serviceDir)) fs.mkdirSync(serviceDir, { recursive: true });
    return serviceDir;
  }

  function keyFor(targetUrl) {
    return crypto.createHash("md5").update(targetUrl).digest("hex");
  }

  function paths(service, cacheKey) {
    const serviceDir = ensureDir(service);
    return {
      content: path.join(serviceDir, `${cacheKey}.cache`),
      metadata: path.join(serviceDir, `${cacheKey}.meta`),
    };
  }

  function isValid(filePaths, cacheTimeout) {
    if (!fs.existsSync(filePaths.content) || !fs.existsSync(filePaths.metadata)) return false;
    const ageSeconds = (Date.now() - fs.statSync(filePaths.metadata).mtime.getTime()) / 1000;
    return ageSeconds < cacheTimeout;
  }

  function read(filePaths) {
    try {
      const metadata = JSON.parse(fs.readFileSync(filePaths.metadata, "utf8"));
      const content = fs.readFileSync(filePaths.content);
      return { metadata, content };
    } catch (err) {
      logger.error(`Error reading cache files: ${err.message}`);
      return null;
    }
  }

  // Write to a temporary file, then rename over the target: a concurrent reader sees either the
  // complete old file or the complete new one, never a partly written file.
  function writeAtomic(file, data) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  function write(filePaths, content, contentType, originalHeaders = {}, proxiedUrl = "", requestUrl = "") {
    try {
      const metadata = { proxiedUrl, requestUrl, contentType, timestamp: Date.now(), originalHeaders };
      // Content first: the metadata file's timestamp is what marks the entry as fresh
      writeAtomic(filePaths.content, content);
      writeAtomic(filePaths.metadata, JSON.stringify(metadata, null, 2));
      logger.debug(`📁 Cached files: ${filePaths.content} and ${filePaths.metadata}`);
    } catch (err) {
      logger.error(`Error writing cache files: ${err.message}`);
    }
  }

  function removePair(serviceDir, cacheFile) {
    const baseName = cacheFile.slice(0, -6); // Remove .cache extension
    const contentFile = path.join(serviceDir, cacheFile);
    const metadataFile = path.join(serviceDir, `${baseName}.meta`);
    if (fs.existsSync(contentFile)) fs.unlinkSync(contentFile);
    if (fs.existsSync(metadataFile)) fs.unlinkSync(metadataFile);
    return baseName;
  }

  /** Delete every cached file for a service. Returns { found: boolean, deleted: number }. */
  function invalidate(service) {
    const serviceDir = path.join(dir, service);
    if (!fs.existsSync(serviceDir)) return { found: false, deleted: 0 };
    let deleted = 0;
    for (const file of fs.readdirSync(serviceDir)) {
      if (file.endsWith(".cache")) {
        removePair(serviceDir, file);
        deleted++;
      }
    }
    return { found: true, deleted };
  }

  /** Remove expired files for every service that has a cache timeout. Returns the number removed. */
  function cleanExpired() {
    let totalCleaned = 0;
    try {
      if (!fs.existsSync(dir)) return totalCleaned;

      const services = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      for (const service of services) {
        const serviceDir = path.join(dir, service);
        const cacheTimeout = timeouts[service];
        // Skip cleanup if no cache timeout is set for this service
        if (!cacheTimeout || cacheTimeout <= 0) continue;

        try {
          let serviceCleaned = 0;
          for (const file of fs.readdirSync(serviceDir)) {
            if (!file.endsWith(".cache")) continue;
            const baseName = file.slice(0, -6);
            const filePaths = { content: path.join(serviceDir, file), metadata: path.join(serviceDir, `${baseName}.meta`) };
            if (!isValid(filePaths, cacheTimeout)) {
              removePair(serviceDir, file);
              serviceCleaned++;
              totalCleaned++;
              logger.debug(`🗑️ Cleaned expired cache files: ${baseName}`);
            }
          }
          if (serviceCleaned > 0) logger.info(`🧹 Cleaned ${serviceCleaned} expired cache files for service: ${service}`);
        } catch (err) {
          logger.error(`Error cleaning cache for service ${service}: ${err.message}`);
        }
      }

      if (totalCleaned > 0) logger.info(`✨ Cache cleanup completed: removed ${totalCleaned} expired files`);
    } catch (err) {
      logger.error(`Error during cache cleanup: ${err.message}`);
    }
    return totalCleaned;
  }

  /**
   * Run cleanExpired 5 minutes after startup, then every `intervalSeconds`.
   * Returns a function that stops the scheduler.
   */
  function startScheduler(intervalSeconds) {
    let interval;
    const initial = setTimeout(() => {
      logger.info("🧹 Starting initial cache cleanup...");
      cleanExpired();
      interval = setInterval(() => {
        logger.debug("🧹 Running scheduled cache cleanup...");
        cleanExpired();
      }, intervalSeconds * 1000);
    }, 5 * 60 * 1000);

    logger.info(`⏰ Cache cleanup scheduler started (runs every ${intervalSeconds / 60} minutes)`);
    return () => {
      clearTimeout(initial);
      clearInterval(interval);
    };
  }

  return { dir, keyFor, paths, isValid, read, write, invalidate, cleanExpired, startScheduler };
}
