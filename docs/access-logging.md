# Access Logging

The proxy can write an access log entry for every request, independently of the stdout application log. Both formats append to their file and create the directory automatically on startup.

## JSON log (`ACCESS_LOG_FILE_JSON`)

One compact JSON object per line (NDJSON). Ideal for ingestion into log aggregators, `jq` queries, or graphing tools:

```bash
ACCESS_LOG_FILE_JSON="/logs/access.log"
```

```json
{"timestamp":"2026-04-12T16:48:11.710Z","method":"GET","path":"/service/github/1.1/file.txt","ip":"192.168.1.10","status":200,"durationMs":234,"service":"github","params":{"1":"1.1","2":"file.text"},"targetUrl":"https://github.com/owner/repo/releases/download/1.11/file.text","bytes":123456,"cache":"MISS"}
```

**Useful `jq` queries:**
```bash
# Count downloads per filename
jq -r '.params["2"]' access.log | sort | uniq -c | sort -rn

# Total bytes served today
jq -r 'select(.timestamp | startswith("2026-04-12")) | .bytes' access.log | awk '{s+=$1} END {print s}'

# All cache HITs
jq 'select(.cache == "HIT")' access.log
```

## Text log (`ACCESS_LOG_FILE_TEXT`)

One human-readable line per request. Ideal for quick `grep`/`tail` inspection:

```bash
ACCESS_LOG_FILE_TEXT="/logs/access.txt"
```

```
[2026-04-12T16:48:11.710Z] 200 GET /service/github/1.1/file.txt 192.168.1.10 123456B 234ms cache=MISS service=github target=https://github.com/owner/repo/releases/download/1.1/file.txt
[2026-04-12T16:49:02.001Z] 200 GET /service/github/1.1/file.txt 10.0.0.5 123456B 3ms cache=HIT service=github target=https://github.com/owner/repo/releases/download/1.1/file.txt
```

## Docker Compose example with both logs

```yaml
services:
  proxy:
    build: .
    ports:
      - "3000:3000"
    environment:
      URL_PATTERNS: "github=https://github.com/{1}/{2}/releases/download/{3}/{4}|cache:300"
      USE_POSITIONAL_PARAMS: "true"
      ACCESS_LOG_FILE_JSON: /logs/access.log
      ACCESS_LOG_FILE_TEXT: /logs/access.txt
    volumes:
      - ./logs:/logs
```

## Reference

* **`ACCESS_LOG_FILE_JSON`** (optional): Path to a file where one **JSON** line per request is appended. The directory is created automatically. When not set, JSON access logging is disabled.

  **Example:** `ACCESS_LOG_FILE_JSON="/logs/access.log"`

  Each line is a JSON object with these fields. `service`, `params`, `targetUrl`, `bytes` and `cache` are only present when the request was served from the upstream or the cache, not for requests rejected earlier (for example `400` or `403`). In the text log they appear as `-`.

  | Field | Description |
  |---|---|
  | `timestamp` | ISO 8601 request start time |
  | `method` | HTTP method (`GET`, etc.) |
  | `path` | Full request path including query string |
  | `ip` | Client IP: the connecting address, or the address from `X-Forwarded-For` when the connection comes from a proxy listed in [`TRUST_PROXY`](environment.md#trust_proxy) |
  | `status` | HTTP response status code |
  | `durationMs` | Request duration in milliseconds |
  | `service` | Matched service name |
  | `params` | Parsed URL parameters |
  | `targetUrl` | Upstream URL fetched |
  | `bytes` | Response size in bytes |
  | `cache` | `HIT`, `MISS`, `DISABLED`, or `BYPASS` (the request sent a `forward_headers` header) |
  | `incomplete` | Only present (`true`) when the connection closed before the whole response was sent: the client disconnected, or the upstream stopped sending ([`UPSTREAM_TIMEOUT`](environment.md#upstream_timeout)). `bytes` is then the amount received from the upstream. In the text log, the line ends with ` incomplete`. |

  ```json
  {"timestamp":"2026-04-12T16:48:11.710Z","method":"GET","path":"/service/github/1.14/Bruce-CYD-2432S028.bin","ip":"192.168.1.10","status":200,"durationMs":234,"service":"github","params":{"1":"1.14","2":"Bruce-CYD-2432S028.bin"},"targetUrl":"https://github.com/...","bytes":123456,"cache":"MISS"}
  ```

* **`ACCESS_LOG_FILE_TEXT`** (optional): Path to a file where one **plain-text** line per request is appended. The directory is created automatically. When not set, text access logging is disabled.

  **Example:** `ACCESS_LOG_FILE_TEXT="/logs/access.txt"`

  Each line has the format:
  ```
  [TIMESTAMP] STATUS METHOD PATH IP BYTESB DURATIONms cache=CACHE service=SERVICE target=TARGETURL
  ```

  ```
  [2026-04-12T16:48:11.710Z] 200 GET /service/github/1.14/Bruce-CYD-2432S028.bin 192.168.1.10 123456B 234ms cache=MISS service=github target=https://github.com/...
  ```

  Both log files can be enabled simultaneously — JSON for programmatic parsing, text for quick `grep`/`tail` inspection.
