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
