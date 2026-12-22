# Caching

The proxy supports file caching to improve performance and reduce load on upstream servers. Caching is enabled per service with a cache timeout in seconds: the `cache` field in a JSON service list, or `|cache:SECONDS` in the legacy and single-pattern formats.

## Cache Configuration

**JSON service list (`CONFIG_FILE` or `URL_PATTERNS`):**
```json
[
  { "name": "github", "url": "https://github.com/{owner}/{repo}/releases/download/{tag}/{file}", "cache": 300 },
  { "name": "api", "url": "https://api.example.com/{path}", "cache": 900 }
]
```

**Single pattern:**
```bash
URL_PATTERN="https://api.example.com/{path}|cache:600"
```

**Multiple patterns (legacy string format):**
```bash
URL_PATTERNS="github=https://github.com/{owner}/{repo}/releases/download/{tag}/{file}|cache:300,api=https://api.example.com/{path}|cache:900"
```

## Cache Behavior

* **Cache storage**: Files are stored in `/cache/<SERVICE_NAME>/` directory
* **Cache validation**: Cached files are served if they exist and are within the cache timeout period
* **Cache headers**: All responses include detailed cache information:
  - `X-Cache: HIT|MISS|DISABLED|BYPASS` - Cache status
    - `HIT`: Served from cache
    - `MISS`: Fetched from upstream but will be cached (if caching enabled)
    - `DISABLED`: Caching not enabled for this service
    - `BYPASS`: The request sent a client header listed in `forward_headers`, so the cache was skipped
  - `X-Cache-Age: 125` - For HIT: cache age in seconds, For MISS: always 0
  - `X-Cache-Expires-In: 175` - Time until cache expires (seconds)
  - `X-Cache-Expires-At: 2026-02-01T15:30:45.123Z` - Absolute expiry timestamp
  - `Cache-Control: public, max-age=175` - Standard HTTP cache control (`no-cache` if disabled, `private, no-store` if the request carried forwarded client headers)
