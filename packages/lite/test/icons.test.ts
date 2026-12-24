import { it, expect } from "vite-plus/test";
import {
	config,
	call,
	devices,
	enroll,
	admin,
	support,
	other,
	token,
	runtime,
	present,
} from "./fixtures.ts";

// A 128 by 128 transparent PNG with a synthetic device, encoded by Go's image/png.
const icon =
	"iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAAAB40lEQVR4nOzdsQ3CQBAEQINcA/RFJyDIIIIMBJ3QFzQB0UkEBJbt/+B+zskXMNpgtZKXnWv6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEgMoI/HXLc63j/xdvPf+7JbxFsCSIDJCaAJ1ARqAjWBmkBNoCZQE6gJ1ARqAjWBmkBNoCZQEzi6CRzy7Q+beLqfu12f8ZQAEqBOAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUAFA38rv0SSABJAAfxJAE6gJ1ARqAjWBmkBNoCZQE6gJ1ARqAjWBmkBNoCawaBNY83udt/EcdevTI54SQALkSwCrYKtgq2CrYKtgq2CrYKtgq2CrYKtgq2CrYKtgq2CrYKtgq2CrYKvgQqvgml/2Ll8CSIBJCQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQHoAnQSQABKg4QQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIoC+GrAGYABAIDqDfEUoSbpAAAAAElFTkSuQmCC";

// A second, fully transparent Go PNG distinguishes the two retrieval paths.
const dark =
	"iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAAABXElEQVR4nOzSQREAAAwCoN36h/ZhDCEDf0wTQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQQQQAABBBBAAAEEEEAAAQRogGjAWYABAEieAQFb2aYXAAAAAElFTkSuQmCC";

it("publishes, protects and withdraws the dark override together with its default", async () => {
	const { path, beat } = await enroll();
	const pair = { ...present, icon_png: icon, dark_icon_png: dark };
	const report = (data: unknown) => call(beat, data, runtime);
	await report(pair);
	await report(present);
	const item = (await devices(support))[0];
	expect(item.darkIconHash).toMatch(/^[a-f0-9]{64}$/);
	expect(item.darkIconHash).not.toBe(item.iconHash);
	const url = path + "/icon/" + item.darkIconHash;
	expect((await call(url, undefined, other)).status).toBe(404);
	const read = () => call(url, undefined, support);
	expect(new Uint8Array(await (await read()).arrayBuffer())).toEqual(Uint8Array.fromBase64(dark));
	expect((await call(beat, { ...present, icon_png: "" }, "Bearer " + token)).status).toBe(403);
	await report({ ...pair, icon_png: dark, dark_icon_png: "bad" });
	expect((await devices(admin))[0]).toMatchObject({
		iconHash: item.iconHash,
		darkIconHash: item.darkIconHash,
	});
	await report({ ...present, icon_png: icon });
	expect((await read()).status).toBe(404);
	expect((await devices(admin))[0]).toMatchObject({ iconHash: item.iconHash, darkIconHash: null });
	await report(pair);
	expect((await read()).status).toBe(200);
	await report({ ...present, icon_png: "" });
	expect((await read()).status).toBe(404);
	await report(pair);
	await call(path + "/reject", {}, admin);
	expect((await read()).status).toBe(404);
});

it("allows paired image reports over 32 KiB only on bounded heartbeats", async () => {
	const { path, beat } = await enroll();
	const large = { ...present, icon_png: icon, dark_icon_png: dark, padding: " ".repeat(32768) };
	expect((await call(beat, large, runtime)).status).toBe(200);
	expect((await call(path + "/rename", large, admin)).status).toBe(413);
	expect((await call(beat, { ...large, padding: " ".repeat(65536) }, runtime)).status).toBe(413);
});

it("delivers only the current device icon to authorized operators and keeps it across polls", async () => {
	const { path, beat } = await enroll();
	const upload = { ...present, icon_png: icon };
	expect((await call(beat, upload, "Bearer " + token)).status).toBe(403);
	expect((await devices(admin))[0].iconHash).toBeNull();
	for (const report of [upload, upload, present])
		expect((await call(beat, report, runtime)).status).toBe(200);
	const item = (await devices(support))[0];
	const bytes = Uint8Array.fromBase64(icon);
	expect(item.iconHash).toBe(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex());
	expect(JSON.stringify(item)).not.toContain(icon);
	const route = path + "/icon/" + item.iconHash;
	expect((await call(route)).status).toBe(401);
	expect((await call(route, undefined, other)).status).toBe(404);
	expect((await call(path + "/icon/" + "a".repeat(64), undefined, admin)).status).toBe(404);
	const res = await call(route, undefined, support);
	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toBe("image/png");
	expect(res.headers.get("cache-control")).toContain("no-store");
	expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
	expect((await call(beat, { ...present, icon_png: "" }, "Bearer " + token)).status).toBe(403);
	expect((await call(route, undefined, admin)).status).toBe(200);
	expect((await call(beat, { ...present, icon_png: "" }, runtime)).status).toBe(200);
	expect((await devices(admin))[0].iconHash).toBeNull();
	expect((await call(route, undefined, admin)).status).toBe(404);
	await call(beat, upload, runtime);
	await call(path + "/reject", {}, admin);
	expect((await call(route, undefined, admin)).status).toBe(404);
	expect(await config.DB.prepare("SELECT count(*) FROM device_icons").first("count(*)")).toBe(0);
});

it("ignores non-PNG, oversized, wrong-size, animated and malformed icons without failing the heartbeat", async () => {
	const { beat } = await enroll();
	const data = atob(icon);
	const patch = (at: number, replacement: string) =>
		btoa(data.slice(0, at) + replacement + data.slice(at + replacement.length));
	for (const icon_png of [
		null,
		12,
		"x!x",
		"A".repeat(22000),
		btoa("<svg/>"),
		patch(19, "x"),
		patch(37, "acTL"),
		btoa(data + "extra"),
		btoa(data.slice(0, 34)),
	]) {
		expect((await call(beat, { ...present, icon_png }, runtime)).status).toBe(200);
		expect((await devices(admin))[0].iconHash).toBeNull();
	}
});
