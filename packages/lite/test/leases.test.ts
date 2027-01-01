import { it, expect, vi } from "vite-plus/test";
import {
	config,
	confirmation,
	signed,
	call,
	devices,
	enroll,
	api,
	admin,
	support,
	other,
	runtime,
	present,
	identifying,
	quick,
	audience,
} from "./fixtures.ts";
import { accessReady } from "../src/access.ts";
import { sweep } from "../src/leases.ts";
import { prepare } from "../src/spares.ts";
import { provision, retire } from "../src/broker.ts";

it("reserves a single lease and shows the URL only to its owner after the matching device confirms readiness", async () => {
	const { path, beat } = await enroll();
	expect((await call(path + "/open", {}, other)).status).toBe(409);
	const results = await Promise.all([
		call(path + "/open", {}, support),
		call(path + "/open", {}, support),
	]);
	expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
	expect(provision).toHaveBeenCalledTimes(1);
	expect((await devices(support))[0].session?.url).toBeNull();
	const { data } = await (
		await call(beat, present, runtime)
	).json<{ data: { remote_access_lease_id: string; cloudflare: { tunnel_secret: string } } }>();
	const lease = data.remote_access_lease_id;
	expect(await results.find((r) => r.ok)?.json()).toEqual({ data: { ok: true, lease } });
	expect(data.cloudflare.tunnel_secret).toBe(vi.mocked(provision).mock.calls[0][2]);
	expect(data).toMatchObject({
		commands: [],
		remote_access_provider: "cloudflare",
		remote_access_profile: { name: "web", version: 1 },
	});
	await call(
		beat,
		{ ...present, remote_access_lease_id: lease, connection_status: { active: true } },
		runtime,
	);
	expect((await devices(support))[0].session?.url).toBe("https://web-" + lease + ".example.com/");
	expect((await devices(admin))[0].session?.url).toBeNull();
	expect((await call(path + "/close", { lease }, other)).status).toBe(409);
	expect((await call(path + "/close", { lease }, support)).status).toBe(200);
	expect(retire).toHaveBeenCalledTimes(1);
	expect(await (await call(beat, present, runtime)).json()).toEqual({ data: { commands: [] } });
	const log = await config.DB.prepare("SELECT action FROM audit ORDER BY id").all<{
		action: string;
	}>();
	expect(log.results.map((row) => row.action)).toEqual([
		"approved",
		"requested",
		"provisioned",
		"stopped",
		"closed",
	]);
});

it("waits for the exact web path and retries Access until ready without disclosing early", async () => {
	const { id, path, beat } = await enroll();
	config.WEB_PATHS = { [id]: "/cockpit/device-configuration" };
	const start = Date.now();
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	const lease = (await devices(support))[0].session?.id;
	const report = { ...present, remote_access_lease_id: lease, connection_status: { active: true } };
	expect(accessReady).not.toHaveBeenCalled();
	vi.mocked(accessReady).mockResolvedValueOnce(false);
	expect((await call(beat, report, runtime)).status).toBe(200);
	expect((await devices(support))[0].session).toMatchObject({ state: "checking", url: null });
	expect((await devices(admin))[0].session).toMatchObject({ state: "busy", url: null });
	await call(beat, report, runtime);
	const url = "https://web-" + lease + ".example.com/cockpit/device-configuration";
	expect((await devices(support))[0].session).toMatchObject({ state: "ready", url });
	await call(beat, report, runtime);
	expect(accessReady).toHaveBeenCalledTimes(2);
	const [, checked, checkedPath] = vi.mocked(accessReady).mock.calls[1];
	expect(checked.provisioned).toBeGreaterThanOrEqual(start);
	expect(checkedPath).toBe("/cockpit/device-configuration");
	config.WEB_PATHS = {};
	expect((await devices(support))[0].session?.url).toBeNull();
	await call(beat, report, runtime);
	expect((await devices(support))[0].session?.url).toBe("https://web-" + lease + ".example.com/");
});

it("blocks invalid launch paths before provisioning", async () => {
	const { id, path } = await enroll();
	config.WEB_PATHS = { [id]: "//external.example" };
	expect((await call(path + "/open", {}, support)).status).toBe(503);
	expect(provision).not.toHaveBeenCalled();
});

