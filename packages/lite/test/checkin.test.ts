import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	admin,
	call,
	config,
	confirmation,
	devices,
	enroll,
	identifying,
	quick,
	runtime,
	support,
} from "./fixtures.ts";
import { day, minute } from "../src/constants.ts";

const uplink = { ip: "172.20.30.15", interface: "eth0" };
const report = { ...identifying, uplink };
const address = { "CF-Connecting-IP": "203.0.113.25" };

/** Runs a device through check-ins at chosen times and reports which ones reached the table. */
async function setup(first: object = report) {
	const { id, path, beat } = await enroll();
	// D1 checks delivery deadlines against its own clock, so never run behind it. Keep clear of
	// midnight UTC, when the daily address digest changes.
	let now = Date.now();
	if (day - (now % day) < 10 * minute) now += 10 * minute;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
	const send = async (data: object, headers = address, token = runtime) => {
		const res = await call(beat, data, token, headers);
		const seen = await config.DB.prepare("SELECT last_seen FROM devices").first("last_seen");
		return { status: res.status, wrote: seen === now, res };
	};
	const after = (ms: number) => {
		now += ms;
	};
	expect((await send(first)).wrote).toBe(true);
	after(1000);
	return { id, path, send, after, clock };
}

afterEach(() => vi.restoreAllMocks());

/** Counts rows that D1 bills for the check-ins made by the callback. */
async function rowsWritten(run: () => Promise<unknown>) {
	const db = config.DB;
	const originals = new WeakMap<object, D1PreparedStatement>();
	let rows = 0;
	const count = <T>(result: D1Result<T>) => {
		rows += result.meta.rows_written;
		return result;
	};
	const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
		const metered = {
			bind: (...values: unknown[]) => wrap(statement.bind(...values)),
			run: async () => count(await statement.run()),
			all: async () => count(await statement.all()),
			first: async () => count(await statement.all()).results[0] ?? null,
		} as unknown as D1PreparedStatement;
		originals.set(metered, statement);
		return metered;
	};
	config.DB = {
		prepare: (query: string) => wrap(db.prepare(query)),
		batch: async (list: D1PreparedStatement[]) =>
			(await db.batch(list.map((item) => originals.get(item)!))).map(count),
	} as unknown as D1Database;
	try {
		await run();
	} finally {
		config.DB = db;
	}
	return rows;
}

it("writes nothing for an unchanged report until last_seen is two minutes old", async () => {
	const { send, after } = await setup();
	expect(
		await rowsWritten(async () => {
			for (let i = 0; i < 5; i++) expect((await send(report)).status).toBe(200);
		}),
	).toBe(0);
	expect((await send(report)).wrote).toBe(false);
	after(2 * minute);
	expect(await rowsWritten(() => send(report))).toBe(1);
	// The refresh seals the uplink again with the new time.
	expect((await devices(support))[0]).toMatchObject({ uplink, online: true });
});

it("authenticates a check-in that writes nothing", async () => {
	const { path, send } = await setup();
	expect(await send(report)).toMatchObject({ status: 200, wrote: false });
	expect((await send(report, address, "Bearer " + "z".repeat(43))).status).toBe(403);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect((await send(report)).status).toBe(403);
});

const key = (byte: number) => {
	const raw = new Uint8Array(51);
	raw.set([0, 0, 0, 11, ...new TextEncoder().encode("ssh-ed25519"), 0, 0, 0, 32]);
	raw.fill(byte, 19);
	return "ssh-ed25519 " + raw.toBase64();
};
const terminal = {
	...report,
	capabilities: [...report.capabilities, "cloudflare-ssh-v1", "browser-ssh-v1"],
	ssh_host_key: key(1),
	terminal_key: key(2),
};

