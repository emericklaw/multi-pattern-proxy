# Environment Variables

## Reference

| Variable | Default | Description |
|---|---|---|
| `CONFIG_FILE` | | Path to a JSON service list. One of `CONFIG_FILE`, `URL_PATTERNS` or `URL_PATTERN` is required. See [Configuration](configuration.md). |
| `URL_PATTERNS` | | Multiple services, as a JSON list or the legacy string format. See [Configuration](configuration.md). |
| `URL_PATTERN` | | A single pattern served from the root. See [Configuration](configuration.md). |
| `USE_POSITIONAL_PARAMS` | `false` | Use `{1}`, `{2}` placeholders instead of named key/value pairs. See [URL Format](url-format.md). |
| `ALLOWED` | | Allow-list rules. See [Allow-List](allow-list.md). |
| `CACHE_API_KEY` | | Enables the cache management endpoints. See [Caching](caching.md#cache-management). |
| `CACHE_CLEANUP_INTERVAL` | `1800` | Seconds between automatic cleanups of expired cache files: a whole number from 1 to 2147483 (about 24 days). Other values stop startup with an error. |
| `ACCESS_LOG_FILE_JSON` | | Path for a JSON-lines access log. See [Access Logging](access-logging.md). |
| `ACCESS_LOG_FILE_TEXT` | | Path for a plain-text access log. See [Access Logging](access-logging.md). |
| `LOG_LEVEL` | `INFO` | `TRACE`, `DEBUG`, `INFO`, `WARN` or `ERROR`. |
| `APP_VERSION` | `DEV` | Version shown in the startup log. Set automatically to the release tag in published images; you don't normally set it yourself. |
| `GITHUB_TOKEN` (or any name) | | Only if referenced as `${VAR_NAME}` in a service's `headers`. See [Authentication](authentication.md#optional-a-server-side-token). |

## Details

* **`USE_POSITIONAL_PARAMS`** (optional): Allows the use of positional parameters `{1}, {2} etc` instead of named key/value pairs in the URL.

  **Value:** true/false

  **Default:** false

  Example:`USE_POSITIONAL_PARAMS=true`

* **`CACHE_API_KEY`** (optional): API key for cache management endpoints. If not provided, cache invalidation and cleanup endpoints are disabled for security.

  **Example:** `CACHE_API_KEY="your-secret-api-key"`

* **`CACHE_CLEANUP_INTERVAL`** (optional): Interval in seconds for automatic cleanup of expired cache files. Default: `1800` (30 minutes)

  **Example:** `CACHE_CLEANUP_INTERVAL="3600"`  # Clean up every hour

* **`LOG_LEVEL`** (optional): Controls logging verbosity. Default: `INFO`
  * `TRACE`: Shows all logs including detailed request processing
  * `DEBUG`: Shows detailed debug logs
  * `INFO`: Shows general information and request summaries (default)
  * `WARN`: Shows warnings and errors only
  * `ERROR`: Shows only errors
  
  **Example:** `LOG_LEVEL="DEBUG"`
