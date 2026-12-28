import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
	config,
	call,
	devices,
	enroll,
	api,
	admin,
	support,
	other,
	runtime,
	present,
	signed,
} from "./fixtures.ts";
import { minute } from "../src/constants.ts";
import { sweep } from "../src/leases.ts";
import { prepare } from "../src/spares.ts";
import { provision, retire } from "../src/broker.ts";

const spares = async () =>
	(
		await config.DB.prepare(
			"SELECT id,email,kind,hostname,phase,expires FROM leases WHERE device_id IS NULL ORDER BY kind",
		).all<{
			id: string;
			email: string;
			kind: string;
			hostname: string;
			phase: string;
			expires: number;
		}>()
	).results;
const actions = async () =>
	(
		await config.DB.prepare("SELECT action FROM audit ORDER BY id").all<{ action: string }>()
	).results.map((row) => row.action);

/** Approves another online device in the same scope. */
async function neighbor() {
	const id = crypto.randomUUID();
	await config.DB.prepare(
		"INSERT INTO devices(id,mac,name,status,scope,last_seen,web) VALUES(?,'10:22:33:44:55:77','unit','approved','lab',?,1)",
	)
		.bind(id, Date.now())
		.run();
	return api + "/" + id;
}

beforeEach(async () => {
	const actual = await vi.importActual<typeof import("../src/spares.ts")>("../src/spares.ts");
	vi.mocked(prepare).mockImplementation(actual.prepare);
});

it("opens a device with the session prepared for its operator and prepares the next one", async () => {
	const { path, beat } = await enroll();
	await Promise.all([devices(support), devices(support)]);
	const [spare, ...rest] = await spares();
	expect(rest).toEqual([]);
	expect(spare).toMatchObject({
		email: support,
		kind: "web",
		phase: "waiting",
		hostname: "web-" + spare.id + ".example.com",
	});
	expect(provision).toHaveBeenCalledOnce();
	const [, published, secret] = vi.mocked(provision).mock.calls[0];
	expect(published).toMatchObject({ id: spare.id, email: support, hostname: spare.hostname });

	const opened = Date.now();
	expect(await (await call(path + "/open", {}, support)).json()).toEqual({
		data: { ok: true, lease: spare.id },
	});
	expect(provision).toHaveBeenCalledOnce();
	expect(await (await call(beat, present, runtime)).json()).toMatchObject({
		data: {
			remote_access_lease_id: spare.id,
			cloudflare: { hostname: spare.hostname, tunnel_secret: secret },
		},
	});
	const session = (await devices(support))[0].session;
	expect(session).toMatchObject({ id: spare.id, state: "waiting", url: null });
	expect(session?.expires).toBeGreaterThanOrEqual(opened + 65 * minute);
	expect(session?.expires).toBeLessThan(opened + 66 * minute);
	expect((await spares()).map((next) => next.id)).not.toContain(spare.id);
	expect(await spares()).toHaveLength(1);

	expect((await call(path + "/close", { lease: spare.id }, support)).status).toBe(200);
	expect(vi.mocked(retire).mock.calls.map(([, lease]) => lease.id)).toEqual([spare.id]);
	expect(await actions()).toEqual(["approved", "requested", "stopped", "closed"]);
});

it("never gives an operator the session of someone else or of a previous identity", async () => {
	const { path } = await enroll();
	await devices(support);
	const [spare] = await spares();
	const jwt = { "Cf-Access-Jwt-Assertion": await signed(support, undefined, "sub-new") };
	const opened = await call(path + "/open", {}, undefined, jwt);
	const { data } = await opened.json<{ data: { lease: string } }>();
	expect(data.lease).not.toBe(spare.id);
	expect((await call(path + "/close", { lease: data.lease }, undefined, jwt)).status).toBe(200);
	expect((await call(path + "/open", {}, admin)).status).toBe(200);
	expect(await spares()).toEqual([spare]);
});

it("keeps the session for later if the device is busy, offline or in another scope", async () => {
	const { id, path } = await enroll();
	await devices(support);
	const before = await spares();
	expect((await call(path + "/open", {}, admin)).status).toBe(200);
	expect((await call(path + "/open", {}, support)).status).toBe(409);
	await config.DB.prepare("DELETE FROM leases WHERE device_id=?").bind(id).run();
	await config.DB.prepare("UPDATE devices SET last_seen=0").run();
	expect((await call(path + "/open", {}, support)).status).toBe(409);
	await config.DB.prepare("UPDATE devices SET last_seen=?,scope='store'").bind(Date.now()).run();
	expect((await call(path + "/open", {}, support)).status).toBe(409);
	expect(await spares()).toEqual(before);
	expect(await actions()).toEqual(["approved", "requested", "provisioned"]);
});

