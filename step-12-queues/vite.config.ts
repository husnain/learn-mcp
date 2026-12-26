import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // zod exports two separate entry points: "zod" → ./index.js and "zod/v4" → ./v4/index.js.
    // When both land in the same bundle, ZodLazy from one copy is not instanceof the other,
    // causing "ZodLazy is not a constructor" at Worker startup.
    // This alias collapses both to the same file.
    alias: { "zod/v4": "zod" },
  },
});
