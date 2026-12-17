import { describe, expect, it } from "vitest";
import { decodeResponse, networkMessage } from "../dashboard/api.js";
import {
	accessStatus,
	active,
	age,
	canClose,
	connectionLine,
	freshSession,
	lightStatus,
	lockKey,
	matchesFilter,
	matchesLabel,
	nextExpiry,
	pressed,
	readyUrl,
	singleLine,
	sshAction,
	sshRequest,
	type Device,
	type Session,
	type Snapshot,
} from "../dashboard/state.js";

const device: Device = {
	id: "a",
	name: "unit",
	label: "AP-0427",
	mac: "AA:BB:CC:DD:EE:FF",
	host: "unit.local",
	online: true,
	lastSeen: 1000,
	pressedAt: null,
	sharedIp: false,
	pending: false,
	identify: true,
	failed: false,
	flash: null,
	web: true,
	session: null,
	ssh: { fingerprint: "SHA256:verified", pinned: true, changed: false },
};
const operator: Snapshot = {
	now: 1000,
	scope: "lab",
	email: "operator@example.test",
	admin: false,
	ssh: true,
	limited: false,
	devices: [device],
};
const web: Session = {
	id: "lease",
	kind: "web",
	state: "ready",
	expires: 91_000,
	url: "https://unit.example.test/",
	sshConnection: null,
};
const ssh: Session = {
	...web,
	kind: "ssh",
	url: null,
	sshConnection: "unit.example.test host-key fingerprint",
};

describe("identification", () => {
	it("uses exact labels and AP digits, with separator-insensitive MACs", () => {
		for (const label of ["0427", " ap-0427 ", "aa-bb-cc-dd-ee-ff", "AABB.CCDD.EEFF"])
			expect(matchesLabel(device, label)).toBe(true);
		for (const label of ["427", "unit", "AP-042", "aabbccdd"])
			expect(matchesLabel(device, label)).toBe(false);
		expect(matchesLabel({ ...device, label: null }, "Unit")).toBe(true);
	});
	it("combines text and status and excludes pending devices from online", () => {
		expect(matchesFilter(device, " LOCAL ", "online")).toBe(true);
		expect(matchesFilter({ ...device, pending: true }, "", "online")).toBe(false);
		expect(matchesFilter({ ...device, pending: true }, "other", "pending")).toBe(false);
		expect(matchesFilter({ ...device, session: web }, "0427", "sessions")).toBe(true);
		expect(matchesFilter(device, "", "sessions")).toBe(false);
	});
	it("groups writes by reservation and device", () => {
		expect(lockKey("a", "stop")).toBe(lockKey("b", "flash"));
		expect(lockKey("a", "open")).toBe(lockKey("a", "pin-ssh"));
		expect(lockKey("a", "ssh")).toBe(lockKey("a", "close"));
		expect(lockKey("a", "ssh")).not.toBe(lockKey("b", "ssh"));
		expect(lockKey("a", "approve")).toBe(lockKey("a", "reject"));
		expect(lockKey("a", "approve")).not.toBe(lockKey("a", "open"));
	});
});

describe("local deadlines between snapshots", () => {
	it("consumes each transition exactly once, even after skipped ticks", () => {
		const d: Device = {
			...device,
			pressedAt: 1000,
			session: web,
			flash: { id: "light", state: "flashing", expires: 11_000 },
		};
		expect(nextExpiry([d], 1000)).toBe(11_000);
		expect(lightStatus(d, 10_999, true)).toBe("Flashing · 1s");
		expect(active(d, 11_000)).toBe(false);
		expect(lightStatus(d, 11_000, true)).toBe("Light off");
		expect(nextExpiry([d], 11_000)).toBe(31_000);
		expect(nextExpiry([d], 31_500)).toBe(61_000);
		expect(pressed(d, 60_999)).toBe(true);
		expect(pressed(d, 61_000)).toBe(false);
		expect(nextExpiry([d], 61_000)).toBe(web.expires);
		expect(nextExpiry([d], web.expires)).toBe(Infinity);
		expect(age(1000, 999)).toBe("0 sec ago");
		expect(age(1000, 61_000)).toBe("1 min ago");
	});
	it("coalesces simultaneous deadlines and keeps later transitions scheduled", () => {
		const devices: Device[] = [
			{ ...device, session: ssh, flash: { id: "light", state: "stopping", expires: 31_000 } },
			{
				...device,
				id: "b",
				pressedAt: 1000,
				session: { ...web, state: "waiting", expires: 31_000 },
			},
		];
		expect(nextExpiry(devices, 30_999)).toBe(31_000);
		expect(nextExpiry(devices, 31_000)).toBe(61_000);
		expect(nextExpiry(devices, 61_000)).toBe(ssh.expires);
		expect(nextExpiry(devices, ssh.expires)).toBe(Infinity);
	});
	it("drops expired failures and never reserves a light for them", () => {
		const d: Device = { ...device, flash: { id: "light", state: "failed", expires: 5000 } };
		expect(active(d, 3000)).toBe(false);
		expect(lightStatus(d, 3000, false)).toBe("Flash failed");
		expect(lightStatus(d, 5000, false)).toBe("");
		expect(nextExpiry([d], 5000)).toBe(Infinity);
	});
	it.each(["busy", "waiting", "creating"] as const)(
		"expires a %s session without a heartbeat",
		(state) => {
			const d = { ...device, session: { ...web, state } };
			expect(nextExpiry([d], 1000)).toBe(web.expires);
			expect(readyUrl(d, 1000)).toBeUndefined();
			expect(accessStatus(d, web.expires, undefined, undefined)).toBe("Checking access…");
			expect(canClose(d.session)).toBe(true);
			expect(canClose({ ...web, state: "closing" })).toBe(false);
			expect(canClose({ ...web, state: "busy", id: null })).toBe(false);
			expect(nextExpiry([d], web.expires)).toBe(Infinity);
		},
	);
	it("withdraws web and SSH at the earlier of heartbeat and lease expiry", () => {
		const d = { ...device, session: web };
		expect(readyUrl(d, 30_999)).toBe(web.url);
		expect(readyUrl(d, 31_000)).toBeUndefined();
		expect(accessStatus(d, 31_000, undefined, undefined)).toBe("Waiting for device…");
		const early = { ...device, session: { ...ssh, expires: 2000 } };
		expect(nextExpiry([early], 1000)).toBe(2000);
		expect(freshSession(early, 2000)).toBe(false);
		expect(nextExpiry([early], 2000)).toBe(Infinity);
	});
	it("rejects unsafe or non-web destinations", () => {
		for (const url of ["bad", "http://unit/", "https://user:secret@unit/", "javascript:alert(1)"])
			expect(readyUrl({ ...device, session: { ...web, url } }, 1000)).toBeUndefined();
		expect(readyUrl({ ...device, session: { ...ssh, url: web.url } }, 1000)).toBeUndefined();
	});
});