it("opens two devices at once although only one session is prepared", async () => {
	const paths = [(await enroll()).path, await neighbor()];
	await devices(support);
	const [spare] = await spares();
	const opened = await Promise.all(paths.map((path) => call(path + "/open", {}, support)));
	expect(opened.map((res) => res.status)).toEqual([200, 200]);
	const leases = await Promise.all(
		opened.map(async (res) => (await res.json<{ data: { lease: string } }>()).data.lease),
	);
	expect(new Set(leases).size).toBe(2);
	expect(leases).toContain(spare.id);
});

it("retires prepared sessions once they expire or their operator loses permission", async () => {
	await enroll();
	config.OPERATORS = JSON.stringify({
		...JSON.parse(config.OPERATORS),
		[support]: { scope: "lab", ssh: true },
	});
	await devices(support);
	expect((await spares()).map(({ kind, hostname }) => [kind, hostname.split("-")[0]])).toEqual([
		["ssh", "term"],
		["web", "web"],
	]);
	await devices(other);
	await sweep(config);
	expect(retire).not.toHaveBeenCalled();
	const saved = JSON.parse(config.OPERATORS);
	config.OPERATORS = JSON.stringify({ ...saved, [support]: { scope: "store" } });
	await sweep(config);
	expect((await spares()).map((spare) => [spare.email, spare.kind])).toEqual([
		[support, "web"],
		[other, "web"],
	]);
	delete saved[support];
	config.OPERATORS = JSON.stringify(saved);
	await sweep(config);
	const [last, ...rest] = await spares();
	expect([last.email, rest]).toEqual([other, []]);
	expect(last.expires).toBeGreaterThan(Date.now() + 11 * 60 * minute);
	await config.DB.prepare("UPDATE leases SET expires=0").run();
	await sweep(config);
	expect(await spares()).toEqual([]);
	expect(await actions()).toEqual(["approved"]);
});

it("leaves a session alone that a device takes during the sweep", async () => {
	const { path, beat } = await enroll();
	await Promise.all([devices(support), devices(other)]);
	const { id: spare } = (await spares()).find(({ email }) => email === support)!;
	await config.DB.prepare("UPDATE leases SET expires=1 WHERE id!=?").bind(spare).run();
	const saved = config.OPERATORS;
	config.OPERATORS = "{}";
	vi.mocked(retire).mockImplementationOnce(async () => {
		config.OPERATORS = saved;
		expect((await call(path + "/open", {}, support)).status).toBe(200);
	});
	await sweep(config);
	expect(retire).toHaveBeenCalledOnce();
	expect(await (await call(beat, present, runtime)).json()).toMatchObject({
		data: { remote_access_lease_id: spare },
	});
});

it("does not revive a session that expires while a device is opened", async () => {
	const { path } = await enroll();
	await devices(support);
	const [spare] = await spares();
	const { DB } = config;
	const expires = Date.now() + 1000;
	await DB.prepare("UPDATE leases SET expires=?").bind(expires).run();
	const claim = vi.fn(async (statements: D1PreparedStatement[]) => {
		await vi.waitUntil(() => Date.now() > expires, { timeout: 2000 });
		return DB.batch(statements);
	});
	config.DB = { prepare: (sql: string) => DB.prepare(sql), batch: claim } as unknown as D1Database;
	const opened = await call(path + "/open", {}, support);
	expect(opened.status).toBe(200);
	expect(await opened.json()).not.toMatchObject({ data: { lease: spare.id } });
	expect(claim).toHaveBeenCalled();
	expect(await spares()).toEqual([{ ...spare, expires }]);
});

/** Adds a device with a lease that the next sweep must clean up. */
async function reserved(id: string, phase = "closing", busy = 0) {
	await config.DB.batch([
		config.DB.prepare(
			"INSERT INTO devices(id,mac,name,status,scope,last_seen) VALUES(?1,?1,'unit','approved','lab',0)",
		).bind(id),
		config.DB.prepare(
			`INSERT INTO leases(id,device_id,email,subject,hostname,kind,phase,expires,busy_until,recheck)
			VALUES(?1,?1,?1,?1,?1,'web',?2,0,?3,?3>0)`,
		).bind(id, phase, busy),
	]);
}

