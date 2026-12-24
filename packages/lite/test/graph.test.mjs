/** @fileoverview Verify account isolation and Graph photo fallback without a Microsoft session. */
import assert from "node:assert/strict";
import test from "node:test";
import { readPhoto } from "../dashboard/graph.js";
import { graphPhoto } from "./avatars.js";

const tenantId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const identity = { tenantId, accessToken: "simulated" };
const email = "operator@example.com";
const me = "https://graph.microsoft.com/v1.0/me";
const account = { mail: email.toUpperCase(), displayName: "Alex Smith" };

test("only downloads the matching signed-in operator's own photo", async (t) => {
	const get = t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(init.headers.Authorization, "Bearer simulated");
		assert.equal(init.credentials, "omit");
		assert.equal(init.redirect, "error");
		assert.equal(init.cache, "no-store");
		if (url === me + "?$select=mail,userPrincipalName,displayName") return Response.json(account);
		assert.equal(url, me + "/photos/48x48/$value");
		return new Response(Buffer.from(graphPhoto, "base64"), {
			headers: { "content-type": "image/jpeg" },
		});
	});
	assert.equal(await readPhoto("another", email, identity), null);
	assert.equal(get.mock.callCount(), 0);
	assert.equal(await readPhoto(tenantId, "other@example.com", identity), null);
	assert.equal(get.mock.callCount(), 1);
	assert.deepEqual(await readPhoto(tenantId, email, identity), {
		name: "Alex Smith",
		jpeg: graphPhoto,
	});
	assert.equal(get.mock.callCount(), 3);
});

test("profile stays usable when a guest lacks a photo or the image is invalid", async (t) => {
	const responses = [
		new Response(null, { status: 404 }),
		new Response(null, { status: 403 }),
		new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
		new Response("bad", { headers: { "content-type": "image/jpeg" } }),
		new Response(Buffer.alloc(13000), { headers: { "content-type": "image/jpeg" } }),
	];
	t.mock.method(globalThis, "fetch", async (url) =>
		url.includes("photos") ? responses.shift() : Response.json(account),
	);
	for (let i = 0; i < 5; i++)
		assert.deepEqual(await readPhoto(tenantId, email, identity), { name: "Alex Smith" });
});