describe("SSH", () => {
	it("separates host pinning from permission to request access", () => {
		const admin = { ...operator, admin: true, ssh: false };
		const changed = {
			...device,
			ssh: { fingerprint: "replacement", pinned: false, changed: true },
		};
		expect(sshAction(admin, changed)).toBe("pin-ssh");
		expect(sshAction(operator, changed)).toBeUndefined();
		expect(sshAction(admin, device)).toBeUndefined();
		expect(sshAction(operator, device)).toBe("ssh");
		expect(sshAction(operator, { ...device, session: web })).toBeUndefined();
		expect(sshAction(operator, { ...device, online: false })).toBeUndefined();
	});
	it("withdraws the copyable line on stale state, access changes and mismatches", () => {
		const d = { ...device, session: ssh };
		expect(connectionLine(operator, d, 30_999, true, false)).toBe(ssh.sshConnection);
		expect(connectionLine(operator, d, 31_000, true, false)).toBe("");
		expect(connectionLine(operator, d, 1000, false, false)).toBe("");
		expect(connectionLine(operator, d, 1000, true, true)).toBe("");
		expect(connectionLine({ ...operator, ssh: false }, d, 1000, true, false)).toBe("");
		for (const invalid of [
			{ ...d, ssh: null },
			{ ...d, pending: true },
			{ ...d, online: false },
			{ ...d, session: { ...ssh, id: null } },
			{ ...d, session: { ...ssh, sshConnection: "first\nsecond" } },
			{ ...d, ssh: { pinned: true, changed: true, fingerprint: "other" } },
		])
			expect(connectionLine(operator, invalid, 1000, true, false)).toBe("");
	});
	it("accepts one terminal newline and submits only a canonical key or verified pin", () => {
		const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
		for (const ending of ["", "\n", "\r\n"]) {
			expect(sshRequest("ssh", key + ending, "")).toEqual({ publicKey: key });
			expect(sshRequest("pin-ssh", "SHA256:pin" + ending, "SHA256:pin")).toEqual({
				fingerprint: "SHA256:pin",
			});
		}
		for (const bad of [
			key + "\n\n",
			key + " comment",
			key + "\n" + key,
			key.replace("AAAAIA", "AAAAIZ"),
		])
			expect(sshRequest("ssh", bad, "")).toBeNull();
		expect(singleLine("OpenSSH private key")).toBeNull();
		expect(singleLine("one\u2028two")).toBeNull();
		expect(sshRequest("pin-ssh", "SHA256:wrong", "SHA256:pin")).toBeNull();
	});
});

describe("operator responses", () => {
	it("accepts list and action envelopes and preserves service errors", () => {
		expect(decodeResponse(JSON.stringify({ data: operator }), true, false)).toEqual(operator);
		expect(decodeResponse('{"data":{"ok":true}}', true, true)).toEqual({ ok: true });
		expect(() => decodeResponse('{"error":"Device changed"}', false, true)).toThrow(
			"Device changed",
		);
		expect(() => decodeResponse('{"error":{}}', false, false)).toThrow("Service unavailable");
	});
	it("rejects sign-in HTML, broken JSON, partial lists and missing acknowledgements", () => {
		for (const body of [
			"<html>Sign in</html>",
			"",
			"{",
			"null",
			'{"data":{}}',
			JSON.stringify({ data: { ...operator, devices: [{ ...device, session: {} }] } }),
		])
			expect(() => decodeResponse(body, true, false)).toThrow("Unexpected response");
		expect(() => decodeResponse("<html>gateway</html>", false, true)).toThrow(
			"Unexpected response",
		);
		expect(() => decodeResponse('{"data":{"ok":false}}', true, true)).toThrow(
			"Unexpected response",
		);
	});
	it("normalizes timeouts and transport failures without exposing runtime details", () => {
		const timeout = { name: "TimeoutError" };
		expect(networkMessage(timeout, true)).toBe(
			"Request timed out. Check the device before retrying.",
		);
		expect(networkMessage(new TypeError("internal"), false)).toBe(
			"Connection interrupted. Check your connection or reload to sign in.",
		);
	});
});
