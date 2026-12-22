// File cache: /cache/<service>/<md5(targetUrl)>.cache (body) + .meta (JSON metadata).
// Freshness is judged by the .meta file's modification time against the service's timeout.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";

/**
 * @param {{ dir?: string, timeouts: Record<string, number>, logger: object }} options
 *   timeouts: service name -> cache timeout in seconds (0 = caching disabled)
 */
const TEMP_FILE_MAX_IDLE_MS = 60 * 60 * 1000;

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

  /**
   * Open a cache entry for serving. Returns { metadata, size, createStream(options), close() }, or null
   * if the files can't be read. The content file is opened straight away, so a concurrent
   * replacement can't change what is served. Call createStream() (which then owns the open file)
   * or close().
   */
  function open(filePaths) {
    let fd;
    try {
      const metadata = JSON.parse(fs.readFileSync(filePaths.metadata, "utf8"));
      fd = fs.openSync(filePaths.content, "r");
      const { size } = fs.fstatSync(fd);
      return {
        metadata,
        size,
        createStream: (options = {}) => fs.createReadStream(null, { ...options, fd }),
        close: () => fs.closeSync(fd),
      };
    } catch (err) {
      if (fd !== undefined) fs.closeSync(fd);
      logger.error(`Error reading cache files: ${err.message}`);
      return null;
    }
  }

  function tempName(file) {
    return `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  }

  // Write to a temporary file, then rename over the target: a concurrent reader sees either the
  // complete old file or the complete new one, never a partly written file.
  function writeAtomic(file, data) {
    const tmp = tempName(file);
    try {
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  function buildMetadata({ contentType, originalHeaders = {}, proxiedUrl = "", requestUrl = "" }) {
    return { proxiedUrl, requestUrl, contentType, timestamp: Date.now(), originalHeaders };
  }

  /**
   * Stream a new entry into the cache. The content goes to a temporary file, which only replaces the
   * cache entry when commit() is called after the whole body has arrived; abort() discards it.
   * Cache write errors are logged, never thrown: they mustn't break the response being served.
   * Returns { write(chunk): Promise, commit(metadataFields): Promise, abort() }.
   */
  function openWriter(filePaths) {
    const tmp = tempName(filePaths.content);
    let failed = null;
    let stream = null;
    // Opened synchronously, so abort() can't run before the file exists and leave it behind
    try {
      stream = fs.createWriteStream(null, { fd: fs.openSync(tmp, "w") });
      stream.on("error", (err) => {
        failed = err;
      });
    } catch (err) {
      failed = err;
    }
    const discard = () => {
      stream?.destroy();
      fs.rmSync(tmp, { force: true });
    };

    return {
      write(chunk) {
        if (failed || !stream || stream.destroyed) return Promise.resolve();
        if (stream.write(chunk)) return Promise.resolve();
        return new Promise((resolve) => {
          const done = () => {
            stream.off("drain", done);
            stream.off("close", done);
            resolve();
          };
          stream.on("drain", done);
          stream.on("close", done);
        });
      },
      async commit(fields) {
        try {
          if (!failed) {
            stream.end();
            await finished(stream);
          }
          if (failed) throw failed;
          // Content first: the metadata file's timestamp is what marks the entry as fresh
          fs.renameSync(tmp, filePaths.content);
          writeAtomic(filePaths.metadata, JSON.stringify(buildMetadata(fields), null, 2));
          logger.debug(`📁 Cached files: ${filePaths.content} and ${filePaths.metadata}`);
        } catch (err) {
          discard();
          logger.error(`Error writing cache files: ${err.message}`);
        }
      },
      abort: discard,
    };
  }

  /** Write a complete entry in one go. */
  function write(filePaths, content, contentType, originalHeaders = {}, proxiedUrl = "", requestUrl = "") {
    try {
      const metadata = buildMetadata({ contentType, originalHeaders, proxiedUrl, requestUrl });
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

  // A temporary file that hasn't been written to for an hour belongs to a download that was cut off
  // when the process stopped (live downloads write to it until they finish or time out)
  function removeAbandonedTemp(file) {
    try {
      if (Date.now() - fs.statSync(file).mtime.getTime() > TEMP_FILE_MAX_IDLE_MS) {
        fs.rmSync(file, { force: true });
        logger.debug(`🗑️ Removed abandoned temporary cache file: ${file}`);
      }
    } catch {
      // Already gone (renamed into place or removed)
    }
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
            if (file.endsWith(".tmp")) {
              removeAbandonedTemp(path.join(serviceDir, file));
              continue;
            }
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

  return { dir, keyFor, paths, isValid, open, openWriter, write, invalidate, cleanExpired, startScheduler };
}
