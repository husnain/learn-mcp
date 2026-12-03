import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    // Runs the tests inside the Workers runtime (workerd), using this Worker's wrangler config.
    cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } }),
  ],
});
