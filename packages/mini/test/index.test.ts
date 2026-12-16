import { env } from "cloudflare:workers";
import { applyD1Migrations, reset } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { generateKeyPair, SignJWT } from "jose";
import worker from "../src/index";
import { sweep } from "../src/leases";
import { hash } from "../src/common";
import { provision, retire } from "../broker.mjs";
import identification from "../migrations/0002_identification.sql?raw";
import migration from "../migrations/0001_mini.sql?raw";

vi.mock("../broker.mjs", () => ({ provision: vi.fn(), retire: vi.fn() }));
vi.mock("jose", async (orig) => {
	const actual = await orig<typeof import("jose")>();
	return { ...actual, createRemoteJWKSet: () => async () => keys.publicKey };
});

const keys = await generateKeyPair("RS256");
const audience = "c".repeat(64);
const origin = "https://console.example.com";
const api = "/api/operator/devices";
const registration = "/api/v1/devices/register";
const admin = "enroll@example.com";
const support = "support@example.com";
const other = "elsewhere@example.com";
const token = "a".repeat(43),
	replacement = "b".repeat(43);
const payload = {
	mac_address: "10:22:33:44:55:66",
	product_name: "atom-102233445566",
	registration_token: token,
	replacement_token: replacement,
};
const runtime = "Bearer " + replacement;
const present = { capabilities: ["cloudflare-web-v1"], connection_status: { active: false } };

let config: Env;
async function signed(email: string, aud = audience) {
	return new SignJWT({ email })
		.setSubject("sub-" + email)
		.setIssuer("https://testing.cloudflareaccess.com")
		.setExpirationTime("1h")
		.setProtectedHeader({ alg: "RS256" })
		.setAudience(aud)
		.sign(keys.privateKey);
}
async function call(path: string, data?: unknown, as?: string, override?: Record<string, string>) {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		origin,
		"X-Mini-Action": "1",
	};
	if (as?.startsWith("Bearer ")) headers.authorization = as;
	else if (as) headers["Cf-Access-Jwt-Assertion"] = await signed(as);
	const req = new Request(origin + path, {
		method: data ? "POST" : "GET",
		body: JSON.stringify(data),
		headers: { ...headers, ...override },
	});
	return worker.fetch(req, config);
}
async function devices(email: string) {
	const res = await call(api, undefined, email);
	expect(res.status).toBe(200);
	return (
		await res.json<{
			data: { devices: { id: string; session: { state: string; url: string; id: string } }[] };
		}>()
	).data.devices;
}
async function enroll() {
	const res = await call(registration, payload);
	expect(res.status).toBe(201);
	const {
		data: { id },
	} = await res.json<{ data: { id: string } }>();
	const path = api + "/" + id;
	const code = (await hash(token)).slice(0, 12);
	expect(code).toBe("66d34fba71f8");
	expect((await call(path + "/approve", { code }, admin)).status).toBe(200);
	expect((await call(registration, payload)).status).toBe(201);
	const beat = "/api/v1/devices/" + id + "/heartbeat";
	expect((await call(beat, present, runtime)).status).toBe(200);
	return { id, path, beat };
}

beforeEach(async () => {
	await reset();
	config = {
		...env,
		DB: env.DB,
		ENROLL: env.ENROLL,
		ACCESS_TEAM: "testing",
		ACCESS_AUD: audience,
		OPERATORS: JSON.stringify({
			[admin]: { scope: "lab", admin: true },
			[support]: { scope: "lab" },
			[other]: { scope: "store" },
		}),
		TUNNEL_ZONE: "example.com",
		TUNNEL_SEED: "e".repeat(64),
		CF_ACCOUNT_ID: "f".repeat(32),
	};
	vi.resetAllMocks();
	vi.mocked(provision).mockImplementation(async (_env, _lease, _secret, save) => {
		await save({ tunnel_id: "example" });
		return { tunnel_id: "caeb84af-8421-4983-8464-ec43e5528d73", aud: "a".repeat(64) };
	});
	await applyD1Migrations(config.DB, [
		{
			name: "migration",
			queries: (migration + identification)
				.split(";")
				.map((x) => x.trim())
				.filter(Boolean),
		},
	]);
});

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

it("reserves a single lease and shows the URL only to its owner after the matching device confirms readiness", async () => {
	const { path, beat } = await enroll();
	expect((await call(path + "/open", {}, other)).status).toBe(409);
	const results = await Promise.all([
		call(path + "/open", {}, support),
		call(path + "/open", {}, support),
	]);
	expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
	expect(provision).toHaveBeenCalledTimes(1);
	expect((await devices(support))[0].session.url).toBeNull();
	const { data } = await (
		await call(beat, present, runtime)
	).json<{ data: { remote_access_lease_id: string; cloudflare: { tunnel_secret: string } } }>();
	const lease = data.remote_access_lease_id;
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
	expect((await devices(support))[0].session.url).toBe("https://web-" + lease + ".example.com/");
	expect((await devices(admin))[0].session.url).toBeNull();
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

it("withdraws expired access before retrying incomplete cleanup", async () => {
	const { path, beat } = await enroll();
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	await config.DB.prepare("UPDATE leases SET expires=0").run();
	expect(await (await call(beat, present, runtime)).json()).toEqual({ data: { commands: [] } });
	vi.mocked(retire).mockRejectedValueOnce(new Error("temporary"));
	await sweep(config);
	expect((await devices(admin))[0].session.state).toBe("closing");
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
it("requires proof for a pending rejection and treats a fresh enrollment as unapproved", async () => {
	await call(registration, payload);
	const { id } = (await devices(admin))[0];
	expect((await call(api + "/" + id + "/reject", {}, admin)).status).toBe(403);
	expect((await call(api + "/" + id + "/reject", { code: "66d34fba71f8" }, admin)).status).toBe(
		200,
	);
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

const identifying = {
	...present,
	capabilities: ["cloudflare-web-v1", "identify-v1"],
	label: "AP-4821",
	host: "apollo-4821.local",
};
it("provides one ten-second action, keeps the original deadline and waits for acknowledgement before reporting a flash", async () => {
	const { path, beat } = await enroll();
	expect((await call(path + "/flash", {}, admin)).status).toBe(409);
	await call(beat, identifying, runtime);
	expect((await call(path + "/flash", {}, other)).status).toBe(409);
	expect((await call(path + "/flash", {}, support)).status).toBe(200);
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
