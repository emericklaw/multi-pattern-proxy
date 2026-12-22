// Starts the proxy for a test, in one of two modes (PROXY_TEST_MODE):
//
//   inprocess (default) - loadConfig + createApp on an ephemeral port with a temp cache dir. Fast, parallel.
//   spawn               - runs the real `node server.js` on port 3000 with /cache as the cache dir.
//                         Slow and sequential, but exercises the exact production entry point. Used to
//                         check the HTTP suite gives identical results against the real process.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const MODE = process.env.PROXY_TEST_MODE || "inprocess";

/** Make a fresh temp directory for a test. */
export function tempDir(prefix = "mpp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Write a JSON service list to a temp file and return its path. */
export function writeConfigFile(services) {
  const file = path.join(tempDir(), "services.json");
  fs.writeFileSync(file, typeof services === "string" ? services : JSON.stringify(services));
  return file;
}

/**
 * Start the proxy with the given environment variables.
 * `services` is a convenience: it is written to a temp file and passed as CONFIG_FILE.
 * `cacheDir` overrides the temp cache directory (in-process mode only).
 * Returns { url, cacheDir, logs(), stop() }.
 */
export async function startProxy({ env = {}, services, cacheDir } = {}) {
  const fullEnv = { ...env };
  if (services) fullEnv.CONFIG_FILE = writeConfigFile(services);
  return MODE === "spawn" ? startSpawned(fullEnv) : startInProcess(fullEnv, cacheDir);
}

async function startInProcess(env, cacheDirOverride) {
  const { loadConfig } = await import("../../src/config.js");
  const { createApp } = await import("../../src/app.js");
  const { createLogger } = await import("../../src/logger.js");

  const lines = [];
  const logger = createLogger(env.LOG_LEVEL || "INFO", { write: (line) => lines.push(line) });
  const config = loadConfig(env, { logger });
  const cacheDir = cacheDirOverride ?? tempDir("mpp-cache-");
  const app = createApp(config, { logger, cacheDir });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    cacheDir,
    logs: () => lines.join("\n"),
    stop: async () => {
      // Don't wait for clients' keep-alive connections to time out
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      app.locals.close();
    },
  };
}

async function startSpawned(env) {
  const cacheDir = "/cache";
  // Start every test with an empty cache, as the in-process mode does
  if (fs.existsSync(cacheDir)) {
    for (const entry of fs.readdirSync(cacheDir)) fs.rmSync(path.join(cacheDir, entry), { recursive: true, force: true });
  }

  const { child, output, ready } = runServer(env);
  const result = await ready;
  if (result.exitCode !== undefined) {
    throw new Error(`server exited with code ${result.exitCode}:\n${output()}`);
  }

  return {
    url: "http://127.0.0.1:3000",
    cacheDir,
    logs: output,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", resolve);
        child.kill("SIGTERM");
      }),
  };
}

/**
 * Run `node server.js` with exactly these environment variables (plus PATH).
 * `ready` resolves with {} once the full startup log has been printed, or with
 * { exitCode } if the process exits first (e.g. on a configuration error).
 */
export function runServer(env) {
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let out = "";
  const output = () => out;

  const ready = new Promise((resolve) => {
    const onData = (chunk) => {
      out += chunk.toString();
      // The allow-list section is always last in the startup log; give its rule lines a moment to arrive
      if (out.includes("🛡️  Allow-list")) setTimeout(() => resolve({}), 100);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => resolve({ exitCode: code }));
  });

  return { child, output, ready };
}
