import { it, expect } from "vite-plus/test";
import {
	config,
	call,
	devices,
	enroll,
	other,
	admin,
	support,
	token,
	runtime,
	identifying,
} from "./fixtures.ts";
import { hash } from "../src/common.ts";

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
	expect((await devices(admin))[0]).toMatchObject({ pressedAt: null, session: null });
	expect(await devices(other)).toHaveLength(0);
});

it("prioritizes the latest physical signal independently of the local registry", async () => {
	const { id, beat } = await enroll();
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
});
