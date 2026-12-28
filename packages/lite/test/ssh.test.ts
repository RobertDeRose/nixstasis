import { it, expect, vi } from "vite-plus/test";
import {
	config,
	confirmation,
	call,
	devices,
	enroll,
	admin,
	support,
	runtime,
	present,
	identifying,
	quick,
} from "./fixtures.ts";
import { accessReady } from "../src/access.ts";
import { sweep } from "../src/leases.ts";
import { provision, retire } from "../src/broker.ts";
import { prepare } from "../src/spares.ts";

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
	const lease = (await session())?.id;
	if (!lease) throw new Error("Missing SSH lease");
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
	expect(accessReady).not.toHaveBeenCalled();
	vi.mocked(accessReady).mockResolvedValueOnce(false);
	await call(beat, { ...report, ssh_authorized_key: ephemeral }, runtime);
	expect(await session()).toMatchObject({ state: "checking", sshConnection: null, url: null });
	expect(vi.mocked(accessReady).mock.calls[0][2]).toBe("/");
	await call(beat, { ...report, ssh_authorized_key: ephemeral }, runtime);
	expect(await session()).toMatchObject({
		kind: "ssh",
		state: "ready",
		url: null,
		sshConnection: { hostname, hostKey: host },
	});
	expect(await session(admin)).toMatchObject({ state: "busy", url: null, sshConnection: null });
	const now = Date.now();
	expect((await session())?.expires).toBeGreaterThan(now + 60 * 60_000);
	const due = now + 30 * 60_000;
	await config.DB.prepare("UPDATE leases SET expires=?").bind(due).run();
	const inUse = { ...report, connection_status: { active: true, in_use: true } };
	await call(beat, { ...inUse, ssh_authorized_key: edKey(3) }, runtime);
	expect((await session())?.expires).toBe(due);
	await call(beat, { ...inUse, ssh_authorized_key: ephemeral }, runtime);
	expect((await session())?.expires).toBeGreaterThanOrEqual(now + 65 * 60_000);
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

it.each(["waiting", "closing"])(
	"rejects a device with a %s SSH lease and outstanding action",
	async (phase) => {
		const { id, path, beat, fingerprint } = await sshFixture();
		const report = {
			...sshReport,
			actions: identifying.actions,
			capabilities: [...sshReport.capabilities, "actions-v1"],
		};
		await call(beat, report, runtime);
		expect((await call(path + "/pin-ssh", { fingerprint }, admin)).status).toBe(200);
		expect((await call(path + "/ssh", { publicKey: ephemeral }, sshOperator)).status).toBe(200);
		expect(
			(await call(path + "/run", await confirmation(support, quick.action), support)).status,
		).toBe(200);
		const active = await call(beat, report, runtime);
		expect(await active.json()).toMatchObject({
			data: { action: quick, remote_access_profile: { name: "ssh" } },
		});
		if (phase === "closing") await config.DB.prepare("UPDATE leases SET phase='closing'").run();
		expect((await call(path + "/reject", {}, admin)).status).toBe(200);
		expect(
			await config.DB.prepare("SELECT status,ssh_host,ssh_pin,active_id FROM devices WHERE id=?")
				.bind(id)
				.first(),
		).toEqual({ status: "rejected", ssh_host: null, ssh_pin: null, active_id: null });
		expect(await config.DB.prepare("SELECT state FROM action_runs").first("state")).toBe(
			"cancelled",
		);
		expect(await config.DB.prepare("SELECT id FROM leases").first()).toBeNull();
		expect(retire).toHaveBeenCalledOnce();
		expect((await call(beat, report, runtime)).status).toBe(403);
	},
);

it("waits for a new offer after stop, including when the previous heartbeat arrives late", async () => {
	const { path, beat, fingerprint } = await sshFixture();
	await call(path + "/pin-ssh", { fingerprint }, admin);
	const offer = {
		...sshReport,
		capabilities: [...sshReport.capabilities, "browser-ssh-v1"],
		terminal_key: ephemeral,
	};
	const open = () => call(path + "/terminal", {}, sshOperator);
	await call(beat, offer, runtime);
	expect((await open()).status).toBe(200);
	const lease = (await devices(sshOperator))[0].session?.id;
	expect((await call(path + "/close", { lease }, sshOperator)).status).toBe(200);
	expect((await devices(sshOperator))[0].session).toBeNull();
	expect((await open()).status).toBe(409);
	const late = {
		...offer,
		remote_access_lease_id: lease,
		ssh_authorized_key: ephemeral,
		connection_status: { active: true },
	};
	await call(beat, late, runtime);
	expect((await open()).status).toBe(409);
	await call(beat, { ...offer, terminal_key: edKey(3) }, runtime);
	expect((await open()).status).toBe(200);
	const replacement = (await devices(sshOperator))[0].session;
	expect(replacement?.id).not.toBe(lease);
	await call(beat, late, runtime);
	expect((await devices(sshOperator))[0].session).toMatchObject({
		id: replacement?.id,
		state: "waiting",
	});
});

