# Release Notes

## v1.7 - JSON Service Configuration (2026-12-22)

### 🚀 New Features

- **`CONFIG_FILE` Support**: Services can now be defined in a JSON file mounted into the container (`CONFIG_FILE=/config/services.json`). The file contains a list of services, each with `name`, `url` and optional `cache`, `chunked_size`, `headers`, `forward_headers` and `description` fields. See [`services.example.json`](https://github.com/emericklaw/multi-pattern-proxy/blob/master/services.example.json).
- **JSON `URL_PATTERNS`**: If `URL_PATTERNS` starts with `[`, it is parsed as a JSON service list in the same format as `CONFIG_FILE`, so services can be defined inline in Docker Compose (using a YAML `|` block) without the delimiter limits of the string format.
- **Configuration Validation**: JSON service lists are checked at startup. Missing `name` or `url`, duplicate names, unsafe names (only letters, numbers, `_`, `.` and `-` are allowed; `.` and `..` are rejected), non-integer `cache` or `chunked_size` values and invalid JSON all stop the server with a list of every problem found. Unknown fields produce a warning.
- **Client-Supplied Tokens (`forward_headers`)**: JSON services accept an optional `forward_headers` list of client request headers to pass through to the upstream, for example `["Authorization"]`, so users of the proxy can authenticate with their own GitHub token and get their own rate limit. The proxy adds no credentials of its own, and requests without a token are made anonymously. Requests carrying forwarded headers **bypass the cache** in both directions (`X-Cache: BYPASS`, `Cache-Control: private, no-store`, `cache=BYPASS` in the access log), so one user's authenticated response is never served to another. Services with `forward_headers` answer CORS `OPTIONS` preflight requests so browser clients can send `Authorization`.
- **Query String Pass-Through (`forward_query`)**: JSON services accept `forward_query`: `true` passes the client's query string through to the upstream, and a list such as `["sort", "order"]` passes only those parameters. They are merged into the URL the pattern produces. Parameters the pattern already sets, including `{placeholder}` values checked by `ALLOWED`, are never overridden. Forwarded parameters are part of the cache key. Off unless set, so existing services are unchanged.
- **Fixed Upstream Headers (`headers`)**: JSON services accept an optional `headers` object that is sent with every upstream request, for example `Accept` or `X-GitHub-Api-Version`. Values can reference environment variables with `${VAR_NAME}`, which are filled in at startup, and an unset or empty variable stops startup with an error. A client value for a header that is also in `forward_headers` replaces the configured value. Header values are never logged: the startup log shows `${VAR}` templates as written and other values as `***`. Headers are sent only to the service they are defined on.
- **Config Source Logging**: The startup log shows which configuration source is active (`🗂️  Service configuration: ...`).
- **Streaming Responses**: Responses are now passed to the client as they arrive from the upstream or the cache, instead of being downloaded completely into memory first. Large downloads start immediately, and memory use no longer grows with file size or with the number of simultaneous downloads. Upstream responses that state their size keep their `Content-Length`. Responses that don't (typically compressed API responses) are still sent with a `Content-Length` up to 1 MiB, and with chunked encoding above that. Cache files are written while streaming and only become the cached copy once complete. When the client disconnects, the upstream download stops.
- **Upstream Idle Timeout (`UPSTREAM_TIMEOUT`)**: If the upstream sends nothing for `UPSTREAM_TIMEOUT` seconds (default `30`, `0` to disable), the request is abandoned: `504 {"error": "Upstream timed out"}` if nothing has been sent yet, otherwise the connection is closed so the client sees an incomplete download. The timer restarts whenever data arrives, so long downloads that keep flowing are never cut off. Previously only Node's built-in 300-second limits applied.
- **Trusted Proxies (`TRUST_PROXY`)**: Choose whose `X-Forwarded-For` header is believed for the client IP in the access log: IP addresses, CIDR ranges, a number of hops, or the presets `loopback`, `uniquelocal`, `linklocal` and `cloudflare` (Cloudflare's published edge ranges). See [Environment Variables](https://github.emericklaw.co.uk/multi-pattern-proxy/environment/#trust_proxy).
- **HEAD Requests**: `HEAD` requests are forwarded to the upstream as `HEAD`, so checking a file's size no longer downloads the whole file through the proxy. Fresh cached copies answer `HEAD` without contacting the upstream.
- **Resumable Downloads**: Interrupted downloads can be resumed (`curl -C -`, browsers, download managers). `Range` requests get `206 Partial Content`: cached copies serve the range from the cached file without contacting the upstream, and otherwise the range is forwarded to the upstream and its partial response passed back (never cached). `If-Range` is supported, so a client resuming a file that has since changed gets the whole new file. Ranges past the end get `416`. Cached copies advertise `Accept-Ranges: bytes`. Previously the whole file was sent again from the start.
- **Conditional Requests**: The upstream's `ETag` and `Last-Modified` headers are passed to clients (also from cached copies), and matching `If-None-Match` / `If-Modified-Since` requests get `304 Not Modified`.
- **Incomplete Responses in the Access Log**: Responses cut off by a client disconnect or upstream timeout are now logged, with `"incomplete": true` (JSON) or a trailing ` incomplete` (text).

### 📚 Documentation

- **Documentation Site**: The full documentation now lives in `docs/` and is published to <https://github.emericklaw.co.uk/multi-pattern-proxy/> (MkDocs Material, with search) by a new `docs.yml` GitHub Actions workflow on every push to `master` that changes the docs.
- **Slimmer README**: The README is now a short overview with a quick start and links to the documentation pages.
- **`.dockerignore`**: Docs, Git metadata, Markdown files and local `docker-compose.yml` files (which may contain secrets such as `CACHE_API_KEY`) are no longer copied into the Docker image by `COPY . .`.

### 🔒 Security

- **Path Traversal / Allow-List Bypass**: Parameter values containing `.` or `..` path segments, plain or encoded (`%2e%2e`), were passed to the upstream URL, where they are resolved. A request could therefore reach upstream paths outside the service's pattern, and get around `ALLOWED` rules: with `ALLOWED="1=twbs;2=bootstrap"`, a path like `/twbs/bootstrap/v1/x/../../../../../other/repo/releases/download/v1/file` downloaded from a different repository. Such requests are now rejected with `400 {"error": "Invalid path segment"}`. Values used in a pattern's query string are not affected.
- **`Content-Disposition` Header Injection**: A filename containing `"` could add parameters to the `Content-Disposition` header. Filenames are now encoded per RFC 6266 (see Bug Fixes).
- **Hardening**: Every response now includes `X-Content-Type-Options: nosniff`, the `X-Powered-By: Express` header is no longer sent, and the cache API key is compared in constant time.
- **Dependencies**: `npm audit fix` updated a dev-only dependency of `nodemon` (`minimatch`, two moderate advisories). Production dependencies had no known vulnerabilities.
- **Spoofable Client IP in Access Logs**: The access log took the client IP from the first `X-Forwarded-For` entry of any request, so any client could choose the address that was logged. `X-Forwarded-For` is now only used for connections from proxies listed in `TRUST_PROXY`; by default the connecting address is logged.
- **Memory Exhaustion**: Every response was held in memory in full before being sent, so a few simultaneous large downloads could exhaust the container's memory. Responses are now streamed (see New Features).
- **Verified, no change needed**: `Authorization` headers (forwarded or configured) are not sent to a different origin when the upstream redirects; tests now check this.

### 🐛 Bug Fixes

- **Non-ASCII Download Filenames**: Files whose name contained characters outside Latin-1 (e.g. `日本語.zip`) failed with a `500` error. `Content-Disposition` now has an ASCII fallback plus the exact name in `filename*=UTF-8''...`.
- **Invalid `CACHE_CLEANUP_INTERVAL`**: A value that wasn't a positive number (e.g. `abc` or `0`), or was over about 24 days, made the cache cleanup run every millisecond. Startup now stops with an error for values outside 1–2147483 seconds.
- **Partly Written Cache Files**: Cache files were written in place, so a request arriving while a large file was being cached could be served a truncated copy. Files are now written to a temporary file and renamed into place.
- **Legacy Service Names**: Names in the legacy `URL_PATTERNS` format weren't validated (JSON names were), so a name like `../x` would be used as a cache directory path. They now follow the same rules as JSON names, and invalid names stop startup with an error.

- **Server Crash on Unexpected Errors**: An error thrown while handling a request outside the existing error handling, for example when the cache directory can't be written, was an unhandled promise rejection that stopped the whole server on current Node.js versions. With Express 5 these errors now reach a new error handler, which logs them (`💥 Unhandled error ...`) and returns `500 {"error": "Internal server error"}` without a stack trace. Undecodable request paths return `400 {"error": "Bad request"}` instead of an HTML error page.

- **Service Names Matching JavaScript Built-ins**: Requests for a service named like a built-in object property (`/service/constructor/...`, `/service/toString/...`) were treated as a configured service and failed with a `500` error. They now return `400 Invalid service`. A JSON service named `constructor` is also no longer wrongly reported as a duplicate.

- **Named `-last` Path Capture**: Paths captured with `<key>-last` in named mode had their slashes encoded (`docs%2Fapi%2Freadme.md`), so they didn't reach the upstream as a path. Each segment is now encoded separately and the slashes are kept, matching positional mode and the documentation.
- **CORS Header on Error Responses**: `Access-Control-Allow-Origin: *` was only set on successful responses, so browser clients couldn't read error responses (`400`, `401`, `403`, `500`) and saw a CORS failure instead. It's now sent on every response.

- **Credentials in TRACE Logs**: The `TRACE` request-header log printed every header in full, including the `Authorization` bearer token used for the cache management endpoints. `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key` and any `forward_headers` are now shown as `***`.
- **URL Patterns Containing `=`**: The legacy `URL_PATTERNS` parser split each entry on every `=`, so any pattern with a query string was truncated. For example, `gs=https://api.github.com/search/repositories?q={1}` became `...repositories?q`, and `?ref={3}` was silently dropped. Entries are now split on the first `=` only. The same fix is applied to `ALLOWED` rule values.
- **Whitespace in Legacy `URL_PATTERNS`**: Service names and URLs are now trimmed, so the folded YAML (`>`) style shown in the Docker Compose examples no longer adds a leading space to service names.

### 🧹 Maintenance

- **Express 5**: Upgraded from Express 4 to Express 5.3.0. The wildcard routes use Express 5 syntax, and request paths are split into segments exactly as before, including encoded slashes (`%2F`) acting as separators. New routing tests cover encoded and empty segments, trailing slashes, unicode, malformed encoding, HEAD requests and case handling.
- **Node.js 24**: The Docker image is now based on `node:24-slim` (the current LTS), replacing `node:20-slim`. Node.js 20 reached end-of-life in April 2026 and no longer receives security updates. CI also runs on Node.js 24.
- **Dependabot**: Weekly update pull requests for npm packages, GitHub Actions and the Docker base image (`.github/dependabot.yml`), tested automatically by the test workflow.
- **Removed unused `node-fetch` dependency**: The proxy uses Node's built-in `fetch` (Node 18+).
- **Code split into modules**: `server.js` is now a small entry point. The implementation is in `src/` (configuration, app, routes, proxy, parameters, cache, access log, logger, startup log). Behaviour, responses and log output are unchanged.
- **Test suite**: Added Vitest tests (`npm test`): unit tests for each module and HTTP tests against a mock upstream. The HTTP tests can also run against the real `node server.js` process (`PROXY_TEST_MODE=spawn`).
- **CI**: A new `test.yml` workflow runs the tests on every push and pull request, and the Docker publish workflow now runs them first, so a release tag with failing tests doesn't publish an image.
- **Lockfile**: `package-lock.json` is now committed, and the Docker image installs with `npm ci --omit=dev`. Node.js 24 or later is required (`engines` in `package.json`).

### ⚠️ Compatibility

- Requests with `.` or `..` path segments in a path parameter now get `400 Invalid path segment`.
- **Access log IPs behind a proxy**: if the proxy runs behind a load balancer, reverse proxy or Cloudflare, the access log now shows that proxy's address until you set `TRUST_PROXY` (for example `TRUST_PROXY=uniquelocal` for a reverse proxy container, or `cloudflare`).
- **Upstream timeout**: upstreams that send nothing for 30 seconds now fail with `504`. Set `UPSTREAM_TIMEOUT` higher, or `0`, for slow upstreams.
- **Content-Length**: responses over 1 MiB whose upstream didn't state a size (for example a compressed response) are now sent with chunked encoding instead of a `Content-Length`. Set sizes and cached copies are unaffected.
- **`forward_headers`** can't include `Range` or `If-Range`, which the proxy now handles itself.
- **ETags**: Express-generated `ETag` values are replaced by the upstream's own `ETag` (when it sends one), so clients revalidate once after upgrading. Responses whose upstream sends no `ETag` or `Last-Modified` no longer get `304` responses.
- Legacy `URL_PATTERNS` service names must contain only letters, numbers, `_`, `.` and `-`, and `CACHE_CLEANUP_INTERVAL` must be a whole number from 1 to 2147483. Other values now stop startup with an error instead of being accepted.
- The legacy `URL_PATTERNS` string format and `URL_PATTERN` work as before. No changes are needed to existing deployments.
- Only one of `CONFIG_FILE`, `URL_PATTERNS` or `URL_PATTERN` may be set at a time.
- `headers` and `forward_headers` are available only in the JSON formats (`CONFIG_FILE` or JSON `URL_PATTERNS`).
- `X-Cache` and the access log `cache` field have a new value, `BYPASS`. Update any log queries or dashboards that assume only `HIT`, `MISS` and `DISABLED`.

---

## v1.6 - Startup Diagnostics & Version Reporting (2026-11-18)

### 🚀 New Features

- **Runtime Version Reporting**: The server now logs its version at startup (`🏷️  Version: ...`). Defaults to `DEV` for local/dev builds; set to the Git release tag automatically when built via the `docker-publish.yml` GitHub Actions workflow, using a new `APP_VERSION` Docker build argument.
- **`package.json` Version Sync**: The Docker build now syncs `package.json`'s `version` field to match `APP_VERSION` at build time (`npm pkg set version="${APP_VERSION}"`), so the deployed container's `package.json` reflects the actual running version for introspection.

### 🛠️ Improvements

- **Cache Invalidation URL Logging**: On startup, when `CACHE_API_KEY` is set, the server now logs the full list of available `DELETE /invalidate-cache/<service>` URLs (one per configured service, including `DEFAULT` in single `URL_PATTERN` mode) alongside the `POST /cleanup-cache` endpoint, making cache management endpoints easier to discover without reading source code.
- **Ready-to-Run `curl` Examples**: Startup logs now include complete `curl` commands for each `invalidate-cache` and `cleanup-cache` endpoint (with the API key masked as `XXXX***`, matching the existing masked key log line) so the correct syntax is easy to copy and adapt for testing without exposing the full secret in logs.

### 📋 Technical Notes

- `APP_VERSION` is declared as a Dockerfile `ARG` (default `DEV`) and exported as an `ENV` so it's available both at build time (for the `npm pkg set` step) and at container runtime (for the startup log)
- The release workflow (`docker-publish.yml`) now passes `--build-arg APP_VERSION=<git-tag>` when building and pushing images

---

## v1.5 - Fallback Content-Disposition Filename (2026-11-08)

### 🛠️ Improvements

- **Automatic Filename Fallback**: When a URL pattern doesn't include a `{filename}` placeholder (e.g. a fixed, filename-less pattern), the proxy now derives a sensible filename from the last path segment of the resolved upstream URL and uses it for the `Content-Disposition` header. Previously, downloads from such patterns would omit `Content-Disposition` entirely, causing browsers to present the file to the end user with a random/generated name instead of the real filename. This applies to both freshly fetched and cached responses.

---

## v1.4 - Access Logging & Chunked Transfer Encoding (2026-04-12)

### 🚀 New Features

- **JSON Access Log**: Per-request access log written as NDJSON (one JSON object per line) via the `ACCESS_LOG_FILE_JSON` environment variable. Captures timestamp, method, path, client IP, HTTP status, duration, service, parsed parameters, upstream target URL, response bytes, and cache status (`HIT`/`MISS`/`DISABLED`). Ideal for feeding into log aggregators or graphing tools.
- **Plain-Text Access Log**: Human-readable single-line access log via the `ACCESS_LOG_FILE_TEXT` environment variable. Format: `[TIMESTAMP] STATUS METHOD PATH IP BYTESb DURATIONms cache=CACHE service=SERVICE target=URL`. Ideal for quick `grep`/`tail` inspection.
- **Dual Access Logging**: Both log formats are fully independent and can be enabled simultaneously.
- **Chunked Transfer Encoding**: Stream large files in configurable chunks using `|chunked_size:BYTES` in URL patterns. Reduces memory pressure and improves performance for large file downloads. Works with both cached and freshly fetched responses.

### 🛠️ Improvements

- **Richer Cache Metadata**: Cache `.meta` files now store the original proxied URL (`proxiedUrl`), the client request URL (`requestUrl`), and the full set of upstream response headers (`originalHeaders`) for improved debugging and cache introspection.
- **Automatic Log Directory Creation**: Access log directories are created automatically on startup if they do not exist.
- **`X-Forwarded-For` Support**: Client IP in access logs correctly uses the `X-Forwarded-For` header when the proxy is behind a load balancer or reverse proxy.

### 🔍 Examples

**JSON access log line:**
```json
{"timestamp":"2026-04-12T16:48:11.710Z","method":"GET","path":"/service/github/1.14/Bruce-CYD-2432S028.bin","ip":"192.168.1.10","status":200,"durationMs":234,"service":"github","params":{"1":"1.14","2":"Bruce-CYD-2432S028.bin"},"targetUrl":"https://github.com/owner/repo/releases/download/1.14/Bruce-CYD-2432S028.bin","bytes":123456,"cache":"MISS"}
```

**Plain-text access log line:**
```
[2026-04-12T16:48:11.710Z] 200 GET /service/github/1.14/Bruce-CYD-2432S028.bin 192.168.1.10 123456B 234ms cache=MISS service=github target=https://github.com/owner/repo/releases/download/1.14/Bruce-CYD-2432S028.bin
```

**Chunked transfer encoding:**
```bash
URL_PATTERNS="downloads=https://cdn.example.com/{1}|cache:3600|chunked_size:32768"
```

**Docker Compose with both access logs:**
```yaml
environment:
  ACCESS_LOG_FILE_JSON: /logs/access.log
  ACCESS_LOG_FILE_TEXT: /logs/access.txt
volumes:
  - ./logs:/logs
```

**Useful `jq` queries on the JSON log:**
```bash
# Download count per filename
jq -r '.params["2"]' access.log | sort | uniq -c | sort -rn

# Total bytes served
jq -r '.bytes' access.log | awk '{s+=$1} END {print s}'

# Cache hit rate
jq -r '.cache' access.log | sort | uniq -c
```

### 📋 Technical Notes

- Access log streams are opened in append mode (`a`) at startup; any missing parent directories are created automatically
- Stream write errors are reported to the application log without crashing the server
- Chunked responses use `setImmediate` between chunks to avoid blocking the event loop
- The `chunked_size` flag is stripped from the URL pattern before upstream URL construction (alongside the existing `cache` flag)
- Cache metadata schema extended: existing `.meta` files written by v1.3.0 remain readable; new fields (`proxiedUrl`, `requestUrl`, `originalHeaders`) default gracefully when absent

---

## v1.3 - Implement Caching (2026-02-02)

### 🚀 New Features

- **File System Caching**: Intelligent caching system with configurable timeouts to improve performance and reduce upstream load
- **Per-Service Cache Control**: Individual cache timeout configuration using `|cache:SECONDS` syntax in URL patterns  
- **Separate File Storage**: Metadata and content stored in separate files for better debugging and maintenance
- **Cache Management API**: Secure REST endpoints for cache invalidation and cleanup using Bearer token authentication
- **Automatic Cache Cleanup**: Background scheduler automatically removes expired cache files to keep storage tidy
- **Cache Headers**: Comprehensive cache timing information in response headers for client optimization

### 🛠️ Improvements

- **Smart Cache Validation**: Files are cached only on successful HTTP 200 responses
- **Detailed Cache Headers**: Added `X-Cache`, `X-Cache-Age`, `X-Cache-Expires-In`, `X-Cache-Expires-At`, and `Cache-Control` headers
- **Secure Cache Management**: API endpoints protected by Authorization Bearer tokens, disabled when no API key provided
- **Cache Directory Structure**: Organized cache storage by service name in `/cache/<SERVICE_NAME>/` directories
- **Configurable Cleanup**: Customizable cleanup intervals via `CACHE_CLEANUP_INTERVAL` environment variable

### 🔍 Examples

**Cache configuration:**
```bash
URL_PATTERNS="github=https://github.com/{owner}/{repo}/releases/download/{tag}/{file}|cache:300,api=https://api.example.com/{path}|cache:600"
CACHE_API_KEY="your-secret-key"
CACHE_CLEANUP_INTERVAL="1800"  # 30 minutes
```

**Cache management:**
```bash
# Invalidate cache for specific service
curl -X DELETE "http://localhost:3000/invalidate-cache/github" \
  -H "Authorization: Bearer your-secret-key"

# Clean up expired files
curl -X POST "http://localhost:3000/cleanup-cache" \
  -H "Authorization: Bearer your-secret-key"
```

**Cache headers:**
```
X-Cache: HIT
X-Cache-Age: 125
X-Cache-Expires-In: 175
X-Cache-Expires-At: 2026-02-02T15:30:45.123Z
Cache-Control: public, max-age=175
```

### 📋 Technical Notes

- Cache files use MD5 hash of target URL as filename for deduplication
- Cache validation checks both content and metadata file existence
- Background cleanup only runs when caching is enabled for at least one service
- Cache management endpoints use standard HTTP authentication (Authorization: Bearer)
- Breaking change: Cache syntax changed from `cache=N` to `cache:N` for better parsing


## v1.2 - Enhanced Parameter Handling (2026-01-10)

### 🚀 New Features

- **Path Capture Support**: Added `-last` suffix for named parameters and automatic path capture for highest-numbered positional placeholders
- **Smart URL Encoding**: Path-aware encoding preserves directory structure while properly encoding individual segments

### 🛠️ Improvements

- Enhanced error handling with better validation messages
- Flexible segment validation for path capture scenarios
- Added detailed debug logging for parameter processing

### 🔍 Examples

**Named with path capture:**
```
URL: /service/api/service/files/path-last/docs/readme.md
Result: path="docs/readme.md"
```

**Positional with path capture:**
```
Pattern: {1}/{2}
URL: /assets/images/icons/logo.png  
Result: {2}="images/icons/logo.png"
```

### 📋 Technical Notes

- Fully backward compatible - no breaking changes
- New features are opt-in via `-last` suffix or highest placeholder usage


## v1.1 - Positional Parameters & Single Service Mode (2025-09-28)

### 🚀 New Features

- **Positional Parameters**: Added `USE_POSITIONAL_PARAMS` support for numbered placeholders (`{1}`, `{2}`, `{3}`)
- **Single Service Mode**: New `URL_PATTERN` environment variable for single-pattern deployments without service prefixes
- **Flexible Configuration**: Choose between `URL_PATTERNS` (multi-service) or `URL_PATTERN` (single service)

### 🛠️ Improvements

- Refactored parameter processing into reusable `processRequest()` function
- Enhanced startup logging with parameter mode indication
- Added example URL generation for positional parameter patterns
- Improved error handling with mutual exclusion validation

### 🔍 Examples

**Positional parameters:**
```
Pattern: {1}/{2}/{3}/{4}
URL: /service/github/twbs/bootstrap/v5.3.8/bootstrap.zip
Result: {1}="twbs", {2}="bootstrap", {3}="v5.3.8", {4}="bootstrap.zip"
```

**Single service mode:**
```
Pattern: https://github.com/{owner}/{repo}/archive/{tag}.zip
URL: /owner/facebook/repo/react/tag/v18.2.0
```

### 📋 Technical Notes

- Breaking change: Cannot use both `URL_PATTERNS` and `URL_PATTERN` simultaneously
- Positional mode requires numbered placeholders in URL patterns
- Single service mode uses catch-all route without `/service/` prefix


## v1.0 - Initial Release (2025-09-26)

### 🚀 New Features

- **Multi-Pattern Proxy**: Support for multiple URL patterns via `URL_PATTERNS` environment variable
- **Placeholder System**: Dynamic URL construction using `{placeholder}` syntax
- **Wildcard Allow-lists**: Security filtering with wildcard (`*`) and regex support via `ALLOWED` environment variable
- **CORS Support**: Built-in CORS headers for browser compatibility
- **Docker Support**: Full containerization with multi-platform builds (linux/amd64, linux/arm64)

### 🛠️ Improvements

- **Comprehensive Logging**: Configurable log levels (DEBUG, INFO, WARN, ERROR) with timestamps
- **Request Middleware**: Automatic request logging for all incoming requests
- **Error Handling**: Proper validation and error responses for missing parameters and invalid requests
- **Parameter Validation**: Ensures all required placeholders are provided before making upstream requests

### 🔍 Examples

**Basic multi-service setup:**
```
URL_PATTERNS=github=https://github.com/{owner}/{repo}/releases/download/{tag}/{filename},gitlab=https://gitlab.com/{owner}/{repo}/-/releases/{tag}/downloads/{filename}
URL: /service/github/owner/twbs/repo/bootstrap/tag/v5.3.8/filename/bootstrap.zip
```

**With allow-list security:**
```
ALLOWED=owner=twbs;repo=bootstrap,owner=facebook;repo=react*
```

### 📋 Technical Notes

- Uses named key/value pair URL structure: `/service/<SERVICE>/key/value/key2/value2`
- Environment variables: `URL_PATTERNS` (required), `ALLOWED` (optional), `LOG_LEVEL` (optional)
- Default log level: INFO
