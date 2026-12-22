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