it("reserves nothing while the lease prefix is invalid", async () => {
	const { path } = await enroll();
	const actual = await vi.importActual<typeof import("../src/spares.ts")>("../src/spares.ts");
	const count = () => config.DB.prepare("SELECT count(*) AS n FROM leases").first<number>("n");
	const prefix = config.LEASE_PREFIX;
	vi.mocked(prepare).mockImplementationOnce(actual.prepare);
	await devices(support);
	expect(await count()).toBe(1);

	// The prepared session must not take the device either, because cleanup would fail.
	config.LEASE_PREFIX = "Acme-";
	expect((await call(path + "/open", {}, support)).status).toBe(503);
	expect((await call(path + "/open", {}, admin)).status).toBe(503);
	const log = vi.spyOn(console, "error").mockReturnValue();
	vi.mocked(prepare).mockImplementationOnce(actual.prepare);
	await devices(admin);
	log.mockRestore();
	expect(await count()).toBe(1);

	config.LEASE_PREFIX = prefix;
	expect((await call(path + "/open", {}, admin)).status).toBe(200);
});

it("does not confirm a lease withdrawn during a login check", async () => {
	const { path, beat } = await enroll();
	await call(path + "/open", {}, support);
	const lease = (await devices(support))[0].session?.id;
	vi.mocked(accessReady).mockImplementationOnce(async () => {
		await config.DB.prepare("UPDATE leases SET phase='closing'").run();
		return true;
	});
	await call(
		beat,
		{ ...present, remote_access_lease_id: lease, connection_status: { active: true } },
		runtime,
	);
	expect((await devices(support))[0].session).toMatchObject({ state: "closing", url: null });
	expect(
		await config.DB.prepare(
			"SELECT json_extract(resources,'$.access_path') AS path FROM leases",
		).first("path"),
	).toBeNull();
});

it("reserves at least an hour and only renews a verified, matching, in-use tunnel", async () => {
	const { path, beat } = await enroll();
	const start = Date.now();
	await call(path + "/open", {}, support);
	const initial = (await devices(support))[0].session!;
	expect(initial.expires).toBeGreaterThanOrEqual(start + 65 * 60_000);
	const report = { ...present, remote_access_lease_id: initial.id };
	const used = { active: true, in_use: true };
	const expiry = Date.now() + 55 * 60_000;
	await config.DB.prepare("UPDATE leases SET expires=?").bind(expiry).run();
	// First ready heartbeat still needs Access verification.
	for (const extra of [
		{ connection_status: used },
		{ connection_status: { active: true } },
		{ connection_status: { active: false, in_use: true } },
		{ connection_status: { active: true, in_use: "true" } },
		{ connection_status: used, remote_access_lease_id: crypto.randomUUID() },
	]) {
		await call(beat, { ...report, ...extra }, runtime);
		expect((await devices(support))[0].session?.expires).toBe(expiry);
	}
	const active = { ...report, connection_status: used };
	const renewed = await (
		await call(beat, active, runtime)
	).json<{ data: { remote_access_expires_at_ms: number } }>();
	const next = renewed.data.remote_access_expires_at_ms;
	expect(next).toBeGreaterThanOrEqual(start + 65 * 60_000);
	await call(beat, active, runtime);
	expect((await devices(support))[0].session?.expires).toBe(next);
	// Model a heartbeat dispatched before expiry whose write reaches D1 too late.
	const expired = Date.now() - 100;
	await config.DB.prepare("UPDATE leases SET expires=?").bind(expired).run();
	const clock = vi.spyOn(Date, "now").mockReturnValue(expired - 100);
	try {
		expect(await (await call(beat, active, runtime)).json()).toEqual({ data: { commands: [] } });
		expect(await config.DB.prepare("SELECT expires FROM leases").first("expires")).toBe(expired);
	} finally {
		clock.mockRestore();
	}
	await config.DB.prepare("UPDATE leases SET expires=0").run();
	expect(await (await call(beat, active, runtime)).json()).toEqual({ data: { commands: [] } });
});

it("withdraws expired access before retrying incomplete cleanup", async () => {
	const { path, beat } = await enroll();
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	await config.DB.prepare("UPDATE leases SET expires=0").run();
	expect(await (await call(beat, present, runtime)).json()).toEqual({ data: { commands: [] } });
	vi.mocked(retire).mockRejectedValueOnce(new Error("temporary"));
	await sweep(config);
	expect((await devices(admin))[0].session?.state).toBe("closing");
	await config.DB.prepare("UPDATE leases SET busy_until=0").run();
	await sweep(config);
	expect((await devices(admin))[0].session).toBeNull();
});

