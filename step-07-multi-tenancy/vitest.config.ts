import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({ config: true }),
  ],
  test: {
    // Runs before every test file; applies D1 and Neon migrations to test databases.
    setupFiles: ["./test/vitest.setup.ts"],
    // Tests that make multiple direct-to-Neon round trips (beforeAll seeding +
    // tool calls via HYPERDRIVE) need more than the 5 s default.
    testTimeout: 30000,
  },
});
