/** @fileoverview Build step that puts a deployment's name, logo, icon and colors on every page. */
import { cpSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Plugin } from "vite-plus";

const files = ["logo.svg", "favicon.png", "theme.css"];
const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/**
 * Publishes the brand folder at /brand/ and fills the %BRAND_NAME% and %BRAND_TAGLINE% placeholders.
 * @param env NIXSTASIS_BRAND_* settings. Blank values count as unset.
 * @param root Lite package folder, which relative folders start from.
 * @throws When the folder lacks a required file, so a branded site never shows a Nixstasis logo or icon.
 */
export function brand(env: Record<string, string | undefined>, root: string): Plugin {
	const text: Record<string, string> = {
		NAME: env.NIXSTASIS_BRAND_NAME?.trim() || "Nixstasis Lite",
		TAGLINE: env.NIXSTASIS_BRAND_TAGLINE?.trim() || "",
	};
	const folder = resolve(root, env.NIXSTASIS_BRAND_DIR?.trim() || "../server/priv/brand");
	const missing = files.filter(
		(file) => !statSync(join(folder, file), { throwIfNoEntry: false })?.isFile(),
	);
	if (missing.length)
		throw new Error("NIXSTASIS_BRAND_DIR (" + folder + ") is missing: " + missing.join(", "));
	return {
		name: "nixstasis-brand",
		configResolved({ publicDir }) {
			const target = join(publicDir, "brand");
			rmSync(target, { recursive: true, force: true });
			cpSync(folder, target, { recursive: true });
		},
		transformIndexHtml: {
			order: "pre",
			handler: (html) =>
				html.replace(/%BRAND_(NAME|TAGLINE)%/g, (_, key: string) =>
					text[key].replace(/[&<>"]/g, (character) => entities[character]),
				),
		},
	};
}
