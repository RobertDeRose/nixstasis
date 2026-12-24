/** @fileoverview Graph import must never overwrite another operator's profile. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { profileQuery } from "../scripts/sync-profile.mjs";

const email = "ada@example.com";
const me = { mail: email.toUpperCase(), displayName: "Ada O'Neil" };
const image = new Response(Buffer.from("/9j/AAAA", "base64"), {
	headers: { "content-type": "image/jpeg" },
});
const absent = Response.json({ error: { code: "ImageNotFound" } }, { status: 404 });

test("syncs only the requested Graph fields and clears a removed photo on refresh", async () => {
	const db = new DatabaseSync(":memory:");
	try {
		db.exec(
			readFileSync(new URL("../migrations/0011_operator_profiles.sql", import.meta.url), "utf8"),
		);
		for (const photo of [image, absent]) {
			const paths = [];
			const { sql, params } = await profileQuery(email, async (path) => {
				paths.push(path);
				return paths.length === 1 ? Response.json(me) : photo;
			});
			assert.deepEqual(paths, ["/me?$select=displayName,mail", "/me/photos/48x48/$value"]);
			db.prepare(sql).run(...params);
			const rows = db.prepare("SELECT * FROM operator_profiles").all();
			assert.equal(rows.length, 1);
			assert.deepEqual(
				{ ...rows[0] },
				{ email, display_name: me.displayName, avatar_jpeg: photo === image ? "/9j/AAAA" : null },
			);
		}
	} finally {
		db.close();
	}
});
test("stops before downloading a photo when Graph identity differs", async () => {
	let calls = 0;
	await assert.rejects(
		profileQuery("different@example.com", async () => {
			calls++;
			return Response.json(me);
		}),
		/does not match/,
	);
	assert.equal(calls, 1);
});
test("does not replace a photo on Graph or image format errors", async () => {
	for (const response of [
		new Response(null, { status: 429 }),
		Response.json({ error: { code: "Unknown" } }, { status: 404 }),
		new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
		new Response("bad", { headers: { "content-type": "image/jpeg" } }),
		new Response(Buffer.alloc(16500), { headers: { "content-type": "image/jpeg" } }),
	]) {
		await assert.rejects(
			profileQuery(email, async (path) => (path.includes("photos") ? response : Response.json(me))),
		);
	}
});
