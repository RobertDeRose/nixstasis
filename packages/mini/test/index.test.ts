import { env } from "cloudflare:workers";
import { applyD1Migrations, reset } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { generateKeyPair, SignJWT } from "jose";
import worker from "../src/index";
import { sweep } from "../src/leases";
import { body, hash } from "../src/common";
import { provision, retire } from "../src/broker";
import identification from "../migrations/0002_identification.sql?raw";
import sshMigration from "../migrations/0003_ssh.sql?raw";
import migration from "../migrations/0001_mini.sql?raw";

vi.mock("../src/broker", () => ({ provision: vi.fn(), retire: vi.fn() }));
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
			data: {
				devices: {
					id: string;
					ssh: { fingerprint: string } | null;
					session: { state: string; url: string; id: string };
				}[];
			};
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
			queries: (migration + identification + sshMigration)
				.split(/;(?!\s*END;)/)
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
// Real SSH wire layout, deterministic public bytes and no corresponding private keys.
const edKey = (byte: number) =>
	"ssh-ed25519 " + btoa("\0\0\0\x0bssh-ed25519\0\0\0\x20" + String.fromCharCode(byte).repeat(32));
const host = edKey(1);
const ephemeral = edKey(2);
const sshReport = {
	...present,
	capabilities: [...present.capabilities, "cloudflare-ssh-v1"],
	ssh_host_key: host,
};
const sshOperator = "tech@example.com";

async function sshFixture() {
	const unit = await enroll();
	config.OPERATORS = JSON.stringify({
		...JSON.parse(config.OPERATORS),
		[sshOperator]: { scope: "lab", ssh: true },
	});
	expect((await call(unit.beat, sshReport, runtime)).status).toBe(200);
	const fingerprint = (await devices(admin))[0].ssh?.fingerprint;
	return { ...unit, fingerprint };
}

it("separates host approval from SSH permission and validates exact public key encodings", async () => {
	const { path, beat, fingerprint } = await sshFixture();
	expect(fingerprint).toBe("SHA256:RXm/ruZ0eTzRXKwi1AQEDynB0VgHQ2ac9KPSFdf/YnA");
	const open = (publicKey: unknown, user = sshOperator) => call(path + "/ssh", { publicKey }, user);
	expect((await open(ephemeral)).status).toBe(409);
	expect((await call(path + "/pin-ssh", { fingerprint }, sshOperator)).status).toBe(403);
	expect((await call(path + "/pin-ssh", { fingerprint: "SHA256:incorrect" }, admin)).status).toBe(
		409,
	);
	expect((await call(path + "/pin-ssh", { fingerprint }, admin)).status).toBe(200);
	expect((await open(ephemeral, admin)).status).toBe(403);
	expect((await open(ephemeral, support)).status).toBe(403);
	expect((await open(host)).status).toBe(409);
	for (const key of [
		undefined,
		"ssh-rsa AAAA",
		ephemeral + "\n",
		ephemeral + " " + host,
		ephemeral.slice(0, 37) + "Z" + ephemeral.slice(38),
		{ key: ephemeral },
	]) {
		expect((await open(key)).status).toBe(400);
	}
	await call(beat, { ...sshReport, ssh_host_key: "bad" }, runtime);
	expect((await devices(admin))[0].ssh).toBeNull();
	expect((await open(ephemeral)).status).toBe(409);
	expect(provision).not.toHaveBeenCalled();
});

it("waits for the exact SSH key and lease acknowledgment and discloses the connection to the owner only", async () => {
	const { path, beat, fingerprint } = await sshFixture();
	await call(path + "/pin-ssh", { fingerprint }, admin);
	expect((await call(path + "/ssh", { publicKey: ephemeral }, sshOperator)).status).toBe(200);
	expect((await call(path + "/open", {}, support)).status).toBe(409);
	const session = async (user = sshOperator) => (await devices(user))[0].session;
	const lease = (await session()).id;
	const hostname = "ssh-" + lease + ".example.com";
	expect(vi.mocked(provision).mock.calls[0][1]).toMatchObject({ email: sshOperator, hostname });
	const grant = await (await call(beat, sshReport, runtime)).json();
	expect(grant).toMatchObject({
		data: {
			commands: [],
			remote_access_profile: { name: "ssh", version: 1 },
			ssh_authorize: {
				session_ref: lease,
				target_user: "nixstasis-support",
				public_key: ephemeral,
				host_public_key: host,
			},
			cloudflare: { hostname },
		},
	});
	const report = {
		...sshReport,
		remote_access_lease_id: lease,
		connection_status: { active: true },
	};
	for (const extra of [
		{},
		{ ssh_authorized_key: edKey(3) },
		{ ssh_authorized_key: ephemeral, remote_access_lease_id: crypto.randomUUID() },
	]) {
		await call(beat, { ...report, ...extra }, runtime);
		expect(await session()).toMatchObject({
			kind: "ssh",
			state: "waiting",
			url: null,
			sshConnection: null,
		});
	}
	await call(beat, { ...report, ssh_authorized_key: ephemeral }, runtime);
	expect(await session()).toMatchObject({
		kind: "ssh",
		state: "ready",
		url: null,
		sshConnection: hostname + " " + host + " SHA256:baqJQcVDEweKmw1OiZxGooCG2MGxYtwsQQzzOstxmiA",
	});
	expect(await session(admin)).toMatchObject({ state: "busy", url: null, sshConnection: null });
	expect((await call(path + "/close", { lease }, support)).status).toBe(409);
	expect((await call(path + "/close", { lease }, sshOperator)).status).toBe(200);
	expect(await (await call(beat, report, runtime)).json()).toEqual({ data: { commands: [] } });
	expect(retire).toHaveBeenCalledOnce();
});

