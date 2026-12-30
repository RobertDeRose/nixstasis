import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, loadEnv } from "vite-plus";
import { brand } from "./brand.ts";

const root = import.meta.dirname;

export default defineConfig(({ mode }) => ({
	plugins: [brand(loadEnv(mode, root, "NIXSTASIS_BRAND_"), root), cloudflare()],
	environments: {
		client: {
			build: {
				rolldownOptions: {
					input: ["index.html", "terminal/index.html", "connect/index.html", "photo/index.html"],
				},
			},
		},
	},
	fmt: { useTabs: true },
	lint: {
		options: { typeAware: true, typeCheck: true },
	},
}));
