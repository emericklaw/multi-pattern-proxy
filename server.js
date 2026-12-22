// Entry point: load configuration from the environment, build the app and listen on port 3000.
import { createApp } from "./src/app.js";
import { ConfigError, loadConfig } from "./src/config.js";
import { createLogger } from "./src/logger.js";
import { logStartup } from "./src/startup.js";

const logger = createLogger(process.env.LOG_LEVEL || "INFO");

let config;
try {
  config = loadConfig(process.env, { logger });
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  err.lines.forEach((line) => logger.error(line));
  process.exit(1);
}

const app = createApp(config, { logger });

app.listen(3000, () => logStartup(config, { logger, cache: app.locals.cache }));
