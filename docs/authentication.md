# Authentication

The proxy can pass a client's own credentials (such as a GitHub token) through to the upstream with `forward_headers`, and can add fixed headers to every upstream request with `headers`. Both are per-service fields in the [JSON service list](configuration.md#json-service-list-recommended).

## Client-Supplied Tokens (forward_headers)

To let users of the proxy authenticate with **their own** credentials, list the client request headers to pass through in `forward_headers`. For example, each user can send their own GitHub token and get their own rate limit:

```json
{
  "name": "gs",
  "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}",
  "cache": 60,
  "forward_headers": ["Authorization"]
}
```

Clients then send the header with their request:

```bash
curl -H "Authorization: Bearer <their-github-token>" https://proxy.example.com/service/gs/flipper/1
```

```js
fetch("https://proxy.example.com/service/gs/flipper/1", {
  headers: { Authorization: `Bearer ${userToken}` },
});
```

How it behaves:

| Client request | Sent upstream | Cache |
|---|---|---|
| With `Authorization` | The client's own header | **Bypassed**: not read from or written to (`X-Cache: BYPASS`) |
| Without `Authorization` | No credentials (anonymous) | Used as normal (`HIT` / `MISS`) |

* **Only your users' credentials are used:** the proxy adds no credentials of its own. Users who don't send a token reach the upstream anonymously, and all of them share the proxy server's anonymous rate limit (for GitHub, 10 searches a minute and 60 core API requests an hour per IP).
* **Allow-list only:** only the headers named in `forward_headers` are passed through (names are case-insensitive). Every other client header, such as cookies, is still dropped.
* **Cache bypass:** responses fetched with a user's credentials may be specific to that user (for example, private repository data), so they are **never read from or written to the shared cache**. They also have `Cache-Control: private, no-store`, so browsers and CDNs don't store them. The access log records `cache=BYPASS`.
* **Browser support (CORS):** for services with `forward_headers`, the proxy answers `OPTIONS` preflight requests with `Access-Control-Allow-Headers` listing those headers, so browser apps can send `Authorization` cross-origin.
* **Never logged:** forwarded header values, along with `Authorization`, `Cookie` and similar headers, are shown as `***` in the `TRACE` request-header log. They are never written to the access logs or the cache.
* **Upstream errors:** if a token is invalid or rate-limited, the client gets the upstream status code (e.g. `401` or `403`) with `{"error": "Upstream fetch failed"}`. The upstream's error message and its `X-RateLimit-*` headers are not passed back.
* **JSON only:** `forward_headers` is not available in the legacy string format or in `URL_PATTERN`.

> [!WARNING]
> **Serve the proxy over HTTPS** if clients send tokens through it. Over plain HTTP, every user's token is sent unencrypted. Users are also trusting whoever runs the proxy with their token, so tell them to use a [fine-grained token](https://github.com/settings/personal-access-tokens) with **public repositories (read-only)** access and nothing more.

## Fixed Upstream Headers (headers)

Use `headers` to add the same headers to **every** upstream request for a service, for example an API version or `Accept` header:

```json
{
  "name": "gs",
  "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}",
  "headers": {
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  },
  "forward_headers": ["Authorization"]
}
```

* **Per service:** headers are only sent to the service they are defined on.
* **Client values win:** if a header is listed in both `headers` and `forward_headers`, a value sent by the client replaces the configured one, and the configured value is used only when the client sends none.
* **Environment variables:** values can reference environment variables with `${VAR_NAME}`, which are filled in at startup. If a referenced variable is unset or empty, the server exits with an error.
* **Not logged:** the startup log shows each header with its value as written in the config, and values that don't reference `${VAR_NAME}` are shown as `***`.
* **JSON only:** `headers` is not available in the legacy string format or in `URL_PATTERN`.

### Optional: a server-side token

You *can* use `headers` to send a token of your own, either for every request or as a fallback for users who don't send one:

```json
"headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
```

```yaml
    environment:
      GITHUB_TOKEN: ${GITHUB_TOKEN}   # from the host environment or a .env file, never in services.json
```

> [!WARNING]
> **Anyone who can reach the proxy can then use your token**, and every request counts against your rate limit. Leave this out if you only want users' own tokens to be used. If you do use it, use a least-privileged token, and never put tokens in the `url`, because target URLs are written to the logs and the cache metadata.
