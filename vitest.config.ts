import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		isolate: true,
		setupFiles: ["test/setup.ts"],
		unstubEnvs: true,
		unstubGlobals: true,
	},
});
