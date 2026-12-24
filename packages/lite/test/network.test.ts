import { it, expect, vi } from "vite-plus/test";
import {
	config,
	call,
	devices,
	enroll,
	other,
	admin,
	support,
	runtime,
	present,
	api,
} from "./fixtures.ts";
import { pruneIdentification } from "../src/identify.ts";
import { onlineWindow } from "../src/constants.ts";
import type { Snapshot } from "../src/operator.ts";

const ip = "203.0.113.25";
const header = (value: string) => ({ "CF-Connecting-IP": value });

async function listed(address: string) {
	const res = await call(api, undefined, support, header(address));
	return (await res.json<{ data: Snapshot }>()).data.devices[0];
}

const uplink = { ip: "172.20.30.15", interface: "eth0" };

it("keeps the authenticated interface distinct from the public match and scoped to operators", async () => {
	const { beat } = await enroll();
	await call(beat, { ...present, uplink }, runtime, header(ip));
	expect(await listed(ip)).toMatchObject({ uplink, sharedIp: true });
	const remote = await listed("198.51.100.8");
	expect(remote).toMatchObject({ uplink, sharedIp: false });
	expect(JSON.stringify(remote)).not.toContain(ip);
	expect(await devices(other)).toHaveLength(0);
	const stored = await config.DB.prepare("SELECT network FROM devices").first<string>("network");
	expect(stored).toBeTruthy();
	for (const value of [ip, uplink.ip, uplink.interface]) expect(stored).not.toContain(value);
	await call(beat, present, "Bearer " + "z".repeat(43), header("198.51.100.8"));
	expect(await listed(ip)).toMatchObject({ uplink, sharedIp: true });
	await call(
		beat,
		{ ...present, uplink: { ip: "2001:0db8::2", interface: "wan+1" } },
		runtime,
		header("2001:0db8:0:0:0:0:0:1"),
	);
	expect(await listed("2001:db8::1")).toMatchObject({
		uplink: { ip: "2001:db8::2", interface: "wan+1" },
		sharedIp: true,
	});
});

it("shows a bare IP when no label is known and clears it on a legacy heartbeat", async () => {
	const { beat } = await enroll();
	await call(beat, { ...present, uplink: { ip: uplink.ip } }, runtime, header("bad"));
	expect((await listed(ip)).uplink).toEqual({ ip: uplink.ip });
	await call(beat, present, runtime, header(ip));
	expect(await listed(ip)).toMatchObject({ uplink: null, sharedIp: true });
	for (const value of [
		null,
		"lo",
		{ ip: "127.0.0.1" },
		{ ip: "::1" },
		{ ip: "fe80::1" },
		{ ip: "192.0.2.1:443" },
		{ ip: "test.local" },
		{ ...uplink, interface: "bad\nname" },
		{ ...uplink, interface: "x".repeat(16) },
	]) {
		await call(beat, { ...present, uplink: value }, runtime, header(ip));
		expect((await listed(ip)).uplink).toBeNull();
	}
});

it("does not substitute the operator's IP, a forwarded list, or a stored digest", async () => {
	const { beat } = await enroll();
	for (const value of ["", "bad", "1.2.3.4, 5.6.7.8", "192.0.2.1:443"]) {
		await call(beat, present, runtime, { ...header(value), "X-Forwarded-For": ip });
		expect(await listed(ip)).toMatchObject({ uplink: null, sharedIp: false });
	}
	for (const value of ["a".repeat(64), "broken.record"]) {
		await config.DB.prepare("UPDATE devices SET network=?").bind(value).run();
		expect(await listed(ip)).toMatchObject({ uplink: null, sharedIp: false });
	}
});

it("hides offline addresses immediately and clears them on the next sweep", async () => {
	const { beat } = await enroll();
	await call(beat, { ...present, uplink }, runtime, header(ip));
	await pruneIdentification(config);
	expect((await devices(admin))[0].uplink).toEqual(uplink);
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + onlineWindow + 1);
	try {
		expect(await listed(ip)).toMatchObject({ uplink: null, sharedIp: false, online: false });
		await pruneIdentification(config);
		expect(await config.DB.prepare("SELECT network FROM devices").first("network")).toBeNull();
	} finally {
		clock.mockRestore();
	}
});
