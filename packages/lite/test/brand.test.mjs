/** @fileoverview Exercise the brand build step without running a full Vite build. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brand } from "../brand.ts";

const root = join(import.meta.dirname, "..");
const page = "<title>%BRAND_NAME%</title><small>%BRAND_TAGLINE%</small>";
const render = (env) => brand(env, root).transformIndexHtml.handler(page);

test("blank settings keep the default brand", () => {
	const env = { NIXSTASIS_BRAND_NAME: " ", NIXSTASIS_BRAND_TAGLINE: "", NIXSTASIS_BRAND_DIR: "" };
	assert.equal(render(env), "<title>Nixstasis Lite</title><small></small>");
});

test("the name and tagline appear as text, not markup", () => {
	const env = { NIXSTASIS_BRAND_NAME: 'Smith & "Co" $&', NIXSTASIS_BRAND_TAGLINE: "<b>Fleet</b>" };
	assert.equal(
		render(env),
		"<title>Smith &amp; &quot;Co&quot; $&amp;</title><small>&lt;b&gt;Fleet&lt;/b&gt;</small>",
	);
});

test("a build publishes only the current brand folder", (t) => {
	const publicDir = mkdtempSync(join(tmpdir(), "lite-brand-"));
	t.after(() => rmSync(publicDir, { recursive: true }));
	brand({}, root).configResolved({ publicDir });
	writeFileSync(join(publicDir, "brand/old.png"), "");
	brand({ NIXSTASIS_BRAND_DIR: "../../examples/brand" }, root).configResolved({ publicDir });
	assert.deepEqual(
		readFileSync(join(publicDir, "brand/logo.svg")),
		readFileSync(join(root, "../../examples/brand/logo.svg")),
	);
	assert.throws(() => readFileSync(join(publicDir, "brand/old.png")));
});

test("a build refuses a brand folder inside the public folder and keeps the files", (t) => {
	const publicDir = mkdtempSync(join(tmpdir(), "lite-brand-"));
	t.after(() => rmSync(publicDir, { recursive: true }));
	// Some disks ignore case, so "Brand" can be the folder that a build replaces.
	for (const name of ["Brand", "brand", "brand/acme"]) {
		const folder = join(publicDir, name);
		cpSync(join(root, "../../examples/brand"), folder, { recursive: true });
		const plugin = brand({ NIXSTASIS_BRAND_DIR: folder }, root);
		assert.throws(() => plugin.configResolved({ publicDir }), /must be outside/);
		assert.ok(readFileSync(join(folder, "logo.svg")).length);
	}
});

test("a build names every file that is missing, unreadable or not a regular file", (t) => {
	const folder = mkdtempSync(join(tmpdir(), "lite-brand-"));
	t.after(() => rmSync(folder, { recursive: true }));
	const env = { NIXSTASIS_BRAND_DIR: folder };
	writeFileSync(join(folder, "logo.svg"), "<svg/>");
	writeFileSync(join(folder, "favicon.png"), "");
	chmodSync(join(folder, "favicon.png"), 0);
	assert.throws(() => brand(env, root), /unreadable files: favicon\.png, theme\.css$/);
	// Reading a named pipe would wait for a writer.
	execFileSync("mkfifo", [join(folder, "theme.css")]);
	assert.throws(() => brand(env, root), /unreadable files: favicon\.png, theme\.css$/);
});