/** Adds expired sessions without a device. */
async function expired(count: number) {
	const row = config.DB.prepare(
		"INSERT INTO leases(id,email,subject,hostname,kind,phase,expires,busy_until) VALUES(?1,?1,?1,?1,'web','waiting',0,0)",
	);
	await config.DB.batch(Array.from({ length: count }, (_, i) => row.bind("spare" + i)));
}

/** Runs the sweep once per minute and returns the leases that each run tried to clean up. */
async function sweeps(count: number) {
	const start = Date.now();
	const clock = vi.spyOn(Date, "now");
	const attempts: string[][] = [];
	for (let run = 0; run < count; run++) {
		clock.mockReturnValue(start + run * minute);
		vi.mocked(retire).mockClear();
		await sweep(config);
		attempts.push(vi.mocked(retire).mock.calls.map(([, { id }]) => id));
	}
	clock.mockRestore();
	return attempts;
}

it("retires expired sessions although the cleanup of many devices keeps failing", async () => {
	for (let i = 0; i < 6; i++) await reserved("stuck" + i);
	await expired(2);
	const log = vi.spyOn(console, "error").mockReturnValue();
	vi.mocked(retire).mockImplementation(async (_env, { id }) => {
		if (id.startsWith("stuck")) throw new Error("outage");
	});
	expect(await sweeps(5)).toEqual([
		["stuck0", "spare0"],
		["stuck1", "spare1"],
		["stuck2", "stuck3"],
		["stuck4", "stuck5"],
		["stuck0", "stuck1"],
	]);
	log.mockRestore();
});

it.each([
	["interrupted", "creating"],
	["stopped and interrupted", "closing"],
])("frees a device whose setup was %s although many sessions expired", async (_, phase) => {
	await reserved("device", phase, Date.now() - 1);
	await expired(20);
	const attempts = await sweeps(4);
	// An interrupted setup needs a second pass once the lock of the first has ended.
	expect(attempts.map(([first]) => first === "device")).toEqual([true, false, true, false]);
	expect(attempts.flat()).toHaveLength(8);
	expect(await config.DB.prepare("SELECT 1 FROM leases WHERE id='device'").first()).toBeNull();
});

it("waits for cleanup before it tries again after a failure, and still opens devices", async () => {
	const { path } = await enroll();
	const log = vi.spyOn(console, "error").mockReturnValue();
	vi.mocked(provision).mockRejectedValueOnce(new Error("limit"));
	await devices(support);
	await devices(support);
	expect(provision).toHaveBeenCalledOnce();
	expect(log).toHaveBeenCalledExactlyOnceWith("Lite spare session unavailable", "web");
	expect((await spares())[0].phase).toBe("closing");
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	await config.DB.prepare("UPDATE leases SET busy_until=0 WHERE device_id IS NULL").run();
	await sweep(config);
	expect(await spares()).toEqual([]);
	await devices(support);
	expect((await spares())[0].phase).toBe("waiting");
	log.mockRestore();
});

it.each([
	[211, ["ssh", "web"]],
	[212, ["web"]],
])("prepares only the routes that fit into a zone of %d characters", async (length, kinds) => {
	await enroll();
	config.OPERATORS = JSON.stringify({ [support]: { scope: "lab", ssh: true } });
	const prefix = ("a".repeat(63) + ".").repeat(3);
	config.TUNNEL_ZONE = prefix + "b".repeat(length - prefix.length);
	const log = vi.spyOn(console, "error");
	await devices(support);
	expect((await spares()).map(({ kind }) => kind)).toEqual(kinds);
	expect(log).not.toHaveBeenCalled();
	log.mockRestore();
});

it("stops at the limit for the whole deployment", async () => {
	await enroll();
	const row = config.DB.prepare(
		"INSERT INTO leases(id,email,subject,hostname,kind,phase,expires,busy_until) VALUES(?1,?1,?1,?1,'web','waiting',?2,0)",
	);
	await config.DB.batch(Array.from({ length: 20 }, (_, i) => row.bind("spare" + i, Date.now())));
	await devices(support);
	expect(await spares()).toHaveLength(20);
	await config.DB.prepare("DELETE FROM leases WHERE id='spare0'").run();
	await devices(support);
	expect((await spares()).map((spare) => spare.email)).toContain(support);
});
