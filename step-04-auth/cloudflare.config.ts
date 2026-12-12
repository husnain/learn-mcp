import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-08",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			NOTES: bindings.kv({
				id: "abe8347fac4b4ebd9d60877d53867f3f",
			}),
			AUTH: bindings.d1({
				id: "4ac639d7-30a9-4b57-9ab1-044fe5a0ac02",
			}),
		},
	},
});
