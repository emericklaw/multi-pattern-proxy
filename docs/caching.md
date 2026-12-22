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
* **Cache naming**: Files are cached using MD5 hash of the target URL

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

* **`Content-Length`**: Automatically calculated based on actual response content (when not using chunking)
* **`Transfer-Encoding: chunked`**: Used when chunked_size is configured for streaming responses
* **`X-Cache`**: Cache status (HIT, MISS, DISABLED, or BYPASS)
* **`X-Cache-Age`**: Age of cached content in seconds
* **`X-Cache-Expires-In`**: Seconds until cache expiration
* **`X-Cache-Expires-At`**: ISO timestamp of cache expiration
* **`Cache-Control`**: Standard HTTP caching directives
* **`Content-Type`**: The upstream content type, or `application/octet-stream` if it sent none
* **`Content-Disposition`**: `attachment; filename="..."`, using the `{filename}` parameter if the pattern has one, otherwise the last path segment of the target URL (for example `repositories` for `https://api.github.com/search/repositories?q=...`). Names with non-ASCII characters, quotes or backslashes get an ASCII fallback with those characters replaced by `_`, plus the exact name in `filename*=UTF-8''...` (RFC 6266), which browsers use.
* **`Access-Control-Allow-Origin: *`**: Sent on every response, including errors
* **`X-Content-Type-Options: nosniff`**: Sent on every response, so browsers don't treat proxied content as a different type (for example HTML) from the one declared

Other upstream response headers (for example GitHub's `X-RateLimit-*` or `ETag`) are **not** passed to the client. They are stored in the cache metadata (`originalHeaders`) only.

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

**Benefits:**
- The client starts receiving data in chunks rather than in a single write
- Works with both cached and fresh responses

The proxy downloads the complete upstream response (or reads the complete cached file) into memory before sending it, so chunking does **not** reduce the proxy's memory use for large files.
