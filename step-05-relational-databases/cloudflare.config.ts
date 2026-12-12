import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-08",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			AUTH: bindings.d1({
				id: "0fa1b8be-d3f8-45b8-ad7d-8a69b48d66d8",
			}),
		},
	},
});
