# Getting Started

This guide runs the proxy with Docker using the published image, `ghcr.io/emericklaw/multi-pattern-proxy`.

## 1. Define your services

Create a `services.json` file. Each entry is one service:

```json
[
  {
    "name": "gs",
    "description": "GitHub repository search: /service/gs/<query>/<page>",
    "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}",
    "cache": 60,
    "forward_headers": ["Authorization"]
  },
  {
    "name": "releases",
    "description": "GitHub release downloads: /service/releases/<owner>/<repo>/<tag>/<file>",
    "url": "https://github.com/{1}/{2}/releases/download/{3}/{4}",
    "cache": 86400
  }
]
```

See [Configuration](configuration.md) for every field, and [`services.example.json`](https://github.com/emericklaw/multi-pattern-proxy/blob/master/services.example.json) for a larger example.

## 2. Run the proxy

### With `docker run`

```bash
docker run -d -p 3000:3000 \
  -v "$PWD/services.json:/config/services.json:ro" \
  -v "$PWD/cache:/cache" \
  -e CONFIG_FILE=/config/services.json \
  -e USE_POSITIONAL_PARAMS=true \
  ghcr.io/emericklaw/multi-pattern-proxy:latest
```

### With Docker Compose

```yaml
services:
  proxy:
    image: ghcr.io/emericklaw/multi-pattern-proxy:latest
    restart: always
    ports:
      - "3000:3000"
    environment:
      CONFIG_FILE: /config/services.json
      USE_POSITIONAL_PARAMS: "true"
    volumes:
      - ./services.json:/config/services.json:ro
      - ./cache:/cache
```

```bash
docker compose up -d
```

The startup log lists each service with its parameters and an example URL.

## 3. Make a request

```bash
# Search GitHub through the proxy
curl http://localhost:3000/service/gs/flipper/1

# Optionally with your own GitHub token, for a higher rate limit
curl -H "Authorization: Bearer <your-github-token>" http://localhost:3000/service/gs/flipper/1

# Download a release asset
curl -OJ http://localhost:3000/service/releases/twbs/bootstrap/v5.3.8/bootstrap-5.3.8-dist.zip
```

## Next steps

* [URL Format](url-format.md): named vs positional parameters
* [Authentication](authentication.md): how client tokens are handled
* [Caching](caching.md): cache timeouts and invalidation
* [Docker](docker.md): building the image and other deployment options
