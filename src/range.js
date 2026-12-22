// Byte ranges (RFC 9110 §14), so clients can resume downloads.
// Only single ranges are supported; anything else is ignored and the whole file is sent, which
// the RFC allows.

const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/i;

/** True if a Range header asks for one byte range that could be served (whatever the file size). */
export function isSingleRange(header) {
  const match = typeof header === "string" ? header.trim().match(SINGLE_RANGE) : null;
  if (!match || (match[1] === "" && match[2] === "")) return false;
  return match[1] === "" || match[2] === "" || Number(match[1]) <= Number(match[2]);
}

/**
 * Resolve a Range header against a file of `size` bytes.
 * Returns null to ignore it (send the whole file), { unsatisfiable: true } for a 416, or { start, end }
 * (inclusive byte positions).
 */
export function parseRange(header, size) {
  if (!isSingleRange(header)) return null;
  const [, first, last] = header.trim().match(SINGLE_RANGE);
  let start;
  let end;
  if (first === "") {
    // "bytes=-500": the last 500 bytes
    const suffix = Number(last);
    if (suffix === 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(first);
    end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  }
  if (start >= size) return { unsatisfiable: true };
  return { start, end };
}

/**
 * If-Range: only resume if the file is still the version the client has. It holds a strong ETag or
 * a Last-Modified date, which must match exactly; weak ETags never match. With no If-Range header,
 * a range always applies.
 */
export function ifRangeMatches(ifRange, { etag, lastModified }) {
  if (ifRange === undefined) return true;
  const value = ifRange.trim();
  if (value.startsWith('"')) return etag !== undefined && !etag.startsWith("W/") && value === etag;
  if (value.startsWith("W/")) return false;
  return lastModified !== undefined && value === lastModified;
}
