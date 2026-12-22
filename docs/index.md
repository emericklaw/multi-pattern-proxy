# Multi-Pattern Proxy

A **multi-pattern, wildcard-enabled CORS proxy** that fetches files and API responses from configurable upstream services (GitHub, GitLab, any HTTP API) using path-based parameters.

You define each service as a URL pattern with `{placeholders}`. The proxy fills the placeholders from the request path, fetches the upstream URL, and returns the response, with optional caching, allow-lists and access logging. Responses are streamed, so large files start downloading immediately and don't fill the proxy's memory.

## How it works

```text
Service:   { "name": "gs", "url": "https://api.github.com/search/repositories?q={1}&page={2}" }

Request:   GET /service/gs/flipper/2
              │           │    │  └── {2} = "2"
              │           │    └───── {1} = "flipper"
              │           └────────── service name selects the pattern
              ▼
Upstream:  GET https://api.github.com/search/repositories?q=flipper&page=2
              │
              ▼
Response:  returned to the client (and cached, if enabled for the service)
```

## Features

* **Multiple URL patterns** for different services (`service` parameter)
* **JSON service configuration** from a mounted file (`CONFIG_FILE`) or inline in `URL_PATTERNS`, with validation at startup
* **Single service support** for just one URL pattern
* **Flexible parameter modes:**
  * Named key/value pairs with optional path capture using `-last` suffix
  * Positional parameters with automatic path capture on highest-numbered placeholder
* **Smart URL encoding:** Preserves path structure while properly encoding individual segments
* **Placeholder-based URL construction** (`{owner}`, `{repository}`, `{tag}`, `{filename}`, etc.)
* **File caching system** with configurable timeouts for improved performance
* **Enhanced cache metadata** with request URLs, proxied URLs, and original headers
* **Streaming responses**, with an idle timeout for stalled upstreams, resumable downloads (`Range`), `HEAD` and `304 Not Modified` support, and optional fixed-size chunked transfer encoding
* **Client-supplied auth tokens:** users can send their own token (e.g. a GitHub API token) through the proxy, with automatic cache bypass
* **Upstream request headers** per service, with `${ENV_VAR}` substitution for secrets
* **Response headers** with automatic content-length calculation
* **Cache invalidation API** with API key protection
* **Wildcard and regex allow-lists** for security
* **CORS support** for browser requests
* **Comprehensive logging** with configurable log levels
* **Access logging** to JSON and/or plain-text files for analytics and download graphs
* **Dockerized** for easy deployment
* **Path-based parameters** (`/service/.../key/value/...`)

## Where next

* [Getting Started](getting-started.md): run the proxy with Docker in a few minutes
* [Configuration](configuration.md): define your services
* [Authentication](authentication.md): let users send their own API tokens
* [Examples](examples.md): ready-to-use configurations and requests