it.each([
	["label", report, { ...report, label: "AP-1" }],
	["host", report, { ...report, host: "new.local" }],
	["missing label", report, { ...report, label: undefined }],
	["web capability", report, { ...report, capabilities: ["actions-v1"] }],
	["actions", report, { ...report, actions: { ...report.actions, revision: "R".repeat(26) } }],
	["withdrawn actions", report, { ...report, actions: undefined }],
	[
		"name support",
		report,
		{ ...report, capabilities: [...report.capabilities, "display-name-v1"] },
	],
	["fault", report, { ...report, connection_status: { active: false, error: "stopped" } }],
	["host key", terminal, { ...terminal, ssh_host_key: key(3) }],
	["terminal key", terminal, { ...terminal, terminal_key: key(3) }],
	["interface", report, { ...report, uplink: { ...uplink, interface: "wlan0" } }],
	["uplink address", report, { ...report, uplink: { ...uplink, ip: "172.20.30.16" } }],
	["missing uplink", report, { ...report, uplink: undefined }],
	["icon", report, { ...report, icon_png: "" }],
])("writes a changed %s at once and then settles", async (_name, before, changed) => {
	const { send, after } = await setup(before);
	expect((await send(before)).wrote).toBe(false);
	expect(await send(changed)).toMatchObject({ status: 200, wrote: true });
	after(1000);
	const { icon_png: _, ...settled } = changed as typeof changed & { icon_png?: string };
	expect((await send(settled)).wrote).toBe(false);
});

it("writes a changed public address at once and the daily digest once", async () => {
	const { send, after, clock } = await setup();
	const moved = { "CF-Connecting-IP": "198.51.100.8" };
	expect((await send(report, moved)).wrote).toBe(true);
	after(1000);
	expect((await send(report, moved)).wrote).toBe(false);
	// Cross midnight UTC within the refresh interval.
	const midnight = (Math.floor(clock() / day) + 1) * day;
	after(midnight - minute - clock());
	expect((await send(report, moved)).wrote).toBe(true);
	after(minute + 1000);
	expect((await send(report, moved)).wrote).toBe(true);
	after(1000);
	expect((await send(report, moved)).wrote).toBe(false);
});

it("writes every check-in while the device has a lease", async () => {
	const { path, send, after } = await setup();
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	const lease = (await devices(support))[0].session?.id;
	// The first report after the reservation has not received the grant yet.
	expect((await send(report)).wrote).toBe(true);
	const active = { ...report, remote_access_lease_id: lease, connection_status: { active: true } };
	for (let i = 0; i < 3; i++) {
		after(10_000);
		expect((await send(active)).wrote).toBe(true);
	}
	expect((await devices(support))[0].session?.state).toBe("ready");
	expect((await call(path + "/close", { lease }, support)).status).toBe(200);
	after(1000);
	// Clears the finished lease from the device row, then settles.
	expect((await send(report)).wrote).toBe(true);
	after(1000);
	expect((await send(report)).wrote).toBe(false);
});

it("delivers a rename and an action on check-ins that write no report", async () => {
	const named = { ...report, capabilities: [...report.capabilities, "display-name-v1"] };
	const { path, send, after } = await setup(named);
	const { nameRevision } = (await devices(admin))[0];
	const edit = { name: "West", previous: "", nameRevision };
	expect((await call(path + "/rename", edit, admin)).status).toBe(200);
	const renamed = await send(named);
	const { data } = await renamed.res.json<{ data: { rename: { revision: string } } }>();
	expect(renamed.wrote).toBe(false);
	expect(data.rename).toMatchObject({ name: "West" });
	const name_result = { revision: data.rename.revision, success: true };
	expect((await send({ ...named, name_result })).wrote).toBe(true);
	expect((await devices(admin))[0].nameSync).toBe("applied");
	after(1000);
	const selection = await confirmation(support, quick.action);
	expect((await call(path + "/run", selection, support)).status).toBe(200);
	const delivered = await send(named);
	expect(delivered.wrote).toBe(false);
	expect(await delivered.res.json()).toMatchObject({ data: { action: quick } });
	// Dispatch cleared the stored catalog, so the next offer is a change.
	expect((await send(named)).wrote).toBe(true);
});
