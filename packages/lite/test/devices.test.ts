import { hash } from "../src/common.ts";
import { deviceListLimit } from "../src/constants.ts";
import type { Snapshot } from "../src/operator.ts";
import { it, expect, vi } from "vite-plus/test";
import {
	config,
	signed,
	call,
	devices,
	enroll,
	api,
	registration,
	admin,
	support,
	other,
	token,
	replacement,
	payload,
	runtime,
	present,
} from "./fixtures.ts";

it("requires a signed portal token, permission, pairing and same-origin approval", async () => {
	expect((await call(api)).status).toBe(401);
	expect(
		(
			await call(api, undefined, undefined, {
				"Cf-Access-Jwt-Assertion": await signed(admin, "wrong"),
			})
		).status,
	).toBe(401);
	expect((await call(api, undefined, "unknown@example.com")).status).toBe(403);
	expect((await call(registration, payload)).status).toBe(201);
	const id = (await devices(admin))[0].id;
	expect(await devices(support)).toHaveLength(0);
	const approve = api + "/" + id + "/approve";
	expect((await call(approve, {}, support)).status).toBe(403);
	expect((await call(approve, {}, admin, { origin: "https://wrong.example.com" })).status).toBe(
		403,
	);
	expect((await call(approve, { code: "invalid" }, admin)).status).toBe(403);
	expect((await call("/api/v1/devices/" + id + "/heartbeat", present, runtime)).status).toBe(403);
	expect((await call(registration, { ...payload, replacement_token: "x".repeat(43) })).status).toBe(
		403,
	);
});

it("keeps an approved device offline until its first heartbeat", async () => {
	await call(registration, payload);
	const [{ id, online }] = await devices(admin);
	expect(online).toBe(true);
	const code = (await hash(token)).slice(0, 12);
	expect((await call(`${api}/${id}/approve`, { code, scope: "lab" }, admin)).status).toBe(200);
	const waiting = [{ pending: false, online: false, lastSeen: 0 }];
	expect(await devices(admin)).toMatchObject(waiting);
	// Collecting the runtime token is not a check-in.
	expect((await call(registration, payload)).status).toBe(201);
	expect(await devices(admin)).toMatchObject(waiting);
	expect((await call(`/api/v1/devices/${id}/heartbeat`, present, runtime)).status).toBe(200);
	const [device] = await devices(admin);
	expect(device.online).toBe(true);
	expect(device.lastSeen).toBeGreaterThan(0);
});

it("binds the runtime token once, survives retries, never exposes secrets and rejects withdrawn devices", async () => {
	const { path, beat } = await enroll();
	const retry = await call(registration, payload);
	expect(await retry.json()).toMatchObject({ data: { api_token: replacement } });
	expect((await call(registration, { ...payload, replacement_token: "x".repeat(43) })).status).toBe(
		403,
	);
	expect((await call(beat, present, "Bearer " + token)).status).toBe(403);
	expect(await devices(other)).toHaveLength(0);
	expect(JSON.stringify(await devices(admin))).not.toContain(replacement);
	expect(
		JSON.stringify((await config.DB.prepare("SELECT * FROM devices").all()).results),
	).not.toContain(replacement);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect((await call(beat, present, runtime)).status).toBe(403);
	expect((await call(registration, payload)).status).toBe(403);
});

it("never converts a stale rejection into revocation after another administrator approves", async () => {
	const { path, beat } = await enroll();
	const reject = path + "/reject";
	expect((await call(reject, { code: "66d34fba71f8", scope: "lab" }, admin)).status).toBe(409);
	expect((await call(beat, present, runtime)).status).toBe(200);
});

it("binds the pairing decision to the displayed scope", async () => {
	await call(registration, payload);
	const { id } = (await devices(admin))[0];
	const code = "66d34fba71f8";
	for (const action of ["approve", "reject"]) {
		const path = api + "/" + id + "/" + action;
		expect((await call(path, { code }, admin)).status).toBe(409);
		expect((await call(path, { code, scope: "previous" }, admin)).status).toBe(409);
	}
	expect((await devices(admin))[0].pending).toBe(true);
});

it("requires proof for a pending rejection and treats a fresh enrollment as unapproved", async () => {
	await call(registration, payload);
	const { id } = (await devices(admin))[0];
	expect((await call(api + "/" + id + "/reject", {}, admin)).status).toBe(403);
	expect(
		(await call(api + "/" + id + "/reject", { code: "66d34fba71f8", scope: "lab" }, admin)).status,
	).toBe(200);
	expect((await call(registration, payload)).status).toBe(403);
	const fresh = await call(registration, {
		...payload,
		registration_token: "y".repeat(43),
		replacement_token: "z".repeat(43),
	});
	expect(fresh.status).toBe(201);
	expect((await devices(admin))[0].id).not.toBe(id);
	expect(await devices(support)).toHaveLength(0);
});

it("refuses runtime credential rotation through registration", async () => {
	const { beat } = await enroll();
	const next = "x".repeat(43);
	const rotate = await call(registration, {
		...payload,
		registration_token: replacement,
		replacement_token: next,
	});
	expect(rotate.status).toBe(403);
	expect((await call(beat, present, runtime)).status).toBe(200);
	expect((await call(beat, present, "Bearer " + next)).status).toBe(403);
	expect((await call(registration, payload)).status).toBe(201);
});

