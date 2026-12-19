import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	test: { include: ["test/**/*.test.ts"] },
	plugins: [
		cloudflareTest(async () => ({
			config: true,
			miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations("migrations") } },
		})),
	],
});
