import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({ config: true }),
  ],
  test: {
    // Runs before every test file; applies D1 migrations to the Miniflare database.
    setupFiles: ["./test/vitest.setup.ts"],
  },
});