it.each(["rotated", "disabled", "withdrawn", "swept", "expired"])(
	"cancels SSH when %s and does not resume stale access",
	async (reason) => {
		const { path, beat, fingerprint } = await sshFixture();
		await call(path + "/pin-ssh", { fingerprint }, admin);
		await call(path + "/ssh", { publicKey: ephemeral }, sshOperator);
		const saved = config.OPERATORS;
		if (reason === "withdrawn" || reason === "swept")
			config.OPERATORS = JSON.stringify({
				...JSON.parse(saved),
				[sshOperator]: { scope: "lab", ssh: false },
			});
		if (reason === "expired") await config.DB.prepare("UPDATE leases SET expires=0").run();
		if (reason === "swept") await sweep(config);
		const report =
			reason === "disabled"
				? present
				: reason === "rotated"
					? { ...sshReport, ssh_host_key: edKey(3) }
					: sshReport;
		expect(await (await call(beat, report, runtime)).json()).toEqual({ data: { commands: [] } });
		if (reason === "rotated") {
			const info = (await devices(admin))[0].ssh;
			expect(info).toMatchObject({ changed: true, pinned: false });
			expect(
				(await call(path + "/pin-ssh", { fingerprint: info?.fingerprint }, admin)).status,
			).toBe(409);
		}
		config.OPERATORS = saved;
		expect(await (await call(beat, sshReport, runtime)).json()).toEqual({ data: { commands: [] } });
		await sweep(config);
		expect(retire).toHaveBeenCalledOnce();
		expect((await devices(sshOperator))[0].session).toBeNull();
	},
);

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

it.each(["waiting", "closing"])(
	"rejects a device with a %s SSH lease and active light",
	async (phase) => {
		const { id, path, beat, fingerprint } = await sshFixture();
		const report = { ...sshReport, capabilities: [...sshReport.capabilities, "identify-v1"] };
		await call(beat, report, runtime);
		expect((await call(path + "/pin-ssh", { fingerprint }, admin)).status).toBe(200);
		expect((await call(path + "/ssh", { publicKey: ephemeral }, sshOperator)).status).toBe(200);
		expect((await call(path + "/flash", {}, support)).status).toBe(200);
		const active = await call(beat, report, runtime);
		expect(await active.json()).toMatchObject({
			data: { identify: { stop: false }, remote_access_profile: { name: "ssh" } },
		});
		if (phase === "closing") await config.DB.prepare("UPDATE leases SET phase='closing'").run();
		expect((await call(path + "/reject", {}, admin)).status).toBe(200);
		expect(
			await config.DB.prepare("SELECT status,ssh_host,ssh_pin,active_id FROM devices WHERE id=?")
				.bind(id)
				.first(),
		).toEqual({ status: "rejected", ssh_host: null, ssh_pin: null, active_id: null });
		expect(await config.DB.prepare("SELECT state FROM lights").first("state")).toBe("off");
		expect(await config.DB.prepare("SELECT id FROM leases").first()).toBeNull();
		expect(retire).toHaveBeenCalledOnce();
		expect((await call(beat, report, runtime)).status).toBe(403);
	},
);

it("permanently closes web access on capability loss", async () => {
	const { path, beat } = await enroll();
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	for (const report of [{ capabilities: [] }, present]) {
		expect(await (await call(beat, report, runtime)).json()).toEqual({ data: { commands: [] } });
	}
	expect((await devices(support))[0].session.state).toBe("closing");
	await sweep(config);
	expect(retire).toHaveBeenCalledOnce();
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

it.each([undefined, "null", "[]", "false", "bad JSON"])(
	"fails closed for invalid operator map %s",
	async (value) => {
		const { path, beat } = await enroll();
		await call(beat, identifying, runtime);
		expect((await call(path + "/open", {}, support)).status).toBe(200);
		expect((await call(path + "/flash", {}, support)).status).toBe(200);
		config = { ...config, OPERATORS: value } as Env;
		expect((await call(api, undefined, admin)).status).toBe(503);
		const res = await call(beat, identifying, runtime);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ data: { commands: [] } });
		await sweep(config);
		expect(retire).toHaveBeenCalledOnce();
	},
);

it("accepts mixed-case JSON and returns safe API errors for invalid bodies", async () => {
	const request = (content: string, type = "application/json") =>
		new Request(origin + registration, {
			method: "POST",
			headers: { "content-type": type },
			body: content,
		});
	expect(await body(request("{}", "Application/JSON; charset=utf-8"))).toEqual({});
	for (const [req, status] of [
		[request("{}", "text/plain"), 415],
		[request("x".repeat(32769)), 413],
		[request("["), 400],
		[request("null"), 400],
		[request("[]"), 400],
	] as const) {
		const res = await worker.fetch(req, config);
		expect(res.status).toBe(status);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("cache-control")).toBe("no-store");
	}
});
it("cancels an oversized streamed body and releases its reader", async () => {
	const cancel = vi.fn();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(32769));
		},
		cancel,
	});
	const req = new Request(origin + registration, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: stream,
	});
	await expect(body(req)).rejects.toMatchObject({ status: 413 });
	expect(cancel).toHaveBeenCalledOnce();
	expect(req.body?.locked).toBe(false);
});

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
