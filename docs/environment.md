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
| `UPSTREAM_TIMEOUT` | `30` | Seconds the upstream may go without sending anything before the request is abandoned. `0` disables the timeout. See [below](#upstream_timeout). |
| `TRUST_PROXY` | | Load balancers or proxies in front of this one whose `X-Forwarded-For` header is trusted for the client IP, for example `cloudflare` or `uniquelocal`. See [below](#trust_proxy). |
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

### `UPSTREAM_TIMEOUT`

How many seconds the upstream may go **without sending any data** before the proxy gives up. Default `30`; `0` turns the timeout off. Fractions such as `2.5` are allowed.

It is an idle timeout, not a limit on the whole request. The timer runs while waiting for the upstream's response headers, and restarts every time more of the body arrives, so a large download that keeps flowing is never cut off however long it takes. Time spent waiting for a slow *client* doesn't count either.

When it fires:

* Before anything has been sent to the client, the response is `504 {"error": "Upstream timed out"}`.
* Part way through a response that is already being streamed, the connection is closed, so the client sees an incomplete download rather than a truncated file that looks complete. The access log marks the entry `incomplete`.

Nothing is cached from a request that timed out.

**Example:** `UPSTREAM_TIMEOUT="60"`

### `TRUST_PROXY`

Controls the client IP shown in the [access log](access-logging.md). The address of the connection is always known. Load balancers, reverse proxies and Cloudflare put the original client's address in an `X-Forwarded-For` header, but any client can also send that header with whatever address it likes. So the proxy only uses `X-Forwarded-For` for connections from addresses you list here.

| Value | Client IP |
|---|---|
| unset, or `false` (default) | The connecting address. `X-Forwarded-For` is ignored. |
| Comma-separated IPs, CIDR ranges and presets | Taken from `X-Forwarded-For` when the connection comes from one of these addresses. Working from the right of the header, addresses that are also trusted are skipped, and the first untrusted one is the client. |
| A number, e.g. `1` | Trust that many proxies in front of this one, whatever their addresses. |
| `true` | The left-most `X-Forwarded-For` address, from **any** connection. Only safe if the proxy can't be reached except through your load balancer. A warning is logged at startup. |

Presets:

* `loopback`: `127.0.0.1/8`, `::1`. A reverse proxy on the same host using host networking, or `cloudflared` running alongside.
* `uniquelocal`: private ranges `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` and `fc00::/7`. Covers a reverse proxy container (Traefik, nginx, Caddy) or a `cloudflared` container on the same Docker network.
* `linklocal`: `169.254.0.0/16`, `fe80::/10`.
* `cloudflare`: Cloudflare's published edge ranges (<https://www.cloudflare.com/ips/>), for when Cloudflare connects to the proxy directly (an orange-clouded DNS record pointing at your server). The list is built into the release; Cloudflare rarely changes it.

Examples:

```bash
# Behind Traefik / nginx / Caddy on the same Docker network
TRUST_PROXY="uniquelocal"

# Behind a Cloudflare Tunnel: cloudflared is the proxy that connects to us.
# Cloudflare's edge has already added the visitor's address to X-Forwarded-For.
TRUST_PROXY="uniquelocal"       # or "loopback" if cloudflared runs on the host

# Cloudflare proxying straight to the server's public port
TRUST_PROXY="cloudflare"

# Cloudflare in front of a reverse proxy container
TRUST_PROXY="cloudflare, uniquelocal"

# A specific load balancer
TRUST_PROXY="10.0.5.20, 10.0.5.21"
```

Startup stops with an error if an entry isn't an IP address, CIDR range or preset. The startup log shows the active setting (`🌐 Trusted proxies: ...`).

> [!NOTE]
> If every log entry shows the same private address (your reverse proxy's), the proxy in front isn't trusted yet: add its address or range. If you trust `cloudflare` but use a Tunnel, the connection comes from `cloudflared`, not a Cloudflare edge address, so trust `cloudflared`'s address instead.

* **`LOG_LEVEL`** (optional): Controls logging verbosity. Default: `INFO`
  * `TRACE`: Shows all logs including detailed request processing
  * `DEBUG`: Shows detailed debug logs
  * `INFO`: Shows general information and request summaries (default)
  * `WARN`: Shows warnings and errors only
  * `ERROR`: Shows only errors
  
  **Example:** `LOG_LEVEL="DEBUG"`