it("limits registration, pairing and physical button events with separate keys", async () => {
	const { path, id } = await enroll();
	const {
		data: { id: pending },
	} = await (
		await call(registration, {
			...payload,
			mac_address: "10:22:33:44:55:77",
			registration_token: "c".repeat(43),
			replacement_token: "d".repeat(43),
		})
	).json<{ data: { id: string } }>();
	const limit = vi.fn(async (_request: { key: string }) => ({ success: false }));
	config.ENROLL = { limit };
	expect((await call(registration, payload)).status).toBe(429);
	expect((await call(api + "/" + pending + "/approve", { code: "invalid" }, admin)).status).toBe(
		429,
	);
	expect(
		(await call("/api/v1/devices/" + id + "/button", { event_id: crypto.randomUUID() }, runtime))
			.status,
	).toBe(429);
	expect(new Set(limit.mock.calls.map(([request]) => request.key)).size).toBe(3);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
});

async function seedApprovedDevices(count: number) {
	await config.DB.prepare(`WITH RECURSIVE ids(i) AS (
  VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
  INSERT INTO devices(id,mac,name,status,scope,last_seen)
  SELECT printf('id-%d',i),printf('mac-%d',i),'unit','approved','lab',? FROM ids`)
		.bind(count, Date.now())
		.run();
}

it("flags a truncated operator snapshot only when another device exists", async () => {
	await seedApprovedDevices(deviceListLimit + 1);
	const list = async () =>
		(await (await call(api, undefined, support)).json<{ data: Snapshot }>()).data;
	const truncated = await list();
	expect(truncated.devices).toHaveLength(deviceListLimit);
	expect(truncated.limited).toBe(true);
	await config.DB.prepare("DELETE FROM devices WHERE id='id-1'").run();
	const full = await list();
	expect(full.devices).toHaveLength(deviceListLimit);
	expect(full.limited).toBe(false);
});

it("prioritizes an exact pending MAC before the cap only for administrators", async () => {
	await seedApprovedDevices(deviceListLimit);
	const mac = "aa:bb:cc:dd:ee:ff";
	await call(registration, { ...payload, product_name: "zzz", mac_address: mac });
	expect((await devices(admin)).some((d) => d.pending)).toBe(false);
	const query = api + "?pendingMac=" + encodeURIComponent(mac.toUpperCase());
	const lookup = async (email: string) =>
		(await (await call(query, undefined, email)).json<{ data: Snapshot }>()).data;
	expect((await lookup(support)).devices.some((d) => d.pending)).toBe(false);
	const result = await lookup(admin);
	expect(result.limited).toBe(true);
	expect(result.devices).toHaveLength(deviceListLimit);
	const candidate = result.devices[0];
	expect(candidate).toMatchObject({ mac, pending: true });
	expect(
		(
			await call(
				api + "/" + candidate.id + "/approve",
				{ code: "66d34fba71f8", scope: "lab" },
				admin,
			)
		).status,
	).toBe(200);
	expect((await lookup(other)).devices).toEqual([]);
});

it("persists a scoped name across check-ins and resets to the latest reported label", async () => {
	const { path, beat, id } = await enroll();
	const rename = path + "/rename";
	const name = "R&D – West entrance";
	expect((await call(rename, { name: "  " + name + " ", previous: "" }, support)).status).toBe(200);
	await call(beat, { ...present, label: "AP-1234", host: "board.local" }, runtime);
	expect((await devices(support))[0]).toMatchObject({
		displayName: name,
		label: "AP-1234",
		name: payload.product_name,
		host: "board.local",
	});
	expect(await devices(other)).toHaveLength(0);
	expect((await call(rename, { name: "Lost update", previous: "" }, admin)).status).toBe(409);
	expect((await devices(admin))[0].displayName).toBe(name);
	expect(
		await config.DB.prepare(
			"SELECT actor, action FROM audit WHERE action='renamed' AND device_id=?",
		)
			.bind(id)
			.all(),
	).toMatchObject({ results: [{ actor: "sub-" + support, action: "renamed" }] });
	expect((await call(rename, { name: "", previous: name }, support)).status).toBe(200);
	expect((await devices(support))[0]).toMatchObject({ displayName: null, label: "AP-1234" });
});

it("allows renames only for approved devices in the operator scope", async () => {
	const request = { name: "Checkout", previous: "" };
	await call(registration, payload);
	const id = (await devices(admin))[0].id;
	const path = api + "/" + id;
	for (const actor of [admin, support])
		expect((await call(path + "/rename", request, actor)).status).toBe(409);
	await call(path + "/approve", { scope: "lab", code: "66d34fba71f8" }, admin);
	config.OPERATORS = JSON.stringify({
		...JSON.parse(config.OPERATORS),
		[other]: { scope: "store", admin: true },
	});
	expect((await call(path + "/rename", request, "unknown@example.com")).status).toBe(403);
	expect((await call(path + "/rename", request, other)).status).toBe(409);
	expect(
		(await call(path + "/rename", request, admin, { origin: "https://other.example.test" })).status,
	).toBe(403);
	expect((await devices(admin))[0].displayName).toBeNull();
	expect(
		await config.DB.prepare("SELECT count(*) n FROM audit WHERE action='renamed'").first("n"),
	).toBe(0);
});

it("rejects malformed, empty-looking and multiline display names", async () => {
	const { path } = await enroll();
	for (const name of [null, 42, "   ", "\u200b", "hidden\u202eRTL", "A\nB", "X".repeat(65)]) {
		expect((await call(path + "/rename", { name, previous: "" }, admin)).status).toBe(400);
	}
	expect((await call(path + "/rename", { name: "Front" }, admin)).status).toBe(400);
	expect((await devices(admin))[0].displayName).toBeNull();
});
