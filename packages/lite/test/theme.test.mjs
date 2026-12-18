/** @fileoverview Keep the static dashboard aligned with Full without shipping Tailwind or daisyUI. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("Lite uses Full's default day and night colors", () => {
	const full = readFileSync(new URL("../../server/assets/css/app.css", import.meta.url), "utf8");
	const lite = readFileSync(new URL("../dashboard.css", import.meta.url), "utf8");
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
	const pairs = new Map();
	for (const [, token, light, dark] of lite.matchAll(
		/(--color-[\w-]+):\s*light-dark\(\s*(#[\da-f]+),\s*(#[\da-f]+)\s*\)/gi,
	)) {
		pairs.set(token, [light, dark]);
	}
	for (const token of new Set(
		Array.from(lite.matchAll(/var\((--color-[\w-]+)/g), ([, name]) => name),
	)) {
		assert.ok(pairs.has(token), token);
		assert.deepEqual(
			pairs.get(token),
			[themes.get("light")[token], themes.get("dark")[token]],
			token,
		);
	}
});
