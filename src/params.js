// Mapping request path segments onto a URL pattern's {placeholders}, and building the target URL.

/** Placeholder names in a pattern, in order: "https://x/{owner}/{1}" -> ["owner", "1"]. */
export function placeholdersOf(pattern) {
  return [...pattern.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
}

/**
 * Positional mode: segments fill {1}, {2}, ... in order. The highest-numbered placeholder
 * captures all remaining segments, joined with "/".
 */
export function parsePositional(pattern, segments, logger) {
  const numeric = placeholdersOf(pattern).filter((p) => /^\d+$/.test(p)).map(Number).sort((a, b) => a - b);
  const maxPlaceholder = Math.max(...numeric);
  const params = {};

  for (let i = 0; i < segments.length; i++) {
    const paramIndex = i + 1;
    if (paramIndex === maxPlaceholder && i < segments.length - 1) {
      params[paramIndex.toString()] = segments.slice(i).join("/");
      logger?.debug(`📋 Parameter {${paramIndex}} captures remaining path: ${params[paramIndex.toString()]}`);
      break;
    }
    params[paramIndex.toString()] = segments[i];
  }
  logger?.debug(`📋 Parsed positional parameters:`, params);
  return params;
}

/**
 * Named mode: segments are key/value pairs. A key ending in "-last" captures all remaining
 * segments as its value. Returns { params } or { error } (an HTTP 400 message).
 */
export function parseNamed(segments, logger) {
  const params = {};

  for (let i = 0; i < segments.length; i += 2) {
    const key = segments[i];
    if (key.endsWith("-last") && i + 1 < segments.length) {
      const cleanKey = key.slice(0, -5); // Remove '-last' suffix
      params[cleanKey] = segments.slice(i + 1).join("/");
      logger?.debug(`📋 Parameter ${cleanKey} captures remaining path: ${params[cleanKey]}`);
      break;
    } else if (i + 1 < segments.length) {
      params[key] = segments[i + 1];
    } else {
      // Odd number of segments: the last key has no value
      logger?.warn(`❌ Missing value for key: ${key}`);
      return { error: `Missing value for key: ${key}` };
    }
  }

  logger?.debug(`📋 Parsed named parameters:`, params);
  return { params };
}

/**
 * True if a value for a placeholder in the pattern's path contains a "." or ".." segment.
 * URLs resolve these ("/a/b/../c" -> "/a/c"), so they could reach upstream paths outside the
 * pattern and get around ALLOWED rules. Express has already decoded "%2e%2e" to "..".
 * Placeholders in the query string aren't checked: dot segments have no effect there.
 */
export function hasDotSegment(pattern, params) {
  const pathPart = pattern.split(/[?#]/)[0];
  return placeholdersOf(pathPart).some((name) =>
    (params[name] ?? "").split("/").some((segment) => segment === "." || segment === ".."),
  );
}

/** First placeholder in the pattern with no (or an empty) value, or null. */
export function validatePlaceholders(pattern, params) {
  for (const placeholder of placeholdersOf(pattern)) {
    if (!params[placeholder]) return placeholder;
  }
  return null;
}

/** Fill the pattern's placeholders with URL-encoded parameter values. */
export function buildUrl(pattern, params) {
  return pattern.replace(/\{(\w+)\}/g, (_, key) => {
    const value = params[key] || "";
    // Captured paths (highest positional placeholder, or a named "<key>-last") contain "/":
    // encode each segment but keep the slashes. Other values can't contain "/", because
    // the request path has already been split on it.
    if (value.includes("/")) {
      return value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
    }
    return encodeURIComponent(value);
  });
}

/**
 * Merge the client's query string into the target URL (forward_query).
 * `rawQuery` is the request's query string as sent (still percent-encoded); `forwardQuery` is
 * "all" or a list of parameter names to pass. Kept pairs are appended exactly as the client sent
 * them, so their encoding (e.g. "+" for spaces) is unchanged. A parameter the target URL already
 * has, from the pattern or a {placeholder}, is never overridden: the client's pair is dropped.
 */
export function mergeQuery(targetUrl, rawQuery, forwardQuery, logger) {
  if (!rawQuery) return targetUrl;

  const hashIndex = targetUrl.indexOf("#");
  const base = hashIndex < 0 ? targetUrl : targetUrl.slice(0, hashIndex);
  const fragment = hashIndex < 0 ? "" : targetUrl.slice(hashIndex);
  const queryIndex = base.indexOf("?");
  const existing = new Set(queryIndex < 0 ? [] : new URLSearchParams(base.slice(queryIndex + 1)).keys());

  const kept = [];
  for (const pair of rawQuery.split("&")) {
    if (!pair) continue;
    const rawName = pair.split("=", 1)[0];
    let name;
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, " "));
    } catch {
      logger?.debug(`🔍 Query parameter dropped (invalid encoding): ${pair}`);
      continue;
    }
    if (forwardQuery !== "all" && !forwardQuery.includes(name)) {
      logger?.debug(`🔍 Query parameter dropped (not in forward_query): ${name}`);
    } else if (existing.has(name)) {
      logger?.debug(`🔍 Query parameter dropped (set by the URL pattern): ${name}`);
    } else {
      kept.push(pair);
    }
  }
  if (kept.length === 0) return targetUrl;

  const separator = queryIndex < 0 ? "?" : base.endsWith("?") || base.endsWith("&") ? "" : "&";
  return `${base}${separator}${kept.join("&")}${fragment}`;
}

/**
 * A filename from the last path segment of a URL, used for Content-Disposition when the
 * request doesn't supply an explicit {filename} parameter.
 */
export function deriveFilenameFromUrl(url) {
  try {
    const lastSegment = new URL(url).pathname.split("/").filter(Boolean).pop();
    return lastSegment ? decodeURIComponent(lastSegment) : null;
  } catch {
    return null;
  }
}

/** True if there are no rules, or every key/regex in at least one rule matches the params. */
export function isAllowed(rules, params) {
  if (rules.length === 0) return true;
  return rules.some((rule) => Object.entries(rule).every(([k, regex]) => params[k] && regex.test(params[k])));
}
