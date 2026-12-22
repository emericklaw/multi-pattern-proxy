// Per-request access logs: JSON lines and/or plain text, written when each response finishes.
import fs from "node:fs";
import path from "node:path";

function openLogStream(filePath, label, logger) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const stream = fs.createWriteStream(filePath, { flags: "a" });
  stream.on("error", (err) => logger.error(`${label} write error: ${err.message}`));
  return stream;
}

/** One plain-text line for an access log entry. */
export function formatTextEntry(entry) {
  const { timestamp, method, path: reqPath, ip, status, durationMs, service = "-", targetUrl = "-", bytes = "-", cache = "-" } = entry;
  const clean = (v) => String(v).replace(/[\r\n]+/g, "");
  const incomplete = entry.incomplete ? " incomplete" : "";
  return `[${clean(timestamp)}] ${clean(status)} ${clean(method)} ${clean(reqPath)} ${clean(ip)} ${clean(bytes)}B ${clean(durationMs)}ms cache=${clean(cache)} service=${clean(service)} target=${clean(targetUrl)}${incomplete}\n`;
}

/**
 * Handlers add details for the log line to `res.locals.accessLog` (service, params, targetUrl, bytes, cache).
 * @returns {{ middleware: Function, close: Function }}
 */
export function createAccessLog({ jsonPath, textPath, logger }) {
  const jsonStream = jsonPath ? openLogStream(jsonPath, "Access log (JSON)", logger) : null;
  const textStream = textPath ? openLogStream(textPath, "Access log (text)", logger) : null;

  function write(entry) {
    if (jsonStream) {
      try {
        jsonStream.write(JSON.stringify(entry) + "\n");
      } catch (err) {
        logger.error(`Failed to write JSON access log entry: ${err.message}`);
      }
    }
    if (textStream) {
      try {
        textStream.write(formatTextEntry(entry));
      } catch (err) {
        logger.error(`Failed to write text access log entry: ${err.message}`);
      }
    }
  }

  function middleware(req, res, next) {
    if (!jsonStream && !textStream) return next();

    const startTime = Date.now();
    // req.ip only uses X-Forwarded-For when the connection comes from a trusted proxy (TRUST_PROXY):
    // otherwise any client could choose the IP that gets logged
    const ip = req.ip || "";
    // "close" also fires when the connection ends before the response is complete
    res.on("close", () => {
      write({
        timestamp: new Date(startTime).toISOString(),
        method: req.method,
        path: req.originalUrl || req.url,
        ip,
        status: res.statusCode,
        durationMs: Date.now() - startTime,
        ...(res.locals.accessLog || {}),
        ...(res.writableFinished ? {} : { incomplete: true }),
      });
    });
    next();
  }

  function close() {
    jsonStream?.end();
    textStream?.end();
  }

  return { middleware, close };
}
