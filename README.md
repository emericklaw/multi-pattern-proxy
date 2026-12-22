# Multi-Pattern Proxy

A **multi-pattern, wildcard-enabled CORS proxy** that fetches files and API responses from configurable upstream services (GitHub, GitLab, any HTTP API) using path-based parameters.

You define each service as a URL pattern with `{placeholders}`, and the proxy fills them in from the request path:

```text
Service:  { "name": "gs", "url": "https://api.github.com/search/repositories?q={1}&page={2}" }
Request:  GET /service/gs/flipper/2
Upstream: GET https://api.github.com/search/repositories?q=flipper&page=2
```

**📚 Full documentation: <https://github.emericklaw.co.uk/multi-pattern-proxy/>**

## Features

* Multiple services from a JSON config file, each with its own URL pattern
* Named (`/owner/twbs/tag/v1`) or positional (`/twbs/v1`) parameters, with path capture
* File caching with per-service timeouts, an invalidation API and automatic cleanup
* Users can send their own auth tokens (e.g. a GitHub API token), with automatic cache bypass
* Wildcard allow-lists, CORS, streaming and resumable downloads, and JSON/text access logs (with trusted-proxy support for real client IPs)
* Multi-architecture Docker images published to GHCR

## Quick start

Create `services.json`:

```json
[
  {
    "name": "gs",
    "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}",
    "cache": 60,
    "forward_headers": ["Authorization"]
  },
  {
    "name": "releases",
    "url": "https://github.com/{1}/{2}/releases/download/{3}/{4}",
    "cache": 86400
  }
]
```

Run the proxy:

```bash
docker run -d -p 3000:3000 \
  -v "$PWD/services.json:/config/services.json:ro" \
  -v "$PWD/cache:/cache" \
  -e CONFIG_FILE=/config/services.json \
  -e USE_POSITIONAL_PARAMS=true \
  ghcr.io/emericklaw/multi-pattern-proxy:latest
```

Make requests:

```bash
curl http://localhost:3000/service/gs/flipper/1
curl -H "Authorization: Bearer <your-github-token>" http://localhost:3000/service/gs/flipper/1
curl -OJ http://localhost:3000/service/releases/twbs/bootstrap/v5.3.8/bootstrap-5.3.8-dist.zip
```

## Documentation

The documentation is published at **<https://github.emericklaw.co.uk/multi-pattern-proxy/>**. The same pages can be read on GitHub in [`docs/`](docs/):

| Page | Covers |
|---|---|
| [Getting Started](docs/getting-started.md) | Running the proxy with Docker |
| [Configuration](docs/configuration.md) | `CONFIG_FILE`, `URL_PATTERNS`, `URL_PATTERN`, service fields, migrating from the legacy format |
| [Authentication](docs/authentication.md) | Client-supplied tokens (`forward_headers`) and fixed upstream headers (`headers`) |
| [URL Format](docs/url-format.md) | Named and positional parameters, path capture, URL encoding |
| [Caching](docs/caching.md) | Cache timeouts, `X-Cache` headers, invalidation API, chunked transfer |
| [Access Logging](docs/access-logging.md) | JSON and text access logs |
| [Allow-List](docs/allow-list.md) | Restricting requests with `ALLOWED` |
| [Environment Variables](docs/environment.md) | Every setting in one table |
| [Docker](docs/docker.md) | Building, running and Docker Compose |
| [Examples](docs/examples.md) | Example requests and a complete GitHub API setup |
| [Troubleshooting](docs/troubleshooting.md) | Startup errors and HTTP status codes |

Also see [`services.example.json`](services.example.json) and the [release notes](RELEASE_NOTES.md).

## Development

Requires Node.js 24 or later.

```bash
npm install
npm run dev          # run with hot reload
npm start            # run normally
npm test             # run the test suite
npm run test:watch   # re-run tests on change
```

### Project layout

| Path | Contents |
|---|---|
| `server.js` | Entry point: loads the configuration, starts the server, logs startup details |
| `src/config.js` | Reads and validates environment variables and the JSON service list |
| `src/app.js` | Builds the Express app: CORS, request logging, routes |
| `src/routes.js` | Service routes, CORS preflight and the cache management API |
| `src/proxy.js` | Handles a proxied request: target URL, cache, upstream fetch, response headers |
| `src/params.js` | Maps path segments to `{placeholders}` and builds target URLs |
| `src/cache.js` | File cache, invalidation and scheduled cleanup |
| `src/accessLog.js` | JSON and text access logs |
| `src/logger.js` | Levelled console logging and header redaction |
| `src/startup.js` | The startup log |
| `test/` | Vitest tests: unit tests per module, plus HTTP tests against a mock upstream |

The HTTP tests normally run the app in-process. `PROXY_TEST_MODE=spawn npm test` runs them against the real `node server.js` process instead (it needs port 3000 free and a writable `/cache`). Tests run on every push and pull request, and must pass before a release image is published.

To preview the documentation site locally:

```bash
pip install mkdocs-material markdown-callouts
mkdocs serve    # http://127.0.0.1:8000
```

Documentation changes pushed to `master` are published automatically by the [docs workflow](.github/workflows/docs.yml).

## License

MIT