it("recovers partial resources and never releases a tunnel on provisioning failure", async () => {
	const { path, beat } = await enroll();
	vi.mocked(provision).mockImplementationOnce(async (_env, _lease, _secret, save) => {
		await save({ tunnel_id: "partial" });
		throw new Error("failure");
	});
	expect((await call(path + "/open", {}, admin)).status).toBe(502);
	expect(vi.mocked(retire).mock.calls[0][1].resources.tunnel_id).toBe("partial");
	expect(await (await call(beat, present, runtime)).json()).toEqual({ data: { commands: [] } });
});
it("never resumes a lease after observing a scope withdrawal", async () => {
	const { path, beat } = await enroll();
	await call(path + "/open", {}, support);
	const saved = config.OPERATORS;
	config.OPERATORS = "{}";
	expect(await (await call(beat, present, runtime)).json()).toEqual({ data: { commands: [] } });
	config.OPERATORS = saved;
	expect(await (await call(beat, present, runtime)).json()).toEqual({ data: { commands: [] } });
	await sweep(config);
	expect(retire).toHaveBeenCalledOnce();
});

it("permanently closes web access on capability loss", async () => {
	const { path, beat } = await enroll();
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	for (const report of [{ capabilities: [] }, present]) {
		expect(await (await call(beat, report, runtime)).json()).toEqual({ data: { commands: [] } });
	}
	expect((await devices(support))[0].session?.state).toBe("closing");
	await sweep(config);
	expect(retire).toHaveBeenCalledOnce();
});

it.each([undefined, "null", "[]", "false", "bad JSON"])(
	"fails closed for invalid operator map %s",
	async (value) => {
		const { path, beat } = await enroll();
		await call(beat, identifying, runtime);
		expect((await call(path + "/open", {}, support)).status).toBe(200);
		expect(
			(await call(path + "/run", await confirmation(support, quick.action), support)).status,
		).toBe(200);
		Object.assign(config, { OPERATORS: value });
		expect((await call(api, undefined, admin)).status).toBe(503);
		const res = await call(beat, identifying, runtime);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ data: { commands: [] } });
		await sweep(config);
		expect(retire).toHaveBeenCalledOnce();
	},
);

it.each(["subject", "email"])(
	"requires the same %s for session disclosure and closure",
	async (changed) => {
		const { path, beat } = await enroll();
		expect((await call(path + "/open", {}, support)).status).toBe(200);
		const lease = (await devices(support))[0].session?.id;
		expect(lease).toBeTruthy();
		await call(
			beat,
			{ ...present, remote_access_lease_id: lease, connection_status: { active: true } },
			runtime,
		);
		const alias = "alias@example.com";
		config.OPERATORS = JSON.stringify({
			...JSON.parse(config.OPERATORS),
			[alias]: { scope: "lab" },
		});
		const jwt = await signed(
			changed === "email" ? alias : support,
			audience,
			changed === "subject" ? "sub-new" : "sub-" + support,
		);
		const override = { "Cf-Access-Jwt-Assertion": jwt };
		const list = await call(api, undefined, undefined, override);
		expect(await list.json()).toMatchObject({
			data: { devices: [{ session: { id: null, url: null, state: "busy" } }] },
		});
		expect((await call(path + "/close", { lease }, undefined, override)).status).toBe(409);
		expect((await call(path + "/close", { lease }, admin)).status).toBe(200);
	},
);

it.each(["store", "bad scope"])(
	"sweeps a lease after its owner's scope changes to %s",
	async (scope) => {
		const { path } = await enroll();
		expect((await call(path + "/open", {}, support)).status).toBe(200);
		await sweep(config);
		expect(retire).not.toHaveBeenCalled();
		config.OPERATORS = JSON.stringify({ [support]: { scope } });
		await sweep(config);
		expect(retire).toHaveBeenCalledOnce();
	},
);

it("removes at most two leases per sweep when operator settings become invalid", async () => {
	const { path } = await enroll();
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	for (const suffix of ["77", "88"]) {
		const id = crypto.randomUUID();
		await config.DB.prepare(
			"INSERT INTO devices(id,mac,name,status,scope,last_seen,web) VALUES(?,?,'unit','approved','lab',?,1)",
		)
			.bind(id, "10:22:33:44:55:" + suffix, Date.now())
			.run();
		expect((await call(api + "/" + id + "/open", {}, support)).status).toBe(200);
	}
	config.OPERATORS = "bad";
	await sweep(config);
	expect(retire).toHaveBeenCalledTimes(2);
	await sweep(config);
	expect(retire).toHaveBeenCalledTimes(3);
});
