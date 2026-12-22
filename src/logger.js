// Levelled console logger: "[<ISO timestamp>] [LEVEL] message ..."
import util from "node:util";

export const LOG_LEVELS = { TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4 };

// Headers whose values must never appear in logs (client credentials, cache API key)
export const DEFAULT_SENSITIVE_HEADERS = ["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key"];

const CONSOLE_METHOD = { TRACE: "log", DEBUG: "log", INFO: "log", WARN: "warn", ERROR: "error" };

/**
 * @param {string} levelName  TRACE | DEBUG | INFO | WARN | ERROR (case-insensitive; unknown values act as INFO)
 * @param {{ write?: (line: string, level: string) => void }} [options]  custom sink (tests); defaults to the console
 */
export function createLogger(levelName = "INFO", { write } = {}) {
  const name = String(levelName).toUpperCase();
  const threshold = LOG_LEVELS[name] ?? LOG_LEVELS.INFO;
  const sink = write ?? ((line, level) => console[CONSOLE_METHOD[level]](line));

  const isEnabled = (level) => threshold <= LOG_LEVELS[level];
  const logAt = (level) => (...args) => {
    if (!isEnabled(level)) return;
    sink(util.format(`[${new Date().toISOString()}] [${level}]`, ...args), level);
  };

  return {
    /** The configured level name as given (upper-cased), shown in the startup log. */
    levelName: name,
    isEnabled,
    trace: logAt("TRACE"),
    debug: logAt("DEBUG"),
    info: logAt("INFO"),
    warn: logAt("WARN"),
    error: logAt("ERROR"),
  };
}

/** Copy of `headers` with the values of sensitive headers replaced by "***". */
export function redactHeaders(headers, sensitive) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = sensitive.has(name.toLowerCase()) ? "***" : value;
  }
  return out;
}
