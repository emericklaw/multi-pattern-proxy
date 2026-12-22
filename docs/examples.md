# Examples

Patterns below are shown as the `url` of a JSON service; the service `name` is the segment after `/service/`.

## Named Parameters (default)

* **GitHub file download:**
  ```
  Service: { "name": "github", "url": "https://github.com/{owner}/{repository}/releases/download/{tag}/{filename}" }
  URL:     http://localhost:3000/service/github/owner/twbs/repository/bootstrap/tag/v5.3.8/filename/bootstrap-5.3.8-dist.zip
  ```

* **API with path capture:**
  ```
  Service: { "name": "api", "url": "https://api.example.com/{service}/{path}" }
  URL:     http://localhost:3000/service/api/service/files/path-last/docs/readme.md
  Result:  path parameter = "docs/readme.md"
  ```

## Positional Parameters (`USE_POSITIONAL_PARAMS=true`)

* **GitHub release download:**
  ```
  Service: { "name": "github", "url": "https://github.com/{1}/{2}/releases/download/{3}/{4}" }
  URL:     http://localhost:3000/service/github/twbs/bootstrap/v5.3.8/bootstrap-5.3.8-dist.zip
  ```

* **API with path capture (highest numbered placeholder):**
  ```
  Service: { "name": "api", "url": "https://api.example.com/{1}/{2}" }
  URL:     http://localhost:3000/service/api/files/docs/api/v1/readme.md
  Result:  {2} parameter = "docs/api/v1/readme.md"
  ```

* **Query-string parameters (search with paging):**
  ```
  Service: { "name": "gs", "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}" }
  URL:     http://localhost:3000/service/gs/flipper/2
  Target:  https://api.github.com/search/repositories?q=flipper&per_page=10&page=2
  ```

## Single Service Mode

* **Using URL_PATTERN (no service prefix needed):**
  ```
  Pattern: https://github.com/{owner}/{repository}/archive/{tag}.zip
  URL:     http://localhost:3000/owner/facebook/repository/react/tag/v18.2.0
  ```

## Complete Example: GitHub API Proxy with Users' Own Tokens

A proxy for GitHub search and repository contents, where users can send their own GitHub token for higher rate limits. No server token is used.

**`services.json`**

```json
[
  {
    "name": "gs",
    "description": "Repository search: /service/gs/<query>/<page>[?sort=stars&order=desc]",
    "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}",
    "cache": 60,
    "headers": { "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    "forward_headers": ["Authorization"],
    "forward_query": ["sort", "order"]
  },
  {
    "name": "gh",
    "description": "Directory listing on a branch: /service/gh/<owner>/<repo>/<branch>",
    "url": "https://api.github.com/repos/{1}/{2}/contents?ref={3}",
    "cache": 300,
    "headers": { "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    "forward_headers": ["Authorization"]
  },
  {
    "name": "releases",
    "description": "Release asset downloads: /service/releases/<owner>/<repo>/<tag>/<file>",
    "url": "https://github.com/{1}/{2}/releases/download/{3}/{4}",
    "cache": 86400,
    "chunked_size": 32768
  }
]
```

**`docker-compose.yml`**

```yaml
services:
  proxy:
    image: multi-pattern-proxy
    restart: always
    ports:
      - "3000:3000"
    environment:
      CONFIG_FILE: /config/services.json
      USE_POSITIONAL_PARAMS: "true"
      ACCESS_LOG_FILE_JSON: /logs/access.json
      CACHE_API_KEY: ${CACHE_API_KEY}   # from .env; enables /invalidate-cache and /cleanup-cache
    volumes:
      - ./services.json:/config/services.json:ro
      - ./cache:/cache
      - ./logs:/logs
```

**Requests**

```bash
# Anonymous search (cached for 60 seconds, shares the server's anonymous GitHub rate limit)
curl https://proxy.example.com/service/gs/flipper/1

# Sorted by stars (sort and order are passed through by forward_query)
curl "https://proxy.example.com/service/gs/flipper/1?sort=stars&order=desc"

# Search with the user's own token (sent to GitHub, never cached)
curl -H "Authorization: Bearer github_pat_xxx" https://proxy.example.com/service/gs/flipper/2

# List a directory on a branch
curl -H "Authorization: Bearer github_pat_xxx" https://proxy.example.com/service/gh/flipperdevices/flipperzero-firmware/dev

# Download a release asset (no token needed, cached for a day)
curl -OJ https://proxy.example.com/service/releases/twbs/bootstrap/v5.3.8/bootstrap-5.3.8-dist.zip

# Check whether a response came from the cache
curl -s -o /dev/null -D - https://proxy.example.com/service/gs/flipper/1 | grep -i '^x-cache'
```

**From a browser app**

```js
async function searchRepos(query, page = 1, token) {
  const res = await fetch(
    `https://proxy.example.com/service/gs/${encodeURIComponent(query)}/${page}`,
    token ? { headers: { Authorization: `Bearer ${token}` } } : {}
  );
  if (!res.ok) throw new Error(`Search failed: ${res.status}`); // 401 = bad token, 403/429 = rate limited
  return res.json();
}
```
