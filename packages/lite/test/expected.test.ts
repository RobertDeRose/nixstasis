import { expect, it, vi } from "vite-plus/test";
import {
	admin,
	api,
	call,
	config,
	devices,
	enroll,
	other,
	payload,
	present,
	registration,
	replacement,
	runtime,
	support,
} from "./fixtures.ts";
import { expectedLimit } from "../src/constants.ts";
import type { Expected } from "../src/operator.ts";

const path = "/api/operator/expected";
const key = "correct-horse-battery-staple";
const mac = payload.mac_address;
const keyed = { ...payload, enrollment_key: key };
const rival = {
	...payload,
	registration_token: "y".repeat(43),
	replacement_token: "z".repeat(43),
};

async function expected(as = admin) {
	const res = await call(path, undefined, as);
	expect(res.status).toBe(200);
	return (await res.json<{ data: Expected }>()).data.devices.map((d) => d.mac);
}
const add = (input: object = {}, as = admin) =>
	call(path, { scope: "lab", add: true, macs: [mac], key, ...input }, as);
const audits = async () =>
	(
		await config.DB.prepare("SELECT actor,action FROM audit ORDER BY id").all<{
			actor: string;
			action: string;
		}>()
	).results;

it("approves a listed MAC with the matching key once and lets it poll", async () => {
	expect((await add({ macs: [mac.toUpperCase()] })).status).toBe(200);
	expect(await expected()).toEqual([mac]);
	const res = await call(registration, keyed);
	expect(res.status).toBe(201);
	const { data } = await res.json<{ data: { id: string } }>();
	expect(data).toMatchObject({ approval_status: "approved", api_token: replacement });
	expect(await devices(support)).toMatchObject([{ pending: false, online: false, lastSeen: 0 }]);
	expect((await call(`/api/v1/devices/${data.id}/heartbeat`, present, runtime)).status).toBe(200);
	expect(await expected()).toEqual([]);
	expect(await devices(support)).toMatchObject([{ id: data.id, pending: false, keyed: false }]);
	expect(await audits()).toEqual([{ actor: "sub-" + admin, action: "preapproved" }]);
	// A lost response is recoverable, but the used entry admits nobody else.
	expect((await call(registration, keyed)).status).toBe(201);
	expect((await call(registration, { ...rival, enrollment_key: key })).status).toBe(403);
});

it("leaves a listed MAC pending without the matching key", async () => {
	await add();
	for (const enrollment_key of ["a-different-enrollment-key", undefined]) {
		const res = await call(registration, { ...payload, enrollment_key });
		expect(await res.json()).toMatchObject({ data: { approval_status: "pending" } });
		expect(await devices(admin)).toMatchObject([{ pending: true, keyed: !!enrollment_key }]);
	}
	expect(await expected()).toEqual([mac]);
	// Each retry replaces or clears the key, so correcting it completes the enrollment.
	expect(await (await call(registration, keyed)).json()).toMatchObject({
		data: { approval_status: "approved" },
	});
});

it("admits the expected device when another enrollment already holds its MAC", async () => {
	expect((await call(registration, rival)).status).toBe(201);
	expect((await call(registration, keyed)).status).toBe(403);
	await add();
	expect(await (await call(registration, keyed)).json()).toMatchObject({
		data: { approval_status: "approved" },
	});
	expect((await call(registration, rival)).status).toBe(403);
	expect(await devices(admin)).toHaveLength(1);
	expect((await audits()).map((row) => row.action)).toEqual(["rejected", "preapproved"]);
});

it.each(["registration_token", "replacement_token"])(
	"keeps the pending device when a request changes only its %s",
	async (field) => {
		await call(registration, payload);
		const [before] = await devices(admin);
		await add();
		const partial = { ...keyed, [field]: "x".repeat(43) };
		expect((await call(registration, partial)).status).toBe(403);
		expect(await devices(admin)).toMatchObject([{ id: before.id, pending: true }]);
		expect(await expected()).toEqual([mac]);
		expect(await audits()).toEqual([]);
		expect(await (await call(registration, keyed)).json()).toMatchObject({
			data: { id: before.id, approval_status: "approved" },
		});
	},
);

it("never replaces an approved device or accepts its revoked credentials", async () => {
	const { path: device, beat } = await enroll();
	await add();
	expect((await call(registration, { ...rival, enrollment_key: key })).status).toBe(403);
	expect((await call(beat, present, runtime)).status).toBe(200);
	expect(await expected()).toEqual([mac]);
	expect((await call(device + "/reject", {}, admin)).status).toBe(200);
	expect((await call(registration, keyed)).status).toBe(403);
	expect(await expected()).toEqual([mac]);
	expect((await call(registration, { ...rival, enrollment_key: key })).status).toBe(201);
	expect(await expected()).toEqual([]);
});

it("approves or rejects a pending device by its key or pairing code", async () => {
	const code = "66d34fba71f8";
	for (const [action, proof] of [
		["approve", key],
		["approve", code],
		["reject", key],
	]) {
		await config.DB.exec("DELETE FROM audit; DELETE FROM devices;");
		await call(registration, keyed);
		const decide = `${api}/${(await devices(admin))[0].id}/${action}`;
		for (const wrong of ["", "a-different-enrollment-key", "000000000000", undefined])
			expect((await call(decide, { code: wrong, scope: "lab" }, admin)).status).toBe(403);
		expect((await call(decide, { code: proof, scope: "lab" }, admin)).status).toBe(200);
	}
	await config.DB.exec("DELETE FROM audit; DELETE FROM devices;");
	await call(registration, payload);
	const { id } = (await devices(admin))[0];
	expect((await call(`${api}/${id}/approve`, { code: key, scope: "lab" }, admin)).status).toBe(403);
});

