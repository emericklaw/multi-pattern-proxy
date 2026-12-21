# Docker

Pre-built multi-architecture images (`linux/amd64`, `linux/arm64`) are published to `ghcr.io/emericklaw/multi-pattern-proxy` for every release, tagged with the version number and `latest`. The examples below build the image locally with `build: .`. To use the published image instead, replace it with `image: ghcr.io/emericklaw/multi-pattern-proxy:latest`.

## Build the Docker Image

```bash
docker build -t multi-pattern-proxy .
```

## Run with a Config File (recommended)

```bash
docker run -p 3000:3000 \
  -v "$PWD/services.json:/config/services.json:ro" \
  -e CONFIG_FILE=/config/services.json \
  -e USE_POSITIONAL_PARAMS=true \
  multi-pattern-proxy
```

## Run with Environment Variables (legacy string format)

```bash
docker run -p 3000:3000 \
  -e URL_PATTERNS="github=https://github.com/{owner}/{repository}/releases/download/{tag}/{filename},gitlab=https://gitlab.com/{owner}/{repository}/-/releases/{tag}/downloads/{filename}" \
  -e ALLOWED="owner=twbs;repository=bootstrap,owner=facebook;repository=react*" \
  multi-pattern-proxy
```

## Docker Compose

**With a config file (recommended):**

```yaml
services:
  proxy:
    build: .
    container_name: multi-pattern-proxy
    ports:
      - "3000:3000"
    environment:
      CONFIG_FILE: /config/services.json
      USE_POSITIONAL_PARAMS: "true"
    volumes:
      - ./services.json:/config/services.json:ro
      - ./cache:/cache
```

**With JSON inline in `URL_PATTERNS`:** a YAML block scalar (`|`) keeps the JSON readable, and no quoting or escaping is needed:

```yaml
    environment:
      USE_POSITIONAL_PARAMS: "true"
      URL_PATTERNS: |
        [
          { "name": "gs", "url": "https://api.github.com/search/repositories?q={1}&per_page=10&page={2}", "cache": 60 },
          { "name": "gh", "url": "https://api.github.com/repos/{1}/{2}/contents?ref={3}" }
        ]
```

**With the legacy string format:**

```yaml
    environment:
      URL_PATTERNS: >
        github=https://github.com/{owner}/{repository}/releases/download/{tag}/{filename},
        gitlab=https://gitlab.com/{owner}/{repository}/-/releases/{tag}/downloads/{filename}
      ALLOWED: >
        owner=twbs;repository=bootstrap,
        owner=facebook;repository=react*
```

The config is read once at startup, so restart the container after editing `services.json` (`docker compose restart`).

Run:
```bash
docker compose up -d
```
