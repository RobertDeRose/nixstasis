/** @fileoverview Keep the static dashboard aligned with Full without shipping Tailwind or daisyUI. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("Lite uses Full's default day and night colors", () => {
	const full = readFileSync(new URL("../../server/assets/css/app.css", import.meta.url), "utf8");
	const lite = ["theme.css", "dashboard.css", "terminal/terminal.css"]
		.map((path) => readFileSync(new URL("../" + path, import.meta.url), "utf8"))
		.join("\n");
	const themes = new Map();
	for (const [, block] of full.matchAll(/@plugin\s+"[^"]*daisyui-theme"\s*\{([^}]+)\}/g)) {
		const name = block.match(/name:\s*"([^"]+)"/)?.[1];
		themes.set(
			name,
			Object.fromEntries(
				Array.from(block.matchAll(/(--color-[\w-]+):\s*(#[\da-f]+)/gi), ([, token, value]) => [
					token,
					value,
				]),
			),
		);
	}
	const declarations = Array.from(lite.matchAll(/(--color-[\w-]+)\s*:\s*([^;}]+)/gi));
	for (const token of new Set(
		Array.from(lite.matchAll(/var\(\s*(--color-[\w-]+)/g), ([, name]) => name),
	)) {
		const values = declarations.filter(([, name]) => name === token);
		assert.equal(values.length, 1, token);
		const pair = values[0][2].trim().match(/^light-dark\(\s*(#[\da-f]+),\s*(#[\da-f]+)\s*\)$/i);
		assert.deepEqual(
			pair?.slice(1),
			[themes.get("light")[token], themes.get("dark")[token]],
			token,
		);
	}
});
