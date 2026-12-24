import { expect, it } from "vite-plus/test";
import {
	api,
	admin,
	other,
	support,
	config,
	signed,
	enroll,
	call,
	registration,
	payload,
} from "./fixtures.ts";
import type { Snapshot } from "../src/operator.ts";
import { deviceListLimit } from "../src/constants.ts";

const path = "/api/operator/review";
async function review(as = support, headers?: Record<string, string>) {
	const res = await call(api, undefined, as, headers);
	expect(res.status).toBe(200);
	return (await res.json<{ data: Snapshot }>()).data.review;
}
it("persists independent device edits across sign-ins, users and scope changes", async () => {
	const { id } = await enroll();
	const { key } = await review();
	const change = { key, add: true, ids: [id] };
	expect((await call(path, change, support)).status).toBe(200);
	expect((await call(path, change, support)).status).toBe(200);
	expect(await review()).toEqual({ key, ids: [id] });
	expect((await review(admin)).ids).toEqual([]);
	const swapped = {
		"Cf-Access-Jwt-Assertion": await signed(support, undefined, "another-subject"),
	};
	expect((await review(support, swapped)).ids).toEqual([]);
	expect((await call(path, { ...change, add: false }, support, swapped)).status).toBe(409);
	const original = config.OPERATORS;
	config.OPERATORS = JSON.stringify({ [support]: { scope: "store" } });
	expect((await review()).ids).toEqual([]);
	expect((await call(path, { ...change, add: false }, support)).status).toBe(409);
	config.OPERATORS = original;
	expect((await review()).ids).toEqual([id]);
	expect((await call(path, { ...change, add: false }, support)).status).toBe(200);
	expect((await review()).ids).toEqual([]);
});

it("requires the same origin, an authorized identity, and a valid bounded edit", async () => {
	const { id } = await enroll();
	const { key } = await review();
	const change = { key, ids: [id], add: true };
	expect((await call(path, change)).status).toBe(401);
	for (const headers of [
		{ origin: "https://elsewhere.example" },
		{ "X-Lite-Action": "" },
	] as Record<string, string>[])
		expect((await call(path, change, support, headers)).status).toBe(403);
	for (const bad of [
		{ ids: [] },
		{ ids: [id, id] },
		{ ids: [null] },
		{ ids: ["no"] },
		{ add: 1 },
		{ ids: Array.from({ length: deviceListLimit + 1 }, () => crypto.randomUUID()) },
	]) {
		expect((await call(path, { ...change, ...bad }, support)).status).toBe(400);
	}
	expect((await call(path, { ...change, key: (await review(other)).key }, other)).status).toBe(409);
	expect((await call(path, { ...change, ids: [id, crypto.randomUUID()] }, support)).status).toBe(
		409,
	);
	expect((await review()).ids).toEqual([]);
});

it("allows only administrators to select pending devices and removes revoked memberships", async () => {
	const res = await call(registration, payload);
	const {
		data: { id },
	} = await res.json<{ data: { id: string } }>();
	for (const user of [support, admin]) {
		const { key } = await review(user);
		expect((await call(path, { key, ids: [id], add: true }, user)).status).toBe(
			user === admin ? 200 : 409,
		);
	}
	expect((await review(admin)).ids).toEqual([id]);
	expect(
		(await call(api + "/" + id + "/approve", { code: "66d34fba71f8", scope: "lab" }, admin)).status,
	).toBe(200);
	expect((await review(admin)).ids).toEqual([id]);
	expect((await call(api + "/" + id + "/reject", {}, admin)).status).toBe(200);
	expect(await config.DB.prepare("SELECT count(*) AS n FROM review_devices").first("n")).toBe(0);
});

it("clears only selected rows and merges Undo with additions from another browser", async () => {
	const { id } = await enroll();
	const second = crypto.randomUUID();
	await config.DB.prepare(
		"INSERT INTO devices(id,mac,name,status,scope,last_seen) VALUES (?,'11:22:33:44:55:66','second','approved','lab',0)",
	)
		.bind(second)
		.run();
	const { key } = await review();
	const edit = (add: boolean, ids: string[]) => call(path, { key, add, ids }, support);
	await edit(true, [id]);
	const firstTab = await review();
	await edit(true, [second]);
	const removed = await edit(false, firstTab.ids);
	expect((await review()).ids).toEqual([second]);
	expect(await (await edit(false, firstTab.ids)).json()).toEqual({ data: { ids: [] } });
	const { data } = await removed.json<{ data: { ids: string[] } }>();
	await edit(true, data.ids);
	expect((await review()).ids.sort()).toEqual([id, second].sort());
	await edit(false, [id, second]);
	expect((await review()).ids).toEqual([]);
});

it("bounds the saved union and clears even when a selection falls beyond the device page", async () => {
	const ids = Array.from({ length: deviceListLimit + 1 }, () => crypto.randomUUID());
	await config.DB.prepare(`INSERT INTO devices(id,mac,name,status,scope,last_seen)
 SELECT value, value, value,'approved','lab',0 FROM json_each(?)`)
		.bind(JSON.stringify(ids))
		.run();
	const { key } = await review();
	const selected = ids.sort().slice(1);
	const post = (add: boolean, ids: string[]) => call(path, { key, add, ids }, support);
	expect((await post(true, selected)).status).toBe(200);
	expect((await post(true, [ids[0]])).status).toBe(409);
	expect((await review()).ids.sort()).toEqual(selected);
	expect((await post(false, selected)).status).toBe(200);
	expect((await review()).ids).toEqual([]);
});

it("reclaims hidden pending selections on edit and stays bounded after promotion", async () => {
	const { id } = await enroll();
	const ids = Array.from({ length: deviceListLimit }, () => crypto.randomUUID());
	await config.DB.prepare(
		"INSERT INTO devices(id,mac,name,status,last_seen) SELECT value,value,'candidate','pending',0 FROM json_each(?)",
	)
		.bind(JSON.stringify(ids))
		.run();
	const { key } = await review(admin);
	const add = (ids: string[]) => call(path, { key, ids, add: true }, admin);
	expect((await add(ids)).status).toBe(200);
	const original = config.OPERATORS;
	try {
		config.OPERATORS = JSON.stringify({ [admin]: { scope: "lab" } });
		expect((await review(admin)).ids).toEqual([]);
		expect((await add([id])).status).toBe(200);
	} finally {
		config.OPERATORS = original;
	}
	expect((await review(admin)).ids).toEqual([id]);
});
