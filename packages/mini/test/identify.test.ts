import { it, expect } from "vite-plus/test";
import {
	config,
	call,
	devices,
	enroll,
	api,
	admin,
	support,
	other,
	token,
	runtime,
	identifying,
} from "./fixtures.ts";
import { hash } from "../src/common.ts";

it("provides one ten-second action, keeps the original deadline and waits for acknowledgement before reporting a flash", async () => {
	const { path, beat } = await enroll();
	expect((await call(path + "/flash", {}, admin)).status).toBe(409);
	await call(beat, identifying, runtime);
	expect((await call(path + "/flash", {}, other)).status).toBe(409);
	const started = await call(path + "/flash", {}, support);
	expect(started.status).toBe(200);
	expect((await call(path + "/flash", {}, admin)).status).toBe(409);
	expect((await devices(admin))[0]).toMatchObject({
		label: "AP-4821",
		host: "apollo-4821.local",
		identify: true,
		flash: { state: "queued" },
	});
	const response = await call(beat, identifying, runtime);
	const {
		data: { identify: grant },
	} = await response.json<{
		data: { identify: { id: string; expires_at_ms: number; stop: boolean } };
	}>();
	expect(await started.json()).toEqual({ data: { ok: true, flash: grant.id } });
	expect(grant.stop).toBe(false);
	expect(grant.expires_at_ms - Date.now()).toBeGreaterThan(9000);
	expect(grant.expires_at_ms - Date.now()).toBeLessThanOrEqual(10000);
	const report = { ...identifying, identify: { id: grant.id, state: "flashing" } };
	expect(await (await call(beat, report, runtime)).json()).toEqual({
		data: { commands: [], identify: grant },
	});
	expect((await devices(admin))[0]).toMatchObject({ flash: { state: "flashing" } });
	expect((await call(path + "/stop", { flash: crypto.randomUUID() }, support)).status).toBe(409);
	expect((await call(path + "/stop", { flash: grant.id }, support)).status).toBe(200);
	expect(await (await call(beat, report, runtime)).json()).toMatchObject({
		data: { identify: { stop: true } },
	});
	expect((await call(path + "/flash", {}, admin)).status).toBe(409);
	await call(beat, { ...identifying, identify: { id: grant.id, state: "stopped" } }, runtime);
	expect((await devices(admin))[0]).toMatchObject({ flash: null });
	expect((await call(path + "/flash", {}, admin)).status).toBe(200);
	await config.DB.prepare("UPDATE lights SET expires=0").run();
	expect(await (await call(beat, identifying, runtime)).json()).toEqual({ data: { commands: [] } });
});

it("accepts a physical press only from its own device and never extends a repeated event", async () => {
	const { id } = await enroll();
	const endpoint = "/api/v1/devices/" + id + "/button";
	const event = { event_id: crypto.randomUUID() };
	expect((await call(endpoint, event, admin)).status).toBe(401);
	expect((await call(endpoint, event, "Bearer " + token)).status).toBe(403);
	expect((await call(endpoint, event, runtime)).status).toBe(200);
	expect((await devices(support))[0]).toMatchObject({ pressedAt: expect.any(Number) });
	await config.DB.prepare("UPDATE presses SET at=?")
		.bind(Date.now() - 61000)
		.run();
	expect((await call(endpoint, event, runtime)).status).toBe(200);
	expect((await devices(admin))[0]).toMatchObject({ pressedAt: null, flash: null, session: null });
	expect(await devices(other)).toHaveLength(0);
});