* **Cache conditions**: Only successful responses (HTTP 200) are cached, and never responses to requests that carried forwarded client headers
* **Cache naming**: Files are cached using MD5 hash of the target URL. With [`forward_query`](url-format.md#query-strings), the forwarded parameters are part of the target URL, so each combination is cached separately

## Cache Management

### Automatic Cleanup
The proxy automatically cleans up expired cache files in the background:

* **Cleanup schedule**: The first cleanup runs 5 minutes after startup, then periodically (default: every 30 minutes)
* **Configurable interval**: Set `CACHE_CLEANUP_INTERVAL` environment variable (in seconds)
* **Automatic start**: Only starts if caching is enabled for at least one service

**Environment Variables:**
```bash
CACHE_CLEANUP_INTERVAL="1800"  # Clean up every 30 minutes (default)
```

### Manual Cache Invalidation
Invalidate all cached files for a specific service using the API endpoint (requires `CACHE_API_KEY`):

```bash
curl -X DELETE "http://localhost:3000/invalidate-cache/<SERVICE_NAME>" \
  -H "Authorization: Bearer <API_KEY>"
```

### Manual Cache Cleanup
Manually trigger cleanup of expired files across all services (requires `CACHE_API_KEY`):

```bash
curl -X POST "http://localhost:3000/cleanup-cache" \
  -H "Authorization: Bearer <API_KEY>"
```

**Security Note:** If no `CACHE_API_KEY` environment variable is provided, both cache management endpoints are disabled for security. The API key is passed via Authorization header using Bearer token format.

**Environment Variable:**
```bash
CACHE_API_KEY="your-secret-api-key"
```

**Examples:**
```bash
# Set API key
export CACHE_API_KEY="my-secure-key-123"

# Invalidate all cached files for 'github' service
curl -X DELETE "http://localhost:3000/invalidate-cache/github" \
  -H "Authorization: Bearer my-secure-key-123"

# Clean up all expired cache files
curl -X POST "http://localhost:3000/cleanup-cache" \
  -H "Authorization: Bearer my-secure-key-123"
```

**Invalidation Response:**
```json
{
  "success": true,
  "message": "Invalidated 15 cache files for service: github",
  "deletedFiles": 15
}
```

**Cleanup Response:**
```json
{
  "success": true,
  "message": "Cache cleanup completed: removed 8 expired files",
  "cleanedFiles": 8
}
```

## Cache Metadata

Each cached response includes comprehensive metadata stored in `.meta` files:

* **`contentType`**: Original response content type
* **`timestamp`**: Cache creation time
* **`originalHeaders`**: Complete upstream response headers
* **`proxiedUrl`**: The actual target URL fetched from upstream
* **`requestUrl`**: The original client request URL to the proxy

## Response Headers

* **`Content-Length`**: Sent when the size is known: cached copies, upstream responses that state their size, and any response up to 1 MiB (see [Streaming](#streaming)). Not sent when `chunked_size` is set.
* **`Transfer-Encoding: chunked`**: Used when `chunked_size` is set, and for responses over 1 MiB whose size the upstream didn't state
* **`Accept-Ranges: bytes`**: Sent for cached copies, and passed through when the upstream supports ranges, so clients know they can [resume downloads](#resuming-downloads)
* **`Content-Range`**: On `206 Partial Content` and `416` responses
* **`ETag`** and **`Last-Modified`**: Passed through from the upstream (also for cached copies), so clients can revalidate with `If-None-Match` / `If-Modified-Since` and get a `304 Not Modified`
* **`X-Cache`**: Cache status (HIT, MISS, DISABLED, or BYPASS)
* **`X-Cache-Age`**: Age of cached content in seconds
* **`X-Cache-Expires-In`**: Seconds until cache expiration
* **`X-Cache-Expires-At`**: ISO timestamp of cache expiration
* **`Cache-Control`**: Standard HTTP caching directives
* **`Content-Type`**: The upstream content type, or `application/octet-stream` if it sent none
* **`Content-Disposition`**: `attachment; filename="..."`, using the `{filename}` parameter if the pattern has one, otherwise the last path segment of the target URL (for example `repositories` for `https://api.github.com/search/repositories?q=...`). Names with non-ASCII characters, quotes or backslashes get an ASCII fallback with those characters replaced by `_`, plus the exact name in `filename*=UTF-8''...` (RFC 6266), which browsers use.
* **`Access-Control-Allow-Origin: *`**: Sent on every response, including errors
* **`X-Content-Type-Options: nosniff`**: Sent on every response, so browsers don't treat proxied content as a different type (for example HTML) from the one declared

Other upstream response headers (for example GitHub's `X-RateLimit-*`) are **not** passed to the client. They are stored in the cache metadata (`originalHeaders`) only.

## Streaming

Responses are streamed: the proxy passes data to the client as it arrives from the upstream (or from the cache file), instead of downloading the whole file first. Large downloads start straight away, and memory use stays small however big the file is.

* **Content-Length**: when the upstream states the size, it is passed on. When it doesn't (typically compressed API responses), up to 1 MiB is collected first so the response can still be sent with a `Content-Length`; anything larger is sent with chunked encoding.
* **Caching while streaming**: the body is written to a temporary file as it streams, and only becomes the cached copy once the whole body has arrived. A download that is cut off (client disconnect, [`UPSTREAM_TIMEOUT`](environment.md#upstream_timeout), upstream error) leaves nothing in the cache. Temporary files left by a crash are removed by the cleanup job after an hour.
* **Client disconnects**: the upstream download stops too.
* **Errors part way through**: if the upstream fails after the response has started, the connection is closed so the client sees an incomplete download, not a short file that looks complete.

## HEAD Requests

A `HEAD` request returns the same headers as `GET` without the body. The proxy forwards it to the upstream as a `HEAD` request, so checking a file's size or existence doesn't download it. A fresh cached copy answers `HEAD` without contacting the upstream at all. `HEAD` responses aren't cached.

## Resuming Downloads

Clients can resume an interrupted download (`curl -C -`, browsers, download managers) by asking for the rest of the file with a `Range` header such as `Range: bytes=7334132-`. The proxy answers `206 Partial Content` with just those bytes.

* **Cached copies** serve any single range straight from the cached file, without contacting the upstream.
* **Otherwise**, the range is forwarded to the upstream (GitHub release downloads support this), and its `206` is passed back. Partial responses are never cached.
* **`If-Range`**: a client can send the `ETag` (or `Last-Modified` date) of the version it has. If the file has changed since, it gets the whole new file (`200`) instead of a piece of the new version to stitch onto the old one. Weak ETags (`W/"..."`) never match, as the HTTP standard requires.
* A range that starts past the end of the file gets `416 {"error": "Range not satisfiable"}` with `Content-Range: bytes */<size>`.
* Requests for several ranges at once, malformed ranges, and ranges on `HEAD` requests are ignored, and the whole file is sent. This is allowed by the HTTP standard, and clients handle it.
* With `chunked_size`, partial responses are sent in chunks of that size like any other.

`Range` and `If-Range` can't be listed in a service's `forward_headers`: the proxy handles them itself.

## Conditional Requests

The upstream's `ETag` and `Last-Modified` headers are passed to clients. A client that sends `If-None-Match` (or `If-Modified-Since`) with a matching value gets `304 Not Modified` and no body. This works for cached copies (using the headers stored when the copy was made) and for upstream fetches. On a cache miss the proxy still downloads the body into the cache while answering `304`.

## Chunked Transfer Encoding

For large files or streaming scenarios, you can enable chunked transfer encoding with the `chunked_size` field (in bytes) in a JSON service list:

```json
[
  { "name": "small", "url": "https://api.example.com/{path}", "chunked_size": 8192 },
  { "name": "large", "url": "https://files.example.com/{file}", "cache": 3600, "chunked_size": 65536 }
]
```

Or with `|chunked_size:BYTES` in the legacy string format:

```bash
# Enable 32KB chunks for large file downloads
URL_PATTERNS="downloads=https://cdn.example.com/{file}|cache:3600|chunked_size:32768"

# Different chunk sizes for different services
URL_PATTERNS="small=https://api.example.com/{path}|chunked_size:8192,large=https://files.example.com/{file}|chunked_size:65536"
```

With `chunked_size`, the response is always sent with `Transfer-Encoding: chunked` and no `Content-Length`, in chunks of exactly `chunked_size` bytes (the last one may be smaller), for both cached and fresh responses. Use it for clients that need small, fixed-size pieces. All responses are [streamed](#streaming) whether or not `chunked_size` is set.
