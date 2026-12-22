// A local mock upstream that records every request it receives.
//
//   /status/<code>   -> responds with that status, a JSON error body and rate-limit headers
//   /binary/...      -> 4 raw bytes, application/octet-stream
//   /big/...         -> 100,000 bytes of text (for chunking)
//   /notype/...      -> body with no Content-Type header
//   /redirect?to=<url-encoded URL> -> 302 to that URL
//   /hang/...        -> never responds
//   /stall/<len>/... -> sends headers and "partial", then nothing more (Content-Length <len>, or none if 0)
//   /drip/<n>/<ms>   -> n bytes ("abc..."), one every <ms> milliseconds, no Content-Length
//   /unsized/<bytes> -> <bytes> bytes of "u" in 64 KiB writes, no Content-Length
//   /gate/<name>     -> 256 KiB of "a", then waits for release(name), then 256 KiB of "b" (with Content-Length)
//   /etag/...        -> body "versioned" with ETag "v1" and a Last-Modified date
//   /ranged/...      -> 1000 bytes (byte i = i % 256), ETag "r1", Accept-Ranges: bytes; honours a
//                       single Range (206 / 416) and If-Range
//   /gzrange/...     -> a gzip-encoded 206 (which can't be relayed)
//   anything else    -> 200 JSON echo of { method, url, headers }
//
// `aborted` lists the URLs of requests whose connection closed before the response was complete.
import http from "node:http";
import zlib from "node:zlib";

/** The body of /ranged: byte i is i % 256. */
export const RANGED_BODY = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

export async function startUpstream() {
  const requests = [];
  const aborted = [];
  const gates = new Map();
  const gate = (name) => {
    if (!gates.has(name)) {
      let release;
      const promise = new Promise((resolve) => (release = resolve));
      gates.set(name, { promise, release });
    }
    return gates.get(name);
  };

  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    res.on("close", () => {
      if (!res.writableFinished) aborted.push(req.url);
    });

    if (req.url.startsWith("/hang")) return;
    if (req.url.startsWith("/stall/")) {
      const length = Number(req.url.split("/")[2]);
      res.setHeader("content-type", "text/plain");
      if (length > 0) res.setHeader("content-length", String(length));
      res.write("partial");
      return;
    }
    if (req.url.startsWith("/drip/")) {
      const [, , n, ms] = req.url.split("/").map((v) => Number(v));
      res.setHeader("content-type", "text/plain");
      let sent = 0;
      const timer = setInterval(() => {
        res.write(String.fromCharCode(97 + (sent % 26)));
        if (++sent === n) {
          clearInterval(timer);
          res.end();
        }
      }, ms);
      res.on("close", () => clearInterval(timer));
      return;
    }
    if (req.url.startsWith("/unsized/")) {
      let remaining = Number(req.url.split("/")[2]);
      res.setHeader("content-type", "application/octet-stream");
      const piece = Buffer.alloc(64 * 1024, "u");
      while (remaining > 0) {
        res.write(piece.subarray(0, Math.min(piece.length, remaining)));
        remaining -= piece.length;
      }
      return res.end();
    }
    if (req.url.startsWith("/gate/")) {
      const half = 256 * 1024;
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-length", String(half * 2));
      res.write(Buffer.alloc(half, "a"));
      gate(req.url.split("/")[2]).promise.then(() => res.end(Buffer.alloc(half, "b")));
      return;
    }
    if (req.url.startsWith("/ranged")) {
      const size = RANGED_BODY.length;
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("accept-ranges", "bytes");
      res.setHeader("etag", '"r1"');
      const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
      const ifRange = req.headers["if-range"];
      if (match && (match[1] || match[2]) && (!ifRange || ifRange === '"r1"')) {
        const start = match[1] === "" ? Math.max(0, size - Number(match[2])) : Number(match[1]);
        const end = match[1] !== "" && match[2] !== "" ? Math.min(Number(match[2]), size - 1) : size - 1;
        if (start >= size) {
          res.statusCode = 416;
          res.setHeader("content-range", `bytes */${size}`);
          return res.end();
        }
        res.statusCode = 206;
        res.setHeader("content-range", `bytes ${start}-${end}/${size}`);
        res.setHeader("content-length", String(end - start + 1));
        return res.end(req.method === "HEAD" ? undefined : RANGED_BODY.subarray(start, end + 1));
      }
      res.setHeader("content-length", String(size));
      return res.end(req.method === "HEAD" ? undefined : RANGED_BODY);
    }
    if (req.url.startsWith("/gzrange")) {
      res.statusCode = 206;
      res.setHeader("content-encoding", "gzip");
      res.setHeader("content-range", "bytes 0-9/100");
      return res.end(zlib.gzipSync("0123456789"));
    }
    if (req.url.startsWith("/etag")) {
      res.setHeader("content-type", "text/plain");
      res.setHeader("etag", '"v1"');
      res.setHeader("last-modified", "Tue, 01 Dec 2026 10:00:00 GMT");
      return res.end("versioned");
    }

    if (req.url.startsWith("/status/")) {
      res.statusCode = Number(req.url.split("/")[2]);
      res.setHeader("content-type", "application/json");
      res.setHeader("x-ratelimit-remaining", "0");
      return res.end(JSON.stringify({ message: "upstream error" }));
    }
    if (req.url.startsWith("/binary")) {
      res.setHeader("content-type", "application/octet-stream");
      return res.end(Buffer.from([0, 1, 2, 255]));
    }
    if (req.url.startsWith("/big")) {
      res.setHeader("content-type", "text/plain");
      res.setHeader("content-length", "100000");
      return res.end(req.method === "HEAD" ? undefined : "x".repeat(100_000));
    }
    if (req.url.startsWith("/notype")) {
      return res.end("raw body");
    }
    if (req.url.startsWith("/redirect?to=")) {
      res.statusCode = 302;
      res.setHeader("location", decodeURIComponent(req.url.slice("/redirect?to=".length)));
      return res.end();
    }

    res.setHeader("content-type", "application/json");
    res.setHeader("x-ratelimit-remaining", "59");
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    aborted,
    /** Let a waiting /gate/<name> response finish. */
    release: (name) => gate(name).release(),
    /** Number of upstream requests whose URL starts with `prefix`. */
    hits: (prefix) => requests.filter((r) => r.url.startsWith(prefix)).length,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A URL on a port with nothing listening, for "upstream unreachable" tests. */
export async function unusedPortUrl() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}
