# Configuration

Services can be configured in three ways. **Exactly one** of `CONFIG_FILE`, `URL_PATTERNS` or `URL_PATTERN` must be set. If more than one is set, or none, the server exits at startup with an error. The startup log shows which source was used (`🗂️  Service configuration: ...`).

| Variable | Format | Routes | Best for |
|---|---|---|---|
| `CONFIG_FILE` | Path to a JSON file containing a list of services | `/service/<name>/...` | Several services; recommended |
| `URL_PATTERNS` | A JSON list of services, **or** the legacy `NAME=URL,...` string | `/service/<name>/...` | A few services defined inline in Docker Compose |
| `URL_PATTERN` | A single URL pattern | `/...` (no service prefix) | Exactly one upstream |

## JSON service list (recommended)

`CONFIG_FILE` and JSON `URL_PATTERNS` use the same format: a JSON **array** with one object per service.

| Field | Required | Type | Description |
|---|---|---|---|
| `name` | ✅ | string | Service name used in `/service/<name>/...`, in the cache directory and in `/invalidate-cache/<name>`. May contain only letters, numbers, `_`, `.` and `-`, and must be unique. |
| `url` | ✅ | string | Target URL pattern with `{placeholders}`. It can contain any characters, including `=`, `,`, `&` and `\|`, with no escaping needed. |
| `cache` | | integer | Cache timeout in seconds. Omit or set to `0` to disable caching. |
| `chunked_size` | | integer | Chunk size in bytes for chunked transfer encoding. Omit or set to `0` to disable chunking. |
| `headers` | | object | Request headers sent to the upstream, such as auth tokens. Values can reference environment variables with `${VAR_NAME}`. See [Fixed Upstream Headers](authentication.md#fixed-upstream-headers-headers). |
| `forward_headers` | | array | Names of client request headers to pass through to the upstream, such as `["Authorization"]` so users can send their own token. Requests that send any of these headers bypass the cache. `Range` and `If-Range` aren't allowed: the proxy handles [resumed downloads](caching.md#resuming-downloads) itself. See [Client-Supplied Tokens](authentication.md#client-supplied-tokens-forward_headers). |
| `forward_query` | | `true` or array | Pass the client's query string through to the upstream: `true` for every parameter, or a list of names such as `["sort", "order"]` for only those. Parameters the URL pattern already has are never overridden. Off when omitted. See [Query Strings](url-format.md#query-strings). |
| `description` | | string | A free-text note for your own reference. The proxy ignores it. |

The proxy ignores unknown fields and logs a warning for each one. It reports invalid entries all together at startup (missing `name` or `url`, a duplicate name, a non-integer `cache`, and so on) and then exits, so a bad config never half-loads.

A complete example is in [`services.example.json`](https://github.com/emericklaw/multi-pattern-proxy/blob/master/services.example.json):

```json
[
  {
    "name": "github",
    "description": "GitHub release downloads (cached for 5 minutes, streamed in 16 KB chunks)",
    "url": "https://github.com/{1}/{2}/releases/download/{3}/{4}",
    "cache": 300,
    "chunked_size": 16384
  },
  {
    "name": "gs",
    "description": "GitHub repository search with paging: /service/gs/<query>/<page>",
    "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}",
    "cache": 60,
    "forward_headers": ["Authorization"],
    "forward_query": ["sort", "order"]
  }
]
```

## Configuration variables

* **`CONFIG_FILE`** (one of the three is required): Path, inside the container, to a JSON file containing the service list described above. Mount the file into the container as a volume.

  **Example:** `CONFIG_FILE="/config/services.json"`

* **`URL_PATTERNS`** (one of the three is required): Multiple services, in either of two formats:

  * **JSON (recommended):** if the value starts with `[`, it is parsed as a JSON service list, in the same format as `CONFIG_FILE`.

    **Example:** `URL_PATTERNS='[{"name":"gs","url":"https://api.github.com/search/repositories?q={1}&page={2}","cache":60}]'`

  * **Legacy string format:** a comma-separated list of `SERVICE=PATTERN` entries with options added to the URL. This format is still supported, but because it splits on `,` and `|`, a URL containing either character cannot be expressed in it. Use JSON for those. Service names follow the same rules as in JSON (letters, numbers, `_`, `.` and `-`), and invalid names stop startup with an error.

    **Format:** `SERVICE=PATTERN|cache:SECONDS|chunked_size:BYTES,SERVICE2=PATTERN2|cache:SECONDS|chunked_size:BYTES`

    **Example:** `URL_PATTERNS="github=https://github.com/{owner}/{repository}/releases/download/{tag}/{filename}|cache:300|chunked_size:16384,gitlab=https://gitlab.com/{owner}/{repository}/-/releases/{tag}/downloads/{filename}|cache:600|chunked_size:32768"`

* **`URL_PATTERN`** (one of the three is required): A single URL pattern served from the root, with no `/service/<name>` prefix. Its service name is `DEFAULT`. Options are added to the URL as in the legacy format.

  **Format:** `PATTERN|cache:SECONDS|chunked_size:BYTES` (both cache and chunked_size parameters are optional)

  **Example:** `URL_PATTERN="https://github.com/{owner}/{repository}/releases/download/{tag}/{filename}|cache:600|chunked_size:32768"`

## Migrating from the legacy string format

Each `NAME=URL|cache:N|chunked_size:M` entry becomes one JSON object:

```text
github=https://github.com/{1}/{2}/releases/download/{3}/{4}|cache:300|chunked_size:16384
```

```json
{ "name": "github", "url": "https://github.com/{1}/{2}/releases/download/{3}/{4}", "cache": 300, "chunked_size": 16384 }
```

## Other settings

Settings that are not specific to one service are listed in [Environment Variables](environment.md). Header settings are covered in [Authentication](authentication.md).
