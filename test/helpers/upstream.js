// A local mock upstream that records every request it receives.
//
//   /status/<code>   -> responds with that status, a JSON error body and rate-limit headers
//   /binary/...      -> 4 raw bytes, application/octet-stream
//   /big/...         -> 100,000 bytes of text (for chunking)
//   /notype/...      -> body with no Content-Type header
//   /redirect?to=<url-encoded URL> -> 302 to that URL
//   anything else    -> 200 JSON echo of { method, url, headers }
import http from "node:http";

export async function startUpstream() {
  const requests = [];

  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });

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
      return res.end("x".repeat(100_000));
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
    /** Number of upstream requests whose URL starts with `prefix`. */
    hits: (prefix) => requests.filter((r) => r.url.startsWith(prefix)).length,
    close: () => new Promise((resolve) => server.close(resolve)),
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
