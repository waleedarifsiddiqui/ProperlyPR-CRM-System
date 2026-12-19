import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Unit and integration tests. End-to-end tests live in tests/e2e and run with
// Playwright (`npm run test:e2e`), not Vitest.
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/unit/**/*.test.tsx"],
    environment: "node",
    // Each test file runs in its own process with its own in-memory database
    // (see tests/helpers/db.ts). Starting PGlite takes a moment.
    hookTimeout: 60_000,
    testTimeout: 30_000,
  },
});
