# Troubleshooting

## Startup log

On startup the proxy logs its version, the active configuration source (`🗂️  Service configuration: ...`), each service with its parameters, cache and header settings, the allow-list, and the cache management endpoints. Check this first if a service isn't behaving as expected.

For detailed request processing, set `LOG_LEVEL=DEBUG` or `LOG_LEVEL=TRACE`. Credentials in request headers are shown as `***` even at `TRACE`.

## Common problems

| Symptom | Likely cause |
|---|---|
| Server exits at startup listing configuration errors | Invalid JSON or service entries. The log lists every problem. See [Configuration](configuration.md). |
| `Only one of CONFIG_FILE, URL_PATTERNS or URL_PATTERN may be set` | More than one configuration variable is set. Remove all but one. |
| `references unset environment variable(s)` | A `${VAR_NAME}` in `headers` has no value in the container's environment. |
| `400 Invalid service` | The `/service/<name>` doesn't match any configured service name (names are case-sensitive). |
| `400 Missing required parameter` | The path doesn't supply every placeholder in the pattern. See [URL Format](url-format.md). |
| `400 Missing value for key` | In named mode, the path must be `key/value` pairs. The named key has no value after it. |
| `400 Path required` | In `URL_PATTERN` mode, the request was for `/` with no parameters. |
| `403 Request not allowed` | The request didn't match any `ALLOWED` rule. See [Allow-List](allow-list.md). |
| `401` from a service with `forward_headers` | The client's token was rejected by the upstream. |
| `403` / `429` from a GitHub service | GitHub rate limit reached. Anonymous requests share the proxy server's limit, so clients should send their own token. See [Authentication](authentication.md). |
| `504 Upstream timed out` | The upstream sent nothing for [`UPSTREAM_TIMEOUT`](environment.md#upstream_timeout) seconds (default 30). Raise it for slow upstreams, or set `0` to disable. |
| Downloads stop part way, and the access log says `incomplete` | The client disconnected, or the upstream stopped sending for `UPSTREAM_TIMEOUT` seconds after the download had started. Check the log for `🔌 Client disconnected` or `⏱️ Upstream sent no data`. |
| Every access log entry shows the same private IP | That's your reverse proxy's or `cloudflared`'s address: set [`TRUST_PROXY`](environment.md#trust_proxy) so its `X-Forwarded-For` header is used. |
| `TRUST_PROXY: not an IP address, CIDR range or preset` | An entry in `TRUST_PROXY` is misspelt or not a valid address/range. Presets are `loopback`, `linklocal`, `uniquelocal` and `cloudflare`. |
| `UPSTREAM_TIMEOUT must be a number of seconds ...` | The value isn't a number of seconds from 0 to 2147483 (no units such as `30s`). |
| `416 Range not satisfiable` | The client asked to resume from a byte position past the end of the file, usually because the file changed and is now smaller. Delete the partial download and start again. |
| `502 Invalid partial response from upstream` | The upstream answered a resumed download with a compressed or malformed partial response, which can't be passed on correctly. Retry the download from the start. |
| `"Range" can't be in forward_headers` | Remove `Range` / `If-Range` from `forward_headers`: the proxy handles resumed downloads itself. |
| `"forward_query" must be true, false or a list of parameter names` / `invalid forward_query entry` | `forward_query` must be `true`, `false`, or a non-empty list of parameter names. Names can't contain `&`, `=`, `#` or `?`. |
| A query parameter doesn't reach the upstream | The service has no `forward_query`, the name isn't in its list, or the URL pattern already sets that parameter (the pattern wins). Run with `LOG_LEVEL=DEBUG` to see why each parameter was dropped. |
| `500 Failed to fetch target` | The upstream couldn't be reached (DNS failure, connection refused, TLS error). Check the logs for the underlying error. |
| `500 Internal server error` | An unexpected error inside the proxy, for example a cache directory (`/cache`) that can't be written. The log has a `💥 Unhandled error` line with the details. |
| `400 Bad request` | The request path couldn't be decoded, for example malformed percent-encoding such as `%E0%A4%A`. |
| `400 Invalid path segment` | A parameter used in the URL path contains a `.` or `..` segment (also when encoded as `%2e%2e`). These are rejected because they would let a request reach upstream paths outside the pattern. Dots within names, such as `v1.2.3` or `file.tar.gz`, are fine. |
| `CACHE_CLEANUP_INTERVAL must be a whole number of seconds ...` | The value isn't a whole number from 1 to 2147483. |
| Changes to `services.json` have no effect | The config is read at startup. Restart the container. |

## Notes

* **Configuration Errors:**
  * Setting more than one of `CONFIG_FILE`, `URL_PATTERNS` and `URL_PATTERN`, or none of them, stops the server at startup
  * Invalid JSON, an unreadable `CONFIG_FILE` or invalid service entries stop the server at startup, with every problem listed

* **Error Handling:**
  * Missing required placeholders in the URL pattern will return a `400` error
  * In named mode, a key without a value (an odd number of segments, when not using path capture) will return a `400` error
  * Requests that do not match allow-list rules will return `403`
  * Upstream errors are passed back with the upstream status code (e.g. `401` for a bad client token, `403`/`429` when rate-limited) and `{"error": "Upstream fetch failed"}`
  
* **Path Capture:**
  * In **named mode**: Use `<key>-last` to capture all remaining path segments
  * In **positional mode**: The highest-numbered placeholder automatically captures remaining segments
  * Captured paths are properly URL-encoded while preserving directory structure

* **Security:**
  * Supports wildcard (`*`) and regex patterns in allow-list for flexible access control
  * All parameters are validated against the URL pattern before processing
  * Only client headers listed in a service's `forward_headers` are sent upstream, and requests carrying them bypass the shared cache
  * `Authorization`, `Cookie` and forwarded header values are redacted (`***`) in `TRACE` logs
  * Serve the proxy over HTTPS if clients send tokens through it

* **Logging:**
  * Set `LOG_LEVEL=TRACE` to see detailed request processing information
  * Request and response details are logged at appropriate levels
  * Set `ACCESS_LOG_FILE_JSON` for a per-request JSON access log (useful for download analytics)
  * Set `ACCESS_LOG_FILE_TEXT` for a per-request plain-text access log (useful for quick inspection)
  * Both access log formats can be enabled simultaneously
