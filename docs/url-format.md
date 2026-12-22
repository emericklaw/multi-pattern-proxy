# URL Format

How request paths map to the `{placeholders}` in a service's URL pattern. The parameter mode is set with `USE_POSITIONAL_PARAMS` (see [Environment Variables](environment.md)).

## Using USE_POSITIONAL_PARAMS=false (default)

### Using URL_PATTERN
`/<key1>/<value1>/<key2>/<value2>/...`

* Path is split into **key/value pairs** corresponding to placeholders in the URL pattern
* Special feature: Use `<key>-last` to capture all remaining path segments as a single value

**Example:**

Pattern: `https://github.com/{owner}/{repository}/releases/download/{tag}/{filename}`

Proxy URL: `/owner/twbs/repository/bootstrap/tag/v5.3.8/filename/bootstrap-5.3.8-dist.zip`

**Example with path capture:**

Pattern: `https://api.example.com/{service}/{path}`

Proxy URL: `/service/files/path-last/docs/api/v1/readme.md` 
(The `path` parameter will contain `docs/api/v1/readme.md`)

### Using CONFIG_FILE or URL_PATTERNS
`/service/<SERVICE>/<key1>/<value1>/<key2>/<value2>/...`

* `service` selects the URL pattern
* Remaining segments are **key/value pairs** corresponding to placeholders in the URL pattern
* Special feature: Use `<key>-last` to capture all remaining path segments as a single value

**Example:**

Pattern: `{ "name": "github", "url": "https://github.com/{owner}/{repository}/releases/download/{tag}/{filename}" }`

Proxy URL: `/service/github/owner/twbs/repository/bootstrap/tag/v5.3.8/filename/bootstrap-5.3.8-dist.zip`

## Using USE_POSITIONAL_PARAMS=true

### Using URL_PATTERN
`/<value1>/<value2>/...`

* Path is split into **values** corresponding to their positional `{1}, {2} etc` placeholders in the URL pattern
* The highest-numbered placeholder automatically captures all remaining path segments

**Example:**

Pattern: `https://github.com/{1}/{2}/releases/download/{3}/{4}`

Proxy URL: `/twbs/bootstrap/v5.3.8/bootstrap-5.3.8-dist.zip`

**Example with path capture:**

Pattern: `https://api.example.com/{1}/{2}`

Proxy URL: `/files/docs/api/v1/readme.md`
(Parameter `{2}` will contain `docs/api/v1/readme.md`)

### Using CONFIG_FILE or URL_PATTERNS
`/service/<SERVICE>/<value1>/<value2>/...`

* `service` selects the URL pattern
* Remaining segments are **values** corresponding to their positional `{1}, {2} etc` placeholders in the URL pattern
* The highest-numbered placeholder automatically captures all remaining path segments

**Example:**

Pattern: `https://github.com/{1}/{2}/releases/download/{3}/{4}`

Proxy URL: `/service/github/twbs/bootstrap/v5.3.8/bootstrap-5.3.8-dist.zip`

## URL Encoding and Path Handling

The proxy automatically handles URL encoding to ensure proper parameter transmission:

* **Single values**: Standard URL encoding is applied (spaces become `%20`, etc.)
* **Path values**: When a captured path contains `/` characters, each path segment is encoded individually while preserving the forward slashes
* **Captured paths**: Both the `-last` suffix (named mode) and highest-numbered placeholder (positional mode) properly handle multi-segment paths
* **Dot segments**: A `.` or `..` segment in a value used in the URL path (including `%2e%2e`) is rejected with `400 Invalid path segment`, because the upstream URL would resolve it and could reach paths outside the pattern. Values used in the query string (after `?`) aren't affected.

**Examples:**
* Single file: `my file.txt` → `my%20file.txt`  
* Path segments: `docs/my file/readme.md` → `docs/my%20file/readme.md`

## Query Strings

By default the proxy ignores any query string on the request: `/service/gs/flipper/1?sort=stars` fetches the pattern's URL without `sort`. To pass query parameters through, set `forward_query` on a service (JSON formats only):

* `"forward_query": true` passes every parameter the client sends.
* `"forward_query": ["sort", "order"]` passes only those names (case-sensitive) and drops the rest. Prefer this form when caching is on: every forwarded combination is a separate cache entry, so with `true` a client could add made-up parameters to skip the cache or fill it.

The parameters are merged into the URL the pattern produces:

```json
{ "name": "gs", "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}", "forward_query": ["sort", "order"] }
```

```
Request:   /service/gs/flipper/1?sort=stars&order=desc
Upstream:  https://api.github.com/search/repositories?q=flipper&per_page=10&page=1&sort=stars&order=desc
```

* **The pattern wins.** A parameter the URL already has, whether fixed in the pattern (`per_page=10`) or filled from a placeholder (`q={1}`), is never replaced: `?per_page=100&q=other` is dropped. This keeps limits you set in the pattern, and stops clients changing a placeholder value to get around [`ALLOWED`](allow-list.md).
* Parameters are passed exactly as the client encoded them (a `+` stays a `+`, `%2B` stays `%2B`), in the order sent, including repeated names such as `?tag=a&tag=b`.
* A pattern without a query string gets one: `https://example.com/{file}` plus `?v=2` becomes `https://example.com/<file>?v=2`.
* `ALLOWED` rules check path parameters only, not forwarded query parameters. Use the list form of `forward_query` to control which parameters get through.
* Dropped parameters are logged at `DEBUG` with the reason.