it("allows only one indicator per scope and prioritizes the latest physical signal", async () => {
	const { id, path, beat } = await enroll();
	const second = crypto.randomUUID();
	const secondToken = "t".repeat(43);
	await config.DB.prepare(
		"INSERT INTO devices(id,mac,name,status,scope,runtime_hash,last_seen) VALUES(?,?,?,'approved','lab',?,?)",
	)
		.bind(second, "10:22:33:44:55:77", "second", await hash(secondToken), Date.now())
		.run();
	await call(beat, identifying, runtime);
	const endpoint = "/api/v1/devices/" + second;
	const secondAuth = "Bearer " + secondToken;
	await call(endpoint + "/heartbeat", { ...identifying, label: "AP-4824" }, secondAuth);
	expect((await devices(support)).map((d) => d.id)).toEqual([id, second]);
	await call(endpoint + "/button", { event_id: crypto.randomUUID() }, secondAuth);
	expect((await devices(support)).map((d) => d.id)).toEqual([second, id]);
	expect((await call(path + "/flash", {}, support)).status).toBe(200);
	const command = await call(beat, identifying, runtime);
	const {
		data: { identify },
	} = await command.json<{ data: { identify: { id: string } } }>();
	await call(beat, { ...identifying, identify: { id: identify.id, state: "failed" } }, runtime);
	expect((await call(api + "/" + second + "/flash", {}, support)).status).toBe(409);
	await config.DB.prepare("UPDATE lights SET expires=0").run();
	expect((await call(api + "/" + second + "/flash", {}, support)).status).toBe(200);
});
it.each([true, false])(
	"withdraws light access after a scope change (delivered %s)",
	async (delivered) => {
		const { path, beat } = await enroll();
		await call(beat, identifying, runtime);
		expect((await call(path + "/flash", {}, support)).status).toBe(200);
		if (delivered) await call(beat, identifying, runtime);
		config.OPERATORS = JSON.stringify({ [support]: { scope: "store" } });
		const res = await call(beat, identifying, runtime);
		if (delivered) expect(await res.json()).toMatchObject({ data: { identify: { stop: true } } });
		else expect(await res.json()).toEqual({ data: { commands: [] } });
	},
);

it.each([true, false])(
	"allows immediate requeue after rejection while respecting a delivered light's cutoff (delivered %s)",
	async (delivered) => {
		const { path, beat } = await enroll();
		await call(beat, identifying, runtime);
		expect((await call(path + "/flash", {}, support)).status).toBe(200);
		if (delivered) await call(beat, identifying, runtime);
		expect((await call(path + "/reject", {}, admin)).status).toBe(200);
		const second = crypto.randomUUID();
		const auth = "t".repeat(43);
		await config.DB.prepare(
			"INSERT INTO devices(id,mac,name,status,scope,runtime_hash,last_seen,identify) VALUES(?,?,?,'approved','lab',?,?,1)",
		)
			.bind(second, "10:22:33:44:55:77", "second", await hash(auth), Date.now())
			.run();
		expect((await call(api + "/" + second + "/flash", {}, support)).status).toBe(200);
		const next = async () =>
			(
				await call("/api/v1/devices/" + second + "/heartbeat", identifying, "Bearer " + auth)
			).json();
		if (delivered) {
			expect(await next()).toEqual({ data: { commands: [] } });
			await config.DB.prepare("UPDATE lights SET not_before=0").run();
		}
		expect(await next()).toMatchObject({ data: { identify: { stop: false } } });
	},
);

it("keeps a stop in force across a delayed flashing acknowledgment", async () => {
	const { path, beat } = await enroll();
	await call(beat, identifying, runtime);
	expect((await call(path + "/flash", {}, admin)).status).toBe(200);
	const res = await call(beat, identifying, runtime);
	const {
		data: { identify },
	} = await res.json<{ data: { identify: { id: string; expires_at_ms: number } } }>();
	expect((await call(path + "/stop", { flash: identify.id }, admin)).status).toBe(200);
	const late = await call(
		beat,
		{ ...identifying, identify: { id: identify.id, state: "flashing" } },
		runtime,
	);
	expect(await late.json()).toMatchObject({ data: { identify: { ...identify, stop: true } } });
	expect((await devices(support))[0].flash?.state).toBe("stopping");
});
