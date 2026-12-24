import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflare()],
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
});
