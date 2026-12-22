import { describe, expect, it } from "vitest";
import { createLogger, DEFAULT_SENSITIVE_HEADERS, redactHeaders } from "../src/logger.js";
import { formatTextEntry } from "../src/accessLog.js";

function capture(level) {
  const lines = [];
  return { lines, logger: createLogger(level, { write: (line, lvl) => lines.push({ line, lvl }) }) };
}

describe("createLogger", () => {
  it("formats lines as [timestamp] [LEVEL] message", () => {
    const { lines, logger } = capture("INFO");
    logger.info("hello", { a: 1 });
    expect(lines[0].line).toMatch(/^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[INFO\] hello \{ a: 1 \}$/);
  });

  it("does not treat % in messages as format specifiers", () => {
    const { lines, logger } = capture("INFO");
    logger.info("GET /a%20b%s");
    expect(lines[0].line).toMatch(/\[INFO\] GET \/a%20b%s$/);
  });

  it("filters by level", () => {
    const { lines, logger } = capture("WARN");
    logger.trace("t");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(lines.map((l) => l.lvl)).toEqual(["WARN", "ERROR"]);
    expect(logger.isEnabled("ERROR")).toBe(true);
    expect(logger.isEnabled("INFO")).toBe(false);
  });

  it("is case-insensitive and falls back to INFO for unknown levels, keeping the given name", () => {
    expect(capture("debug").logger.isEnabled("DEBUG")).toBe(true);
    const { logger } = capture("bogus");
    expect(logger.isEnabled("INFO")).toBe(true);
    expect(logger.isEnabled("DEBUG")).toBe(false);
    expect(logger.levelName).toBe("BOGUS");
  });
});

describe("redactHeaders", () => {
  it("masks sensitive headers case-insensitively and leaves others alone", () => {
    const sensitive = new Set([...DEFAULT_SENSITIVE_HEADERS, "x-token"]);
    expect(redactHeaders({ Authorization: "Bearer s", cookie: "c", "x-token": "t", accept: "json" }, sensitive)).toEqual({
      Authorization: "***",
      cookie: "***",
      "x-token": "***",
      accept: "json",
    });
  });
});

describe("formatTextEntry", () => {
  it("uses '-' for missing fields and strips newlines", () => {
    expect(
      formatTextEntry({ timestamp: "T", method: "GET", path: "/a\r\nb", ip: "1.2.3.4", status: 400, durationMs: 3 }),
    ).toBe("[T] 400 GET /ab 1.2.3.4 -B 3ms cache=- service=- target=-\n");
  });
});
