import { describe, expect, it } from "vitest";
import {
  buildUrl,
  deriveFilenameFromUrl,
  hasDotSegment,
  isAllowed,
  parseNamed,
  parsePositional,
  placeholdersOf,
  validatePlaceholders,
} from "../src/params.js";
import { parseAllowed } from "../src/config.js";

describe("placeholdersOf", () => {
  it("lists placeholders in order", () => {
    expect(placeholdersOf("https://x/{owner}/{1}?q={query}")).toEqual(["owner", "1", "query"]);
    expect(placeholdersOf("https://x/plain")).toEqual([]);
  });
});

describe("parsePositional", () => {
  it("assigns segments to {1}, {2}, ...", () => {
    expect(parsePositional("http://x/{1}/{2}", ["a", "b"])).toEqual({ 1: "a", 2: "b" });
  });

  it("captures remaining segments in the highest placeholder", () => {
    expect(parsePositional("http://x/{1}/{2}", ["a", "docs", "v1", "readme.md"])).toEqual({ 1: "a", 2: "docs/v1/readme.md" });
  });

  it("uses numeric order, not pattern order, to find the highest placeholder", () => {
    expect(parsePositional("http://x/{2}/{1}", ["a", "b", "c"])).toEqual({ 1: "a", 2: "b/c" });
  });

  it("leaves missing placeholders unset", () => {
    expect(parsePositional("http://x/{1}/{2}", ["a"])).toEqual({ 1: "a" });
  });
});

describe("parseNamed", () => {
  it("parses key/value pairs", () => {
    expect(parseNamed(["owner", "twbs", "tag", "v1"])).toEqual({ params: { owner: "twbs", tag: "v1" } });
  });

  it("captures the rest of the path with <key>-last", () => {
    expect(parseNamed(["service", "files", "path-last", "docs", "api", "readme.md"])).toEqual({
      params: { service: "files", path: "docs/api/readme.md" },
    });
  });

  it("returns an error for a key without a value", () => {
    expect(parseNamed(["owner", "twbs", "tag"])).toEqual({ error: "Missing value for key: tag" });
    expect(parseNamed([""])).toEqual({ error: "Missing value for key: " });
  });

  it("treats a trailing <key>-last without a value as a normal key", () => {
    expect(parseNamed(["path-last"])).toEqual({ error: "Missing value for key: path-last" });
  });
});

describe("validatePlaceholders", () => {
  it("returns the first missing or empty placeholder", () => {
    expect(validatePlaceholders("http://x/{a}/{b}", { a: "1", b: "2" })).toBeNull();
    expect(validatePlaceholders("http://x/{a}/{b}", { a: "1" })).toBe("b");
    expect(validatePlaceholders("http://x/{a}/{b}", { a: "", b: "2" })).toBe("a");
  });
});

describe("buildUrl", () => {
  it("URL-encodes values", () => {
    expect(buildUrl("http://x/{a}?q={b}", { a: "my file.txt", b: "a&b=c" })).toBe("http://x/my%20file.txt?q=a%26b%3Dc");
  });

  it("keeps slashes in captured paths, encoding each segment", () => {
    expect(buildUrl("http://x/{path}", { path: "docs/my file/readme.md" })).toBe("http://x/docs/my%20file/readme.md");
  });

  it("substitutes an empty string for unknown placeholders", () => {
    expect(buildUrl("http://x/{a}/{b}", { a: "1" })).toBe("http://x/1/");
  });
});

describe("deriveFilenameFromUrl", () => {
  it("uses the decoded last path segment", () => {
    expect(deriveFilenameFromUrl("https://x/releases/download/v1/my%20app.zip")).toBe("my app.zip");
    expect(deriveFilenameFromUrl("https://api.github.com/search/repositories?q=x")).toBe("repositories");
  });

  it("returns null when there is no usable segment", () => {
    expect(deriveFilenameFromUrl("https://x/")).toBeNull();
    expect(deriveFilenameFromUrl("not a url")).toBeNull();
  });
});

describe("isAllowed", () => {
  const rules = parseAllowed("owner=twbs;repo=boot*,owner=facebook");

  it("allows everything when there are no rules", () => {
    expect(isAllowed([], { anything: "x" })).toBe(true);
  });

  it("requires every key in at least one rule to match", () => {
    expect(isAllowed(rules, { owner: "twbs", repo: "bootstrap" })).toBe(true);
    expect(isAllowed(rules, { owner: "facebook", repo: "anything" })).toBe(true);
    expect(isAllowed(rules, { owner: "twbs", repo: "other" })).toBe(false);
    expect(isAllowed(rules, { owner: "twbs" })).toBe(false);
  });
});

describe("hasDotSegment", () => {
  it("finds '.' and '..' segments in path placeholders", () => {
    expect(hasDotSegment("http://x/{1}/{2}", { 1: "a", 2: "b/../c" })).toBe(true);
    expect(hasDotSegment("http://x/{1}", { 1: ".." })).toBe(true);
    expect(hasDotSegment("http://x/{1}", { 1: "." })).toBe(true);
    expect(hasDotSegment("http://x/{1}", { 1: "a/./b" })).toBe(true);
  });

  it("allows dots within names", () => {
    expect(hasDotSegment("http://x/{1}/{2}", { 1: "v1.2.3", 2: "...a/b..c/file.tar.gz" })).toBe(false);
  });

  it("ignores placeholders in the query string or fragment", () => {
    expect(hasDotSegment("http://x/s?q={1}", { 1: ".." })).toBe(false);
    expect(hasDotSegment("http://x/s#{1}", { 1: ".." })).toBe(false);
    expect(hasDotSegment("http://x/{1}?q={2}", { 1: "..", 2: "x" })).toBe(true);
  });
});

