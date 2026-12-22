import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.js"],
    // Spawned servers share port 3000, so in spawn mode test files must not run in parallel
    fileParallelism: process.env.PROXY_TEST_MODE !== "spawn",
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
