/** @fileoverview Build step that puts a deployment's name, logo, icon and colors on every page. */
import { cpSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Plugin } from "vite-plus";

const files = ["logo.svg", "favicon.png", "theme.css"];
const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/**
 * Publishes the brand folder at /brand/ and fills the %BRAND_NAME% and %BRAND_TAGLINE% placeholders.
 * @param env NIXSTASIS_BRAND_* settings. Blank values count as unset.
 * @param root Lite package folder, which relative folders start from.
 * @throws When a required file is missing or unreadable, so a branded site never lacks its logo, icon or colors.
 *   The build throws when the folder is inside the public folder, where the build replaces brand/.
 */
export function brand(env: Record<string, string | undefined>, root: string): Plugin {
	const text: Record<string, string> = {
		NAME: env.NIXSTASIS_BRAND_NAME?.trim() || "Nixstasis Lite",
		TAGLINE: env.NIXSTASIS_BRAND_TAGLINE?.trim() || "",
	};
	const folder = resolve(root, env.NIXSTASIS_BRAND_DIR?.trim() || "../server/priv/brand");
	const unreadable = files.filter((file) => {
		const path = join(folder, file);
		try {
			// Reading a named pipe would wait for a writer.
			if (!statSync(path).isFile()) return true;
			readFileSync(path);
		} catch {
			return true;
		}
	});
	if (unreadable.length)
		throw new Error(
			"NIXSTASIS_BRAND_DIR (" +
				folder +
				") has missing or unreadable files: " +
				unreadable.join(", "),
		);
	return {
		name: "nixstasis-brand",
		configResolved({ publicDir }) {
			// The native version also returns each name as the disk stores it, so letter case cannot hide a match.
			const source = realpathSync.native(folder);
			const output = realpathSync.native(publicDir);
			if ((source + sep).startsWith(output + sep))
				throw new Error("NIXSTASIS_BRAND_DIR (" + folder + ") must be outside " + output);
			const target = join(output, "brand");
			rmSync(target, { recursive: true, force: true });
			cpSync(source, target, { recursive: true });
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
