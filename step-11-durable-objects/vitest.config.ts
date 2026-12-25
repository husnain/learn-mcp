import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    // remoteBindings: false — the AI binding must not reach Cloudflare during tests.
    // embed() checks TEST_EMBEDDER and uses the lexicon embedder instead.
    cloudflareTest({ config: true, remoteBindings: false }),
  ],
  test: {
    // Set TEST_EMBEDDER so embed() uses the deterministic lexicon embedder —
    // no network required, so unit tests and CI work without a Cloudflare login.
    env: { TEST_EMBEDDER: "test-lexicon-v1" },
    // Runs before every test file; applies D1 and Neon migrations to test databases.
    setupFiles: ["./test/vitest.setup.ts"],
    // Tests that make multiple direct-to-Neon round trips (beforeAll seeding +
    // tool calls via HYPERDRIVE) need more than the 5 s default.
    testTimeout: 30000,
  },
});