it("keeps the pending device when a rejected enrollment for its MAC retries", async () => {
	await call(registration, keyed);
	const { id } = (await devices(admin))[0];
	const reject = `${api}/${id}/reject`;
	expect((await call(reject, { code: key, scope: "lab" }, admin)).status).toBe(200);
	expect((await call(registration, rival)).status).toBe(201);
	await add();
	expect((await call(registration, keyed)).status).toBe(403);
	expect(await devices(admin)).toMatchObject([{ pending: true }]);
	expect(await expected()).toEqual([mac]);
	expect((await audits()).map((row) => row.action)).toEqual(["rejected"]);
});

it("uses up only the entry that approved the device when registration repeats", async () => {
	await call(registration, keyed);
	// The first response was lost after approval but before the credential exchange.
	await config.DB.exec("UPDATE devices SET status='approved',scope='store'");
	await add();
	expect((await call(registration, keyed)).status).toBe(201);
	expect(await expected()).toEqual([mac]);
	expect(await audits()).toEqual([]);
});

it("leaves the decision to the next retry when its entry is replaced during registration", async () => {
	config.OPERATORS = JSON.stringify({
		[admin]: { scope: "lab", admin: true },
		[other]: { scope: "store", admin: true },
	});
	await add();
	await add({ scope: "store" }, other);
	await config.DB.exec(
		"UPDATE expected_devices SET created_at=CASE scope WHEN 'lab' THEN 1 ELSE 2 END",
	);
	const batch = config.DB.batch.bind(config.DB);
	const spy = vi.spyOn(config.DB, "batch").mockImplementationOnce(async (statements) => {
		// Registration already read the lab entry. Listing the device again makes store's the oldest.
		expect((await add()).status).toBe(200);
		return batch(statements);
	});
	expect(await (await call(registration, keyed)).json()).toMatchObject({
		data: { approval_status: "pending" },
	});
	spy.mockRestore();
	expect(await expected()).toEqual([mac]);
	expect(await expected(other)).toEqual([mac]);
	expect(await (await call(registration, keyed)).json()).toMatchObject({
		data: { approval_status: "approved" },
	});
	expect(await expected()).toEqual([mac]);
	expect(await expected(other)).toEqual([]);
	expect(await audits()).toEqual([{ actor: "sub-" + other, action: "preapproved" }]);
});

it("credits the administrator whose entry approved the device", async () => {
	config.OPERATORS = JSON.stringify({
		[admin]: { scope: "lab", admin: true },
		[other]: { scope: "lab", admin: true },
	});
	// Both administrators list the device in the same millisecond.
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
	const batch = config.DB.batch.bind(config.DB);
	const spy = vi.spyOn(config.DB, "batch").mockImplementationOnce(async (statements) => {
		expect((await add({}, other)).status).toBe(200);
		return batch(statements);
	});
	await add();
	await call(registration, keyed);
	await call(registration, keyed);
	spy.mockRestore();
	clock.mockRestore();
	expect(await audits()).toEqual([{ actor: "sub-" + other, action: "preapproved" }]);
});

it("uses up the entry when an administrator approves the device by hand", async () => {
	await call(registration, payload);
	await add({ macs: [mac, "10:22:33:44:55:77"] });
	const approve = `${api}/${(await devices(admin))[0].id}/approve`;
	expect((await call(approve, { code: "000000000000", scope: "lab" }, admin)).status).toBe(403);
	expect(await expected()).toHaveLength(2);
	expect((await call(approve, { code: "66d34fba71f8", scope: "lab" }, admin)).status).toBe(200);
	expect(await expected()).toEqual(["10:22:33:44:55:77"]);
});

it("restricts the list to administrators of the scope and validates edits", async () => {
	expect((await call(path, undefined, support)).status).toBe(403);
	expect((await add({}, support)).status).toBe(403);
	expect((await add({ scope: "store" })).status).toBe(409);
	for (const input of [
		{ macs: [] },
		{ macs: ["10:22:33:44:55"] },
		{ macs: "10:22:33:44:55:66" },
		{ add: "yes" },
		{ key: undefined },
		{ key: "too-short" },
		{ key: "has spaces in the middle" },
	])
		expect((await add(input)).status).toBe(400);
	expect((await call(registration, { ...payload, enrollment_key: "short" })).status).toBe(400);
	const many = Array.from(
		{ length: expectedLimit },
		(_, i) => "02:00:00:00:00:" + i.toString(16).padStart(2, "0"),
	);
	expect((await add({ macs: many })).status).toBe(200);
	expect((await add()).status).toBe(409);
	expect((await add({ macs: many.slice(0, 2) })).status).toBe(200);
	expect((await add({ add: false, macs: many.slice(1) })).status).toBe(200);
	expect(await expected()).toEqual(many.slice(0, 1));
	config.OPERATORS = JSON.stringify({
		[admin]: { scope: "lab", admin: true },
		[other]: { scope: "store", admin: true },
	});
	expect(await expected(other)).toEqual([]);
	expect((await add({ scope: "store", add: false, macs: many }, other)).status).toBe(200);
	expect(await expected()).toEqual(many.slice(0, 1));
});

it("stores neither the key nor a plain digest of it", async () => {
	await add();
	await call(registration, { ...rival, mac_address: "10:22:33:44:55:77", enrollment_key: key });
	const rows = JSON.stringify([
		(await config.DB.prepare("SELECT * FROM devices").all()).results,
		(await config.DB.prepare("SELECT * FROM expected_devices").all()).results,
		await devices(admin),
	]);
	expect(rows).not.toContain(key);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	expect(rows).not.toContain(new Uint8Array(digest).toHex());
});
