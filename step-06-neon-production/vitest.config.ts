import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({ config: true }),
  ],
  test: {
    // Runs before every test file; applies D1 and Neon migrations to test databases.
    setupFiles: ["./test/vitest.setup.ts"],
  },
});