it("keeps the browser key and the terminal ticket bound to a live owner and pin", async () => {
	const { path, beat, fingerprint } = await sshFixture();
	const openTerminal = () => call(path + "/terminal", {}, sshOperator);
	expect((await openTerminal()).status).toBe(409);
	await call(path + "/pin-ssh", { fingerprint }, admin);
	expect((await openTerminal()).status).toBe(409);
	const offer = {
		...sshReport,
		capabilities: [...sshReport.capabilities, "browser-ssh-v1"],
		terminal_key: ephemeral,
	};
	await call(beat, offer, runtime);
	expect((await devices(sshOperator))[0].ssh?.terminal).toBe(true);
	expect((await call(path + "/terminal", {}, admin)).status).toBe(403);
	expect((await call(path + "/ssh", { publicKey: ephemeral }, sshOperator)).status).toBe(409);
	const opened = await openTerminal();
	expect(opened.status).toBe(200);
	const session = async (who = sshOperator) => (await devices(who))[0].session;
	const id = (await session())?.id;
	if (!id) throw Error("No terminal");
	expect(await opened.json()).toEqual({ data: { ok: true, lease: id } });
	const ticket = "/api/operator/devices/" + id + "/ticket";
	expect((await call(ticket, {}, sshOperator)).status).toBe(403);
	const resp = await call(beat, offer, runtime);
	const grant = await resp.json<{
		data: { ssh_authorize: { terminal_secret: string; public_key: string } };
	}>();
	expect(grant.data.ssh_authorize.terminal_secret).toMatch(/^[0-9a-f]{64}$/);
	expect(grant.data.ssh_authorize.public_key).toBe(ephemeral);
	const connected = {
		...offer,
		remote_access_lease_id: id,
		ssh_authorized_key: ephemeral,
		connection_status: { active: true },
	};
	await call(beat, connected, runtime);
	const s = await session();
	expect(s).toMatchObject({
		state: "ready",
		terminalUrl: "https://term-" + id + ".example.com/",
		sshConnection: null,
		url: null,
	});
	expect(JSON.stringify(s)).not.toContain(grant.data.ssh_authorize.terminal_secret);
	config.OPERATORS = JSON.stringify({
		...JSON.parse(config.OPERATORS),
		[support]: { scope: "lab", ssh: true },
	});
	expect((await session(support))?.terminalUrl).toBeUndefined();
	expect((await call(ticket, {}, support)).status).toBe(403);
	expect((await call(path + "/rename", { name: "East counter", previous: "" }, admin)).status).toBe(
		200,
	);
	const join = await call(ticket, {}, sshOperator);
	expect(await join.json()).toMatchObject({
		data: {
			name: "East counter",
			ticket: expect.stringMatching(/^\d{13}\.[0-9a-f]{64}$/),
			hostname: "term-" + id + ".example.com",
		},
	});
	await call(beat, { ...connected, terminal_key: edKey(3) }, runtime);
	expect((await session())?.state).toBe("closing");
	expect((await call(ticket, {}, sshOperator)).status).toBe(403);
});

it("opens a browser terminal, but not native SSH, with the prepared session", async () => {
	const { path, beat, fingerprint } = await sshFixture();
	await call(path + "/pin-ssh", { fingerprint }, admin);
	const offer = {
		...sshReport,
		capabilities: [...sshReport.capabilities, "browser-ssh-v1"],
		terminal_key: edKey(3),
	};
	await call(beat, offer, runtime);
	const actual = await vi.importActual<typeof import("../src/spares.ts")>("../src/spares.ts");
	vi.mocked(prepare).mockImplementationOnce(actual.prepare);
	await devices(sshOperator);
	const spare = await config.DB.prepare("SELECT id FROM leases WHERE kind='ssh'").first("id");
	const open = async (action: string, body = {}) =>
		(await call(path + "/" + action, body, sshOperator)).json<{ data: { lease?: string } }>();

	await open("ssh", { publicKey: ephemeral });
	const native = (await devices(sshOperator))[0].session?.id;
	expect(native).toBeTruthy();
	expect(native).not.toBe(spare);
	await call(path + "/close", { lease: native }, sshOperator);

	expect((await open("terminal")).data.lease).toBe(spare);
	expect(await (await call(beat, offer, runtime)).json()).toMatchObject({
		data: {
			remote_access_lease_id: spare,
			ssh_authorize: {
				session_ref: spare,
				public_key: edKey(3),
				host_public_key: host,
				terminal_secret: expect.stringMatching(/^[0-9a-f]{64}$/),
			},
			cloudflare: { hostname: "term-" + String(spare) + ".example.com" },
		},
	});
});

it.each(["open", "ssh", "terminal"])(
	"checks the complete %s hostname before reserving",
	async (action) => {
		const { path, beat, fingerprint } = await sshFixture();
		await call(path + "/pin-ssh", { fingerprint }, admin);
		await call(
			beat,
			{
				...sshReport,
				capabilities: [...sshReport.capabilities, "browser-ssh-v1"],
				terminal_key: edKey(3),
			},
			runtime,
		);
		const open = () =>
			call(path + "/" + action, action === "ssh" ? { publicKey: ephemeral } : {}, sshOperator);
		const limit = action === "terminal" ? 211 : 212;
		const prefix = ("a".repeat(63) + ".").repeat(3);
		config.TUNNEL_ZONE = prefix + "b".repeat(limit + 1 - prefix.length);
		expect((await open()).status).toBe(503);
		expect(provision).not.toHaveBeenCalled();
		expect((await devices(sshOperator))[0].session).toBeNull();
		config.TUNNEL_ZONE = config.TUNNEL_ZONE.slice(1);
		expect((await open()).status).toBe(200);
		expect(vi.mocked(provision).mock.calls[0][1].hostname).toHaveLength(253);
	},
);
