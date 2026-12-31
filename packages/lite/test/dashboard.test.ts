import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
	SESSION_KINDS,
	SESSION_STATES,
	type Device,
	type Session,
	type Snapshot,
} from "../src/operator.ts";
import {
	browserUrl,
	launchChoice,
	launchDevice,
	openTab,
	takeLaunch,
} from "../dashboard/launch.js";
import { editVisit, loadVisit } from "../dashboard/visit.js";
import { dispatch, groupActions, sameTarget } from "../dashboard/batch.js";
import { decodeResponse, isAck, networkMessage, postRun, validSnapshot } from "../dashboard/api.js";
import {
	name,
	operatorLabels,
	deviceIconHash,
	terminalUrl,
	accessKind,
	accessLock,
	accessStatus,
	adminLock,
	age,
	canClose,
	canOpen,
	canRevoke,
	connecting,
	canRun,
	quickAction,
	visitAction,
	connectionLine,
	deviceHash,
	deviceHint,
	deviceStatus,
	emptyMessage,
	freshSession,
	listCount,
	lockKey,
	currentNetwork,
	matchesFilter,
	visitList,
	nextExpiry,
	pressed,
	readyUrl,
	rowStatus,
	singleLine,
	sshAction,
	sshNotes,
	sshRequest,
	usable,
	type View,
} from "../dashboard/state.js";

const device: Device = {
	id: "a",
	name: "unit",
	label: "AP-0427",
	displayName: null,
	nameSync: null,
	nameRevision: null,
	iconHash: null,
	darkIconHash: null,
	mac: "AA:BB:CC:DD:EE:FF",
	host: "unit.local",
	online: true,
	lastSeen: 1000,
	pressedAt: null,
	uplink: null,
	sharedIp: false,
	pending: false,
	keyed: false,
	failed: false,
	actions: null,
	run: null,
	web: true,
	session: null,
	ssh: { fingerprint: "SHA256:verified", pinned: true, changed: false },
};
const operator: Snapshot = {
	review: { key: "a".repeat(64), ids: [] },
	now: 1000,
	scope: "lab",
	email: "operator@example.test",
	admin: false,
	ssh: true,
	limited: false,
	devices: [device],
};
const webId = crypto.randomUUID();
const web: Session = {
	id: webId,
	kind: "web",
	state: "ready",
	expires: 91_000,
	url: "https://web-" + webId + ".example.test/",
	sshConnection: null,
};
const sshId = crypto.randomUUID();
const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
const ssh: Session = {
	...web,
	id: sshId,
	kind: "ssh",
	url: null,
	sshConnection: { hostname: "ssh-" + sshId + ".example.test", hostKey },
};

describe("identification", () => {
	it("removes stale uplink addresses from results and badges between polls", () => {
		const board = { ...device, uplink: { ip: "2001:db8::1", interface: "wwan0" }, sharedIp: true };
		const query = "2001:0DB8:0000:0000:0000:0000:0000:0001";
		const end = nextExpiry([board], board.lastSeen);
		expect(end).toBe(board.lastSeen + 360001);
		expect(matchesFilter(currentNetwork(board, end - 1, true), query, "all")).toBe(true);
		for (const stale of [currentNetwork(board, end, true), currentNetwork(board, end - 1, false)]) {
			expect(stale).toMatchObject({ uplink: null, sharedIp: false });
			expect(matchesFilter(stale, "2001:", "all")).toBe(false);
			expect(rowStatus(stale, end)).not.toBe("Shared public IP");
		}
		expect(nextExpiry([board], end)).toBe(Infinity);
	});

	it("validates and searches local IPv4 and IPv6 addresses", () => {
		for (const ip of ["203.0.113.7", "2001:db8::10"]) {
			const board = { ...device, uplink: { ip, interface: "enp2s0" } };
			expect(matchesFilter(board, "ENP2S0", "all")).toBe(true);
			expect(validSnapshot({ ...operator, devices: [board] })).toBe(true);
			expect(matchesFilter(board, ip.toUpperCase(), "online")).toBe(true);
			expect(matchesFilter(device, ip, "all")).toBe(false);
		}
		for (const ip of ["example.com", "192.0.2.1:80", "999.1.1.1", ":::", 123]) {
			expect(validSnapshot({ ...operator, devices: [{ ...device, uplink: { ip } }] })).toBe(false);
		}
	});

	it("uses the directory name, group label and initials or just the email prefix and scope", () => {
		const account = { ...operator, email: "jdoe@example.com", scope: "lab" };
		const profile = {
			email: account.email,
			scope: account.scope,
			fullName: "Jane A. Doe",
			scopeName: "Design lab",
		};
		expect(operatorLabels(account, profile)).toEqual({
			user: "Jane A. Doe",
			scope: "Design lab",
			initials: "JD",
		});
		for (const missing of [null, { ...profile, fullName: "  ", scopeName: null }])
			expect(operatorLabels(account, missing)).toEqual({
				user: "jdoe",
				scope: "lab",
				initials: "JD",
			});
	});
	it("accepts only a digest as a device icon reference", () => {
		const check = (iconHash: string) =>
			validSnapshot({ ...operator, devices: [{ ...device, iconHash }] });
		expect(check("a".repeat(64))).toBe(true);
		expect(check("https://images.example.com/icon.png")).toBe(false);
		expect(check("../other")).toBe(false);
		const themed = (iconHash: string | null, darkIconHash: string) =>
			validSnapshot({ ...operator, devices: [{ ...device, iconHash, darkIconHash }] });
		expect(themed("a".repeat(64), "b".repeat(64))).toBe(true);
		expect(themed("a".repeat(64), "../other")).toBe(false);
		expect(themed(null, "b".repeat(64))).toBe(false);
	});
	it("selects the dark override only in dark mode and falls back to the default", () => {
		const pair = { ...device, iconHash: "c".repeat(64), darkIconHash: "d".repeat(64) };
		expect(deviceIconHash(pair, false)).toBe(pair.iconHash);
		expect(deviceIconHash(pair, true)).toBe(pair.darkIconHash);
		expect(deviceIconHash({ ...pair, darkIconHash: null }, true)).toBe(pair.iconHash);
		expect(deviceIconHash(device, true)).toBeNull();
	});
	it("prefers the shared display name while keeping reported identifiers searchable", () => {
		const renamed = { ...device, displayName: "Front entrance" };
		expect(name(renamed)).toBe("Front entrance");
		expect(name(device)).toBe("AP-0427");
		for (const text of ["entrance", "0427", "unit.local", device.mac])
			expect(matchesFilter(renamed, text, "all")).toBe(true);
		expect(lockKey(device.id, "rename")).toBe(adminLock(device.id));
	});
	it("combines text and status and excludes pending devices from online", () => {
		expect(matchesFilter(device, " LOCAL ", "online")).toBe(true);
		expect(matchesFilter({ ...device, pending: true }, "", "online")).toBe(false);
		expect(matchesFilter({ ...device, pending: true }, "other", "pending")).toBe(false);
		expect(matchesFilter({ ...device, session: web }, "0427", "sessions")).toBe(true);
		expect(matchesFilter(device, "", "sessions")).toBe(false);
	});
	it("prioritizes a current press over pairing, network and label hints", () => {
		const pending = { ...device, sharedIp: true, pending: true, pressedAt: 1000 };
		expect(rowStatus(pending, 60_999)).toBe("Button pressed");
		expect(deviceHint(pending, 60_999)).toBe("Button pressed · 59 sec ago");
		expect(deviceStatus(pending)).toBe("Pending");
		expect(rowStatus(pending, 61_000)).toBe("Pending");
		expect(deviceHint(pending, 61_000)).toBe("Waiting for approval.");
		expect(rowStatus({ ...pending, pending: false }, 61_000)).toBe("Shared public IP");
		expect(rowStatus({ ...pending, pending: false, online: false }, 61_000)).toBe("Offline");
	});
	it("shows an approved device as connecting until its first check-in", () => {
		const joined = { ...device, online: false, lastSeen: 0 };
		expect(rowStatus(joined, 61_000)).toBe("Connecting");
		expect(deviceHint(joined, 61_000)).toBe("Waiting for first check-in.");
		expect(connecting({ ...joined, pending: true })).toBe(false);
		expect(connecting(device)).toBe(false);
	});
	it("keeps the visit toggle beside quick actions without waiting for a button press", () => {
		expect(visitAction(false, "devices")).toBe("Add for review");
		expect(visitAction(true, "devices")).toBe("In review");
	});
	it("keeps the main list in device mode on initial load and after navigation", () => {
		expect(visitList("")).toEqual({ review: false, selecting: false });
		expect(visitList("#devices")).toEqual({ review: false, selecting: false });
	});
	it("shows all devices with checkboxes only when editing the visit", () => {
		expect(visitList("#review")).toEqual({ review: true, selecting: false });
		expect(visitList("#review/select")).toEqual({ review: false, selecting: true });
	});
	it("offers direct addition and removal without prompting for an ID", () => {
		expect(deviceHint(device, 61_000)).toBe("");
		expect(deviceHint(device, 61_000, true)).toBe("Added for review.");
		expect(visitAction(false, "detail")).toBe("Add for review");
		expect(visitAction(true, "detail")).toBe("Remove from review");
		expect(visitAction(true, "review")).toBe("Remove from review");
	});
	it("counts pending and offline devices separately from usable devices", () => {
		const devices = [device, { ...device, pending: true }, { ...device, online: false }];
		expect(listCount(devices, false)).toEqual({ online: 1, text: "1 device online · 1 pending" });
		expect(listCount(devices, true)).toEqual({ online: 1, text: "3 devices for review" });
		expect(listCount([], false).text).toBe("0 devices online");
		expect(emptyMessage(false, 0)).toContain("checked in");
		expect(emptyMessage(false, 1)).toContain("No matches");
		expect(emptyMessage(true, 0)).toContain("review");
	});
	it("groups writes by reservation and device", () => {
		expect(lockKey("a", "open")).toBe(accessLock("a"));
		expect(lockKey("a", "reject")).toBe(adminLock("a"));
		expect(lockKey("a", "open")).toBe(lockKey("a", "pin-ssh"));
		expect(lockKey("a", "ssh")).toBe(lockKey("a", "close"));
		expect(lockKey("a", "ssh")).not.toBe(lockKey("b", "ssh"));
		expect(lockKey("a", "approve")).toBe(lockKey("a", "reject"));
		expect(lockKey("a", "approve")).not.toBe(lockKey("a", "open"));
	});
});

describe("saved Review membership", () => {
	const first = { ...operator, review: { ...operator.review, ids: ["a"] } };
	const save = async (_key: string, _add: boolean, ids: string[]) => ({ ids });
	it("reconciles another browser's edits on the same identity and isolates other accounts", () => {
		const visit = loadVisit(first, undefined);
		expect([...visit.found]).toEqual(["a"]);
		expect(loadVisit(operator, visit)).toBe(visit);
		expect(visit.found.size).toBe(0);
		expect(loadVisit({ ...first, review: { key: "b".repeat(64), ids: [] } }, visit)).not.toBe(
			visit,
		);
	});
	it("counts saved devices beyond the page and clears and restores their IDs", async () => {
		const id = crypto.randomUUID();
		const review = { key: operator.review.key, ids: [id] };
		const visit = loadVisit({ ...operator, review, devices: [{ ...device, id }] }, undefined);
		const page = { ...operator, limited: true, review };
		const current = loadVisit(page, visit);
		const visible = page.devices.filter((d) => current.found.has(d.id));
		expect(listCount(visible, true, current.found.size).text).toBe("Showing 0 of 1 saved device");
		expect(emptyMessage(true, page.devices.length, current.found.size)).toContain("outside");
		const save = vi.fn(async (_key: string, _add: boolean, ids: string[]) => ({ ids }));
		await editVisit(current, "clear", save);
		expect(current.found.size).toBe(0);
		await editVisit(current, "undo", save);
		expect([...current.found]).toEqual([id]);
		expect(save.mock.calls).toEqual([
			[review.key, false, [id]],
			[review.key, true, [id]],
		]);
	});
	it("keeps pending edits through stale polls and rolls back only a failed edit", async () => {
		const visit = loadVisit(first, undefined);
		const fail = Promise.withResolvers<{ ids: string[] }>();
		const write = editVisit(visit, { id: "b", add: true }, () => fail.promise);
		await editVisit(visit, { id: "c", add: true }, save);
		expect([...loadVisit(first, visit).found]).toEqual(["a", "b", "c"]);
		fail.reject(new Error("Denied"));
		await expect(write).rejects.toThrow("Denied");
		expect([...visit.found]).toEqual(["a", "c"]);
		expect(visit.savingReview.size).toBe(0);
	});
	it("restores only the devices actually removed, leaving new selections intact", async () => {
		const visit = loadVisit({ ...first, review: { ...first.review, ids: ["a", "b"] } }, undefined);
		await editVisit(visit, "clear", async () => ({ ids: ["b"] }));
		expect(visit.found.size).toBe(0);
		loadVisit(first, visit);
		expect(loadVisit(first, undefined).cleared).toBeUndefined();
		const post = vi.fn(save);
		await editVisit(visit, "undo", post);
		expect(post).toHaveBeenCalledWith(first.review.key, true, ["b"]);
		expect([...visit.found]).toEqual(["a", "b"]);
		expect(visit.cleared).toBeUndefined();
	});
	it("checks server membership before rendering the dashboard", () => {
		for (const review of [
			null,
			{},
			{ key: true, ids: [] },
			{ key: first.review.key, ids: [null] },
			{ key: first.review.key, ids: ["../"] },
		])
			expect(validSnapshot({ ...operator, review })).toBe(false);
	});
});

describe("access controls", () => {
	it("requires pairing, connectivity, capability and a free reservation to open web", () => {
		expect(canOpen(device)).toBe(true);
		for (const change of [{ pending: true }, { online: false }]) {
			const d = { ...device, ...change };
			expect(usable(d)).toBe(false);
			expect(canOpen(d)).toBe(false);
			expect(sshAction(operator, d)).toBeUndefined();
			expect(readyUrl({ ...d, session: web }, 1000)).toBeUndefined();
		}
		expect(canOpen({ ...device, web: false })).toBe(false);
		expect(canOpen({ ...device, session: ssh })).toBe(false);
		expect(canClose(null)).toBe(false);
	});
	it("allows revocation during teardown even if cleanup is stuck", () => {
		expect(canRevoke(device)).toBe(true);
		expect(canRevoke({ ...device, pending: true })).toBe(false);
		expect(canRevoke({ ...device, session: web })).toBe(false);
		expect(canRevoke({ ...device, session: { ...web, state: "closing" } })).toBe(true);
	});
	it("uses the confirmed kind during writes and hides stale readiness", () => {
		expect(accessKind(device, "pin-ssh")).toBe("ssh");
		expect(accessKind({ ...device, session: web }, "ssh")).toBe("web");
		expect(accessKind({ ...device, session: ssh }, "close")).toBe("ssh");
		for (const session of [web, ssh]) {
			const d = { ...device, session };
			expect(accessStatus(d, 1000, undefined, undefined, false)).toBe("Checking access…");
			expect(accessStatus(d, 1000, "close", undefined, true)).toBe("Closing…");
		}
	});
});

describe("local deadlines between snapshots", () => {
	it("consumes each transition exactly once, even after skipped ticks", () => {
		const d: Device = {
			...device,
			pressedAt: 1000,
			session: web,
		};
		expect(nextExpiry([d], 1_000)).toBe(31_000);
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
			{ ...device, session: ssh },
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
	it.each(["busy", "waiting", "creating"] as const)(
		"expires a %s session without a heartbeat",
		(state) => {
			const d = { ...device, session: { ...web, state } };
			expect(nextExpiry([d], 1000)).toBe(web.expires);
			expect(readyUrl(d, 1000)).toBeUndefined();
			expect(accessStatus(d, web.expires, undefined, undefined, true)).toBe("Checking access…");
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
		expect(accessStatus(d, 31_000, undefined, undefined, true)).toBe("Waiting for device…");
		const early = { ...device, session: { ...ssh, expires: 2000 } };
		expect(nextExpiry([early], 1000)).toBe(2000);
		expect(freshSession(early, 2000)).toBe(false);
		expect(nextExpiry([early], 2000)).toBe(Infinity);
	});
	it("waits for Access without offering a link or preventing closure", () => {
		const session = { ...web, state: "checking" as const };
		const d = { ...device, session };
		expect(accessStatus(d, 1000, undefined, undefined, true)).toBe(
			"Waiting for Cloudflare Access…",
		);
		expect(readyUrl(d, 1000)).toBeUndefined();
		expect(canClose(session)).toBe(true);
	});
	it("rejects unsafe or non-web destinations", () => {
		const path = web.url + "cockpit/settings/";
		expect(readyUrl({ ...device, session: { ...web, url: path } }, 1000)).toBe(path);
		for (const url of [
			"bad",
			"http://unit/",
			"https://user:secret@unit/",
			"javascript:alert(1)",
			"https://unit.example.test/",
			"https://web-" + sshId + ".example.test/",
			"https://web-" + webId + ".localhost/",
			web.url + "?q=1",
			web.url + "../",
		])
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
	it("explains changed pins and only reports missing lines after readiness", () => {
		const d = { ...device, session: ssh };
		const changed = { ...d, ssh: { fingerprint: "other", pinned: false, changed: true } };
		expect(sshNotes(operator, changed, 1000, "", false)).toContain("Ask an admin");
		expect(sshNotes({ ...operator, admin: true }, changed, 1000, "", false)).toContain(
			"End the current session",
		);
		expect(sshNotes(operator, d, 1000, "", false)).toContain("unavailable");
		expect(sshNotes(operator, d, 1000, "", true)).toBe("");
		expect(sshNotes(operator, d, 31_000, "", false)).toBe("");
	});
	it("withdraws the copyable line on stale state, access changes and mismatches", () => {
		const d = { ...device, session: ssh };
		expect(connectionLine(operator, d, 30_999, true, false)).toContain(
			"ProxyCommand=cloudflared access ssh --hostname %h",
		);
		expect(connectionLine(operator, d, 31_000, true, false)).toBe("");
		expect(connectionLine(operator, d, 1000, false, false)).toBe("");
		expect(connectionLine(operator, d, 1000, true, true)).toBe("");
		expect(connectionLine({ ...operator, ssh: false }, d, 1000, true, false)).toBe("");
		for (const invalid of [
			{ ...d, ssh: null },
			{ ...d, pending: true },
			{ ...d, online: false },
			{ ...d, session: { ...ssh, id: null } },
			{ ...d, session: { ...ssh, kind: "web" as const } },
			{ ...d, session: { ...ssh, expires: 1000 } },
			{ ...d, ssh: { pinned: false, changed: false, fingerprint: "other" } },
			{ ...d, session: { ...ssh, sshConnection: null } },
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
		for (const typed of ["sha256:pin", "Sha256:pin", " SHA256:pin "])
			expect(sshRequest("pin-ssh", typed, "SHA256:pin")).toEqual({
				fingerprint: "SHA256:pin",
			});
		for (const bad of ["SHA256:wrong", "sha256:PIN", "pin", "MD5:pin", ""])
			expect(sshRequest("pin-ssh", bad, "SHA256:pin")).toBeNull();
	});
});

const reviewedIdentity = {
	key: operator.review.key,
	mac: device.mac,
	host: device.host,
	name: device.label,
};
const upgrade = { id: "apt-upgrade", label: "APT upgrade", type: "menu" as const };
function board(id: string): Device {
	return { ...device, id, actions: { revision: id.toUpperCase().repeat(26), items: [upgrade] } };
}

describe("bulk actions", () => {
	const first = board("a");
	const second = board("b");
	const view: View = {
		model: { ...operator, devices: [first, second] },
		selected: undefined,
		now: operator.now,
		pending: new Map(),
		fresh: true,
		dark: false,
		found: new Set(),
		visitKey: "lab",
	};

	it("groups by public ID and label across revisions and presentation types", () => {
		const devices = [
			first,
			...[
				{ ...upgrade, type: "quick" as const },
				{ ...upgrade, id: "other" },
				{ ...upgrade, label: "Something else" },
			].map((item, i) => ({
				...board(["b", "c", "d"][i]),
				actions: { revision: "B".repeat(26), items: [item] },
			})),
		];
		const groups = groupActions(devices, new Map());
		expect([...groups.values()].map((group) => group.devices.map((d) => d.id))).toEqual([
			["a", "b"],
			["c"],
			["d"],
		]);
	});

	it("excludes unsupported, offline, unapproved, busy and locally locked devices", () => {
		const groups = groupActions(
			[
				device,
				first,
				{ ...board("c"), pending: true },
				{ ...board("d"), online: false },
				{
					...board("e"),
					run: { id: crypto.randomUUID(), type: "menu" as const, state: "queued", label: "Other" },
				},
				{
					...board("f"),
					run: { id: crypto.randomUUID(), type: "menu" as const, state: "sent", label: "Other" },
				},
				second,
			],
			new Map([[lockKey("b", "run"), "run"]]),
		);
		expect([...groups.values()].map((group) => group.devices)).toEqual([[first]]);
	});

	it("checks device identity and catalog without invalidating ordinary heartbeats", () => {
		expect(sameTarget(first, { ...first, lastSeen: 42 })).toBe(true);
		for (const d of [
			undefined,
			second,
			{ ...first, mac: "other" },
			{ ...first, host: "other.local" },
			{ ...first, displayName: "Another board" },
			{ ...first, actions: second.actions },
			{
				...first,
				actions: { revision: "A".repeat(26), items: [{ ...upgrade, label: "Changed" }] },
			},
		])
			expect(sameTarget(first, d)).toBe(false);
	});

	it("starts concurrent independent requests and reports a failure without retry", async () => {
		const send = vi
			.fn<typeof postRun>()
			.mockRejectedValueOnce(new Error("Lost response"))
			.mockResolvedValueOnce({ ok: true, runId: crypto.randomUUID() });
		const result = dispatch([first, second], upgrade.id, () => view, send);
		expect(send.mock.calls).toEqual([
			["a", { ...reviewedIdentity, action: upgrade.id, revision: first.actions?.revision }],
			["b", { ...reviewedIdentity, action: upgrade.id, revision: second.actions?.revision }],
		]);
		expect(await result).toEqual([{ device: first, reason: "Lost response" }]);
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("tracks out-of-order acknowledgements by device and flags incomplete replies without retry", async () => {
		const targets = [first, second, board("c"), board("d")];
		const current = { ...view, model: { ...operator, devices: targets } };
		const ids = [crypto.randomUUID(), crypto.randomUUID()];
		const firstResponse = Promise.withResolvers<Response>();
		const tracked = vi.fn();
		const reply = (runId?: string) => Response.json({ data: { ok: true, runId } });
		const requests = vi
			.spyOn(globalThis, "fetch")
			.mockReturnValueOnce(firstResponse.promise)
			.mockResolvedValueOnce(reply(ids[1]))
			.mockResolvedValueOnce(reply())
			.mockResolvedValueOnce(reply("invalid"));
		try {
			const result = dispatch(targets, upgrade.id, () => current, postRun, tracked);
			await vi.waitFor(() => expect(tracked).toHaveBeenCalledWith(second, ids[1]));
			firstResponse.resolve(reply(ids[0]));
			expect((await result).map((failure) => failure.device)).toEqual(targets.slice(2));
			expect(tracked.mock.calls).toEqual([
				[second, ids[1]],
				[first, ids[0]],
			]);
			expect(requests).toHaveBeenCalledTimes(4);
		} finally {
			requests.mockRestore();
		}
	});

	it("bounds concurrency and skips remaining devices after an operator change", async () => {
		const devices = Array.from("abcdefghi", board);
		let current: View | null = { ...view, model: { ...operator, devices } };
		const send = vi
			.fn<typeof postRun>()
			.mockResolvedValue({ ok: true, runId: crypto.randomUUID() });
		const result = dispatch(devices, upgrade.id, () => current, send);
		expect(send).toHaveBeenCalledTimes(8);
		current = null;
		expect(await result).toMatchObject([{ device: devices[8] }]);
		expect(send).toHaveBeenCalledTimes(8);
	});

	it("skips stale devices, unregistered actions and inactive snapshots", async () => {
		const send = vi.fn<typeof postRun>();
		for (const current of [
			null,
			{ ...view, fresh: false },
			{ ...view, model: { ...operator, devices: [{ ...first, online: false }] } },
		])
			expect(await dispatch([first], upgrade.id, () => current, send)).toHaveLength(1);
		expect(await dispatch([first], "other", () => view, send)).toHaveLength(1);
		expect(send).not.toHaveBeenCalled();
	});
});

vi.mock("../dashboard/views.js", () => ({ showOperator: vi.fn() }));

describe("device panel handlers", () => {
	class Control {
		open = false;
		showModal() {
			this.open = true;
		}
		close() {
			this.open = false;
		}
		dataset: Record<string, string> = {};
		disabled = false;
		inert = false;
		add = vi.fn();
		append = vi.fn();
		rows: Control[] = [];
		replaceChildren(...rows: Control[]) {
			this.rows = rows;
			this.value = "";
		}
		reset = vi.fn();
		get content() {
			return this;
		}
		cloneNode() {
			return new Control();
		}
		href?: string;
		nodes = new Map<string, Control>();
		querySelector(selector: string) {
			if (!this.nodes.has(selector)) this.nodes.set(selector, new Control());
			return this.nodes.get(selector)!;
		}
		declare onchange: () => void;
		hidden = false;
		value = "";
		textContent = "";
		classList = { toggle: vi.fn() };
		setAttribute = vi.fn();
		scrollIntoView = vi.fn();
		removeAttribute = vi.fn();
		select = vi.fn();
		focus = vi.fn();
		declare onclick: () => Promise<void>;
		declare onsubmit: (event: { preventDefault: () => void }) => void;
	}
	const controls = new Map<string, Control>();
	function control(selector: string) {
		let node = controls.get(selector);
		if (!node) {
			node = new Control();
			controls.set(selector, node);
		}
		return node;
	}
	const page = { hidden: false, querySelector: control, createElement: () => new Control() };
	const writeText = vi.fn<(line: string) => Promise<void>>();
	let panel: typeof import("../dashboard/ssh.js");
	beforeAll(async () => {
		for (const type of [
			"HTMLElement",
			"HTMLProgressElement",
			"HTMLTextAreaElement",
			"HTMLAnchorElement",
			"HTMLButtonElement",
			"HTMLFormElement",
			"HTMLInputElement",
			"HTMLTemplateElement",
			"HTMLTimeElement",
			"HTMLSelectElement",
			"HTMLDialogElement",
			"HTMLDetailsElement",
			"HTMLUListElement",
			"Option",
		])
			vi.stubGlobal(type, Control);
		vi.stubGlobal("document", page);
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		panel = await import("../dashboard/ssh.js");
	});
	afterAll(() => {
		vi.unstubAllGlobals();
	});
	function setup(selected: Device) {
		const view: View = {
			dark: false,
			selected,
			model: operator,
			pending: new Map(),
			fresh: true,
			now: 1000,
			found: new Set(),
			visitKey: "visit",
		};
		const change = vi.fn<Parameters<typeof panel.bindSsh>[1]>();
		panel.updateSsh(null);
		panel.bindSsh(() => view, change);
		panel.updateSsh(view);
		return { view, change };
	}
	it("asks for the key only when the pending device presented one and blocks confirmation if that changes", async () => {
		const dialog = await import("../dashboard/dialog.js");
		const pending = { ...device, pending: true };
		const view = (d: Device): View => ({
			dark: false,
			selected: undefined,
			model: { ...operator, admin: true, devices: [d] },
			pending: new Map(),
			fresh: true,
			now: 1000,
			found: new Set(),
			visitKey: "visit",
		});
		dialog.ask("approve", pending, "lab");
		expect(control("#code-label").textContent).toBe("Device pairing code");
		expect(control("#details").textContent).toContain("enter the code from the device");
		dialog.closeDialog();
		const keyed = { ...pending, keyed: true };
		dialog.ask("approve", keyed, "lab");
		expect(control("#code-label").textContent).toBe("Enrollment key or pairing code");
		expect(control("#details").textContent).toContain("enter the enrollment key or pairing code");
		// Browsers compile the pattern attribute with the v flag.
		const { pattern } = control("#code") as Control & { pattern: string };
		const accepted = new RegExp("^(?:" + pattern + ")$", "v");
		const entries = [
			"66D34fba71f8",
			"correct-horse-battery-staple",
			"ABCDEFGHIJKL",
			"123456789012345",
		];
		expect(entries.map((entry) => accepted.test(entry))).toEqual([true, true, false, false]);
		expect(dialog.revalidateDecision(view(keyed))).toMatchObject({ action: "approve" });
		expect(dialog.revalidateDecision(view(pending))).toBeUndefined();
		expect(control("#confirm").disabled).toBe(true);
		dialog.closeDialog();
	});

	it("submits distinct MACs with the key and drops both when the dialog closes", async () => {
		vi.stubGlobal("location", { hash: "#devices" });
		const reply = { scope: "lab", devices: [{ mac: "aa:bb:cc:dd:ee:ff" }] };
		const request = vi.fn(async (_path: string, _options: RequestInit) =>
			Response.json({ data: reply }),
		);
		vi.stubGlobal("fetch", request);
		const expected = await import("../dashboard/expected.js");
		expect(expected.parseMacs("AA:BB:CC:DD:EE:FF, aa:bb:cc:dd:ee:ff\n10:22")).toEqual({
			macs: ["aa:bb:cc:dd:ee:ff", "10:22"],
			invalid: "10:22",
		});
		const view: View = {
			dark: false,
			selected: undefined,
			model: { ...operator, admin: true },
			pending: new Map(),
			fresh: true,
			now: 1000,
			found: new Set(),
			visitKey: "visit",
		};
		expected.bindExpected(() => view);
		expected.updateExpected({ ...view, model: operator });
		expect(control("#expect").hidden).toBe(true);
		expected.updateExpected(view);
		expect(control("#expect").hidden).toBe(false);
		await control("#expect").onclick();
		expect(control("#expected-list").inert).toBe(true);
		await vi.waitFor(() => expect(control("#expected-add").disabled).toBe(false));
		expect(control("#expected-list").inert).toBe(false);
		expect(control("#expected").open).toBe(true);
		const submit = () => control("#expected-form").onsubmit({ preventDefault: vi.fn() });
		control("#expected-macs").value = "AA:BB:CC:DD:EE:FF aa:bb:cc:dd:ee:ff";
		control("#expected-key").value = "short";
		submit();
		expect(control("#expected-problem").textContent).toContain("16 to 128");
		expect(request).toHaveBeenCalledTimes(1);
		control("#expected-key").value = "correct-horse-battery-staple";
		// Returning to the tab makes the dashboard stale until it refreshes.
		view.fresh = false;
		expected.updateExpected(view);
		expect(control("#expected-add").disabled).toBe(true);
		expect(control("#expected-list").inert).toBe(true);
		submit();
		expect(request).toHaveBeenCalledTimes(1);
		view.fresh = true;
		expected.updateExpected(view);
		expect(control("#expected-list").inert).toBe(false);
		submit();
		// A reply that arrives while the dashboard is stale must not unlock the form.
		view.fresh = false;
		expected.updateExpected(view);
		await vi.waitFor(() => expect(control("#expected-form").reset).toHaveBeenCalled());
		expect(control("#expected-add").disabled).toBe(true);
		view.fresh = true;
		expected.updateExpected(view);
		expect(control("#expected-add").disabled).toBe(false);
		const { body } = request.mock.calls[1][1];
		expect(typeof body === "string" && JSON.parse(body)).toEqual({
			scope: "lab",
			add: true,
			macs: ["aa:bb:cc:dd:ee:ff"],
			key: "correct-horse-battery-staple",
		});
		// The next batch can be entered while this one is saved.
		control("#expected-form").reset.mockClear();
		submit();
		control("#expected-macs").value = "11:22:33:44:55:66";
		await vi.waitFor(() => expect(control("#expected-add").disabled).toBe(false));
		expect(request).toHaveBeenCalledTimes(3);
		expect(control("#expected-form").reset).not.toHaveBeenCalled();
		expected.updateExpected({ ...view, visitKey: "another operator" });
		expect(control("#expected").open).toBe(false);
		// The Worker's group wins over an older snapshot, and a failed read never looks like loading.
		reply.scope = "store";
		await control("#expect").onclick();
		await vi.waitFor(() => expect(control("#expected-scope").textContent).toBe("store"));
		await vi.waitFor(() => expect(control("#expected-add").disabled).toBe(false));
		control("#expected-macs").value = "aa:bb:cc:dd:ee:ff";
		control("#expected-key").value = "correct-horse-battery-staple";
		submit();
		expect(request.mock.lastCall?.[1].body).toContain('"scope":"store"');
		await vi.waitFor(() => expect(control("#expected-add").disabled).toBe(false));
		await control("#expected-close").onclick();
		request.mockResolvedValueOnce(Response.json({ error: "Try later" }, { status: 503 }));
		await control("#expect").onclick();
		await vi.waitFor(() => expect(control("#expected-problem").textContent).toBe("Try later"));
		expect(control("#expected-count").textContent).toBe("The list could not be loaded.");
		await control("#expected-close").onclick();
	});

	it("keeps profile callbacks within the Access session that started them", async () => {
		const { updateProfile } = await import("../dashboard/profile.js");
		const { showOperator } = await import("../dashboard/views.js");
		const first = Promise.withResolvers<Response>();
		const reply = (fullName: string) =>
			Response.json({
				data: { email: operator.email, scope: operator.scope, fullName, scopeName: null },
			});
		const requests = vi
			.spyOn(globalThis, "fetch")
			.mockReturnValueOnce(first.promise)
			.mockResolvedValueOnce(reply("Current"));
		try {
			updateProfile(operator);
			updateProfile({ ...operator, limited: true });
			expect(requests).toHaveBeenCalledTimes(1);
			const renewed = { ...operator, issuedAt: 200 };
			updateProfile(renewed);
			const latest = { ...renewed, limited: true };
			updateProfile(latest);
			await vi.waitFor(() =>
				expect(showOperator).toHaveBeenLastCalledWith(
					latest,
					expect.objectContaining({ fullName: "Current" }),
				),
			);
			first.resolve(reply("Previous"));
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(showOperator).toHaveBeenLastCalledWith(
				latest,
				expect.objectContaining({ fullName: "Current" }),
			);
			expect(requests).toHaveBeenCalledTimes(2);
		} finally {
			updateProfile(null);
			requests.mockRestore();
		}
	});
	it("coalesces slow Activity reads and drops stale links when the page changes", async () => {
		const { updateActivity } = await import("../dashboard/activity.js");
		const unit = { ...device, id: crypto.randomUUID() };
		const { view } = setup(unit);
		const row = {
			deviceId: unit.id,
			deviceName: unit.name,
			mac: unit.mac,
			actor: operator.email,
			id: crypto.randomUUID(),
			label: "Service",
			state: "succeeded",
			type: "menu",
			queued: 1000,
			started: 2000,
			finished: 3000,
		};
		const reply = () =>
			Response.json({ data: { email: operator.email, scope: operator.scope, entries: [row] } });
		const refresh = (devices: Device[]) =>
			updateActivity({ ...view, model: { ...operator, devices } });
		const first = Promise.withResolvers<Response>();
		const next = Promise.withResolvers<Response>();
		const last = Promise.withResolvers<Response>();
		const requests = vi
			.spyOn(globalThis, "fetch")
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(next.promise)
			.mockReturnValueOnce(last.promise);
		const list = control("#activity-list");
		try {
			refresh([unit]);
			refresh([unit]);
			expect(requests).toHaveBeenCalledTimes(1);
			first.resolve(reply());
			await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
			expect(list.rows[0].querySelector("a").href).toBe(deviceHash(unit));
			refresh([]);
			refresh([]);
			expect(list.rows).toHaveLength(0);
			expect(requests).toHaveBeenCalledTimes(2);
			next.resolve(reply());
			await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(3));
			expect(list.rows).toHaveLength(0);
			last.resolve(reply());
			await vi.waitFor(() => expect(list.rows).toHaveLength(1));
			const name = list.rows[0].querySelector("a");
			expect(name.textContent).toBe(unit.name);
			expect(name.href).toBeUndefined();
			expect(requests).toHaveBeenCalledTimes(3);
		} finally {
			updateActivity(null);
			requests.mockRestore();
		}
	});
	it("protects visit membership and requires new review when a checked catalog changes", async () => {
		const { bindBulk, pickTarget, updateBulk } = await import("../dashboard/bulk.js");
		const a = board("a"),
			b = board("b");
		const { view } = setup(a);
		view.selected = undefined;
		view.found.add("saved");
		view.model = { ...operator, devices: [a, b] };
		const run = vi.fn<Parameters<typeof bindBulk>[1]>().mockResolvedValue([]);
		const render = () => updateBulk(view, view.model.devices);
		bindBulk(render, run);
		render();
		const menu = control("#bulk-action");
		menu.value = [...groupActions(view.model.devices, view.pending).keys()][0];
		menu.onchange();
		await control("#bulk-all").onclick();
		expect(updateBulk(view, [b])?.checked.size).toBe(1);
		expect(updateBulk(view, [])?.checked.size).toBe(0);
		expect(render()?.checked.size).toBe(0);
		await control("#bulk-all").onclick();
		await control("#bulk-review").onclick();
		expect(control("#bulk-dialog").open).toBe(true);
		view.model.devices = [b, { ...a, actions: b.actions }];
		await control("#bulk-run").onclick();
		expect(run).not.toHaveBeenCalled();
		expect(control("#bulk-warning").hidden).toBe(false);
		await control("#bulk-back").onclick();
		expect([...(render()?.checked.keys() ?? [])]).toEqual(["b"]);
		pickTarget(b, false);
		expect(render()?.checked.size).toBe(0);
		pickTarget(b, true);
		await control("#bulk-review").onclick();
		await control("#bulk-run").onclick();
		await control("#bulk-run").onclick();
		expect(run).toHaveBeenCalledExactlyOnceWith([b], upgrade.id);
		expect([...view.found]).toEqual(["saved"]);
		expect(control("#bulk-summary").textContent).toContain("Queued on 1 of 1");
		updateBulk({ ...view, visitKey: "other" }, [a, b]);
		expect(control("#bulk-result").hidden).toBe(true);
	});
	it("keeps bulk selection and results on the list where the action starts", async () => {
		const { bindBulk, updateBulk } = await import("../dashboard/bulk.js");
		const a = board("a"),
			b = board("b");
		const { view } = setup(a);
		view.selected = undefined;
		view.found.add(a.id);
		view.model = { ...operator, devices: [a, b] };
		let review = false;
		const render = () => updateBulk(view, review ? [a] : [a, b], review);
		const run = vi.fn<Parameters<typeof bindBulk>[1]>().mockResolvedValue([]);
		bindBulk(render, run);
		const select = async () => {
			render();
			const menu = control("#bulk-action");
			menu.value = [...groupActions([a], view.pending).keys()][0];
			menu.onchange();
			await control("#bulk-all").onclick();
			await control("#bulk-review").onclick();
		};
		await select();
		expect(render()?.checked.size).toBe(2);
		review = true;
		expect(render()).toBeUndefined();
		expect(control("#bulk-dialog").open).toBe(false);
		await select();
		await control("#bulk-run").onclick();
		expect(run).toHaveBeenCalledExactlyOnceWith([a], upgrade.id);
		expect(control("#bulk-result").hidden).toBe(false);
		review = false;
		render();
		expect(control("#bulk-result").hidden).toBe(true);
		review = true;
		render();
		expect(control("#bulk-result").hidden).toBe(false);
		await control("#bulk-dismiss").onclick();
		expect([...view.found]).toEqual([a.id]);
	});
	it("dismisses only a fully confirmed batch 10 seconds after its last success", async () => {
		const { bindBulk, trackRun, updateBulk } = await import("../dashboard/bulk.js");
		const a = board("a"),
			b = board("b");
		const { view } = setup(a);
		view.selected = undefined;
		view.model = { ...operator, devices: [a, b] };
		const render = () => updateBulk(view, view.model.devices);
		const result = control("#bulk-result");
		const start = async (skip = false) => {
			bindBulk(render, async () => {
				trackRun(a, "first");
				if (skip) return [{ device: b, reason: "Skipped" }];
				trackRun(b, "second");
				return [];
			});
			render();
			const menu = control("#bulk-action");
			menu.value = [...groupActions(view.model.devices, view.pending).keys()][0];
			menu.onchange();
			await control("#bulk-all").onclick();
			await control("#bulk-review").onclick();
			await control("#bulk-run").onclick();
		};
		const success = {
			type: "menu" as const,
			state: "succeeded" as const,
			label: upgrade.label,
			tracked: true,
		};
		vi.useFakeTimers();
		try {
			await start();
			a.run = { ...success, id: "first" };
			b.run = { ...success, id: "second", state: "running" };
			render();
			vi.advanceTimersByTime(12_000);
			expect(result.hidden).toBe(false);
			b.run = { ...success, id: "second" };
			render();
			vi.advanceTimersByTime(5000);
			render();
			vi.advanceTimersByTime(4999);
			expect(result.hidden).toBe(false);
			vi.advanceTimersByTime(1);
			expect(result.hidden).toBe(true);
			render();
			expect(result.hidden).toBe(true);

			// A new selection must cancel the previous batch's pending timeout.
			await start();
			vi.advanceTimersByTime(5000);
			for (const report of [
				{ ...success, id: "second", state: "failed" as const },
				{ ...success, id: "second", tracked: false },
				{ ...success, id: "second", tracked: false, type: "quick" as const },
				{ ...success, id: "unrelated" },
			]) {
				b.run = report;
				await start();
				vi.advanceTimersByTime(12_000);
				expect(result.hidden).toBe(false);
			}
			await start(true);
			vi.advanceTimersByTime(12_000);
			expect(result.hidden).toBe(false);
			await control("#bulk-dismiss").onclick();
			expect(result.hidden).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
	it("keeps zero distinct from indeterminate progress and clears a finished job", async () => {
		const { updateProgress, actionStatus } = await import("../dashboard/actions.js");
		const meter = new Control();
		const bar = meter as unknown as Parameters<typeof updateProgress>[0];
		const run = {
			id: crypto.randomUUID(),
			type: "menu" as const,
			label: "Upgrade",
			state: "running" as const,
			tracked: true,
		};
		const d = { ...device, run };
		for (const fields of [
			{ id: undefined },
			{ id: "invalid" },
			{ type: undefined },
			{ type: "unknown" },
		])
			expect(validSnapshot({ ...operator, devices: [{ ...d, run: { ...run, ...fields } }] })).toBe(
				false,
			);
		for (const percent of [0, 73, 100]) {
			const current = { ...d, run: { ...run, percent } };
			expect(validSnapshot({ ...operator, devices: [current] })).toBe(true);
			expect(actionStatus(current, true)).toBe("Upgrade · " + percent + "%");
			expect(actionStatus(current)).toBe("Upgrade · Running · " + percent + "%");
			updateProgress(bar, current);
			expect(bar.hidden).toBe(false);
			expect(bar.value).toBe(percent);
		}
		for (const percent of [-1, 101, null, 1.5, "42"])
			expect(validSnapshot({ ...operator, devices: [{ ...d, run: { ...run, percent } }] })).toBe(
				false,
			);
		updateProgress(bar, d);
		expect(bar.hidden).toBe(false);
		expect(meter.removeAttribute).toHaveBeenCalledWith("value");
		for (const state of ["failed", "unconfirmed", "expired", "cancelled", "succeeded"] as const) {
			updateProgress(bar, { ...d, run: { ...run, state } });
			expect(bar.hidden).toBe(true);
		}
		updateProgress(bar, undefined);
		expect(bar.hidden).toBe(true);
	});
	it("targets the listed device and rechecks the visit, catalog and availability on submit", async () => {
		const { bindActions, openActions, updateActions, actionStatus } =
			await import("../dashboard/actions.js");
		const quick = { id: "pulse", label: "Ring bell", type: "quick" as const };
		const task = { id: "test", label: "Run test", type: "menu" as const };
		const actions = { revision: "A".repeat(26), items: [quick, task] };
		const d = { ...device, actions };
		const { view, change } = setup(d);
		view.selected = undefined;
		view.model = { ...operator, devices: [{ ...d, id: "other" }, d] };
		bindActions(() => view, change);
		const dialog = control("#row-actions");
		const choice = control("#row-choice");
		const submit = () => control("#row-action").onsubmit({ preventDefault: vi.fn() });
		openActions(view, d);
		expect(choice.value).toBe(task.id);
		await control("#row-cancel").onclick();
		submit();
		expect(change).not.toHaveBeenCalled();
		for (const replacement of [
			{ ...d, online: false },
			{ ...d, pending: true },
			{ ...d, displayName: "Different name" },
			{ ...d, actions: { ...actions, revision: "B".repeat(26) } },
			{
				...d,
				run: {
					id: crypto.randomUUID(),
					type: "menu" as const,
					state: "queued" as const,
					label: task.label,
				},
			},
		]) {
			openActions(view, d);
			expect(dialog.open).toBe(true);
			view.model.devices[1] = replacement;
			submit();
			expect(dialog.open).toBe(false);
			view.model.devices[1] = d;
		}
		openActions(view, d);
		view.visitKey = "new visit";
		submit();
		openActions(view, d);
		updateActions(null);
		expect(dialog.open).toBe(false);
		openActions(view, d);
		choice.value = quick.id;
		submit();
		expect(change).not.toHaveBeenCalled();
		choice.value = task.id;
		submit();
		submit();
		expect(change).toHaveBeenCalledTimes(1);
		expect(change).toHaveBeenCalledWith(d, "run", {
			...reviewedIdentity,
			action: task.id,
			revision: actions.revision,
		});
		expect(
			actionStatus({
				...d,
				actions: null,
				run: { id: crypto.randomUUID(), type: "quick", state: "succeeded", label: task.label },
			}),
		).toBe("Run test · Request accepted");
		expect(
			actionStatus({
				...d,
				run: {
					id: crypto.randomUUID(),
					type: "menu" as const,
					state: "succeeded",
					label: task.label,
				},
			}),
		).toBe("Run test · Request accepted");
	});
	it("keeps an action only for the same device, visit and current registration", async () => {
		const { bindActions, updateActions } = await import("../dashboard/actions.js");
		const quick = { id: "pulse", label: "Ring bell", type: "quick" as const };
		const actions = {
			revision: "A".repeat(26),
			items: [quick, { id: "test", label: "Run test", type: "menu" as const }],
		};
		const selected = { ...device, actions };
		const { view, change } = setup(selected);
		const menu = control("#action-choice");
		const submit = () => control("#run-action").onsubmit({ preventDefault: vi.fn() });
		bindActions(() => view, change);
		updateActions(view);
		expect(control("#actions").hidden).toBe(false);
		expect(quickAction(selected)).toEqual(quick);
		expect(quickAction({ ...selected, pending: true })).toBeUndefined();
		expect(quickAction(device)).toBeUndefined();
		menu.value = "pulse";
		submit();
		expect(change).not.toHaveBeenCalled();
		updateActions({ ...view, selected: { ...selected, actions: { ...actions, items: [quick] } } });
		expect(control("#actions").hidden).toBe(true);
		updateActions(view);
		expect(canRun({ ...selected, online: false })).toBe(false);
		expect(
			canRun({
				...selected,
				run: { id: crypto.randomUUID(), type: "menu" as const, state: "sent", label: "Run test" },
			}),
		).toBe(false);
		expect(validSnapshot({ ...operator, devices: [selected] })).toBe(true);
		expect(
			validSnapshot({
				...operator,
				devices: [{ ...selected, actions: { ...actions, items: [{ id: "../", label: "Bad" }] } }],
			}),
		).toBe(false);
		menu.value = "test";
		menu.onchange();
		view.selected = { ...selected, id: "b" };
		submit();
		expect(change).not.toHaveBeenCalled();
		view.selected = selected;
		updateActions(view);
		menu.value = "test";
		view.selected = { ...selected, actions: { ...actions, revision: "B".repeat(26) } };
		submit();
		expect(change).not.toHaveBeenCalled();
		menu.value = "test";
		menu.onchange();
		updateActions(view);
		submit();
		expect(change).toHaveBeenCalledWith(view.selected, "run", {
			...reviewedIdentity,
			action: "test",
			revision: "B".repeat(26),
		});
		updateActions(null);
		expect(control("#actions").hidden).toBe(true);
	});
	it("checks the visible line, current pin and deadlines even before the next redraw", async () => {
		const selected = { ...device, session: ssh };
		const { view } = setup(selected);
		const copy = control("#ssh-copy").onclick;
		page.hidden = true;
		await copy();
		page.hidden = false;
		view.selected = {
			...selected,
			ssh: { fingerprint: "replacement", pinned: false, changed: true },
		};
		await copy();
		view.selected = selected;
		view.now = 31_000;
		await copy();
		view.now = 1000;
		control("#ssh-line").value = "outdated";
		await copy();
		expect(writeText).not.toHaveBeenCalled();
		panel.updateSsh(view);
		writeText.mockResolvedValueOnce(undefined);
		await copy();
		expect(writeText).toHaveBeenCalledWith(connectionLine(operator, selected, 1000, true, false));
		expect(control("#ssh-result").textContent).toBe("Copied.");
		writeText.mockImplementationOnce(async () => {
			view.fresh = false;
			throw new Error("denied");
		});
		await copy();
		expect(control("#ssh-line").select).not.toHaveBeenCalled();
		panel.updateSsh(view);
		expect(control("#ssh-line").value).toBe("");
	});
	it("explains a fingerprint mismatch without revealing the reported one", () => {
		const reported = "SHA256:reported";
		const { view, change } = setup({
			...device,
			ssh: { fingerprint: reported, pinned: false, changed: false },
		});
		view.model = { ...operator, admin: true };
		panel.updateSsh(view);
		control("#ssh-input").value = "SHA256:old";
		control("#ssh-form").onsubmit({ preventDefault: vi.fn() });
		expect(change).not.toHaveBeenCalled();
		expect(control("#ssh-problem").textContent).toContain("the key the device reports now");
		expect(control("#ssh-problem").textContent).not.toContain(reported);
		expect(control("#ssh-input").value).toBe("SHA256:old");
	});
	it("does not put a failed pin on a replacement fingerprint", () => {
		const pin = { fingerprint: "SHA256:old", pinned: false, changed: false };
		const { view, change } = setup({ ...device, ssh: pin });
		view.model = { ...operator, admin: true };
		panel.updateSsh(view);
		control("#ssh-input").value = pin.fingerprint;
		control("#ssh-form").onsubmit({ preventDefault: vi.fn() });
		view.selected = { ...device, ssh: { ...pin, fingerprint: "SHA256:new" } };
		panel.updateSsh(view);
		change.mock.calls[0][3]?.("Old fingerprint");
		expect(control("#ssh-problem").hidden).toBe(true);
		expect(control("#error").textContent).toBe("Old fingerprint");
	});
	it.each([true, false])("follows only the acknowledged terminal (same lease %s)", async (same) => {
		const selected = {
			...device,
			ssh: { fingerprint: "SHA256:verified", pinned: true, changed: false, terminal: true },
		};
		const { view, change } = setup(selected);
		const lease = crypto.randomUUID();
		const id = same ? lease : crypto.randomUUID();
		const terminalUrl = "https://term-" + id + ".example.test/";
		const assign = vi.fn();
		vi.stubGlobal("location", { assign });
		change.mockImplementationOnce(async () => {
			view.selected = { ...selected, session: { ...ssh, id, terminalUrl, sshConnection: null } };
			panel.updateSsh(view);
			expect(assign).not.toHaveBeenCalled();
			return { ok: true as const, lease };
		});
		await control("#terminal-open").onclick();
		panel.updateSsh(view);
		expect(assign.mock.calls).toEqual(same ? [[terminalUrl]] : []);
		expect(control("#terminal-options").hidden).toBe(false);
		expect(control("#native-toggle").disabled).toBe(true);
		expect(control("#ssh-note").textContent).toContain("Stop access");
		view.selected = selected;
		panel.updateSsh(view);
		expect(control("#native-toggle").disabled).toBe(false);
		await control("#native-toggle").onclick();
		expect(control("#ssh-form").hidden).toBe(false);
	});
	it("rejects a stale form and routes errors according to the current selection", () => {
		const { view, change } = setup(device);
		void control("#native-toggle").onclick();
		const submit = () => control("#ssh-form").onsubmit({ preventDefault: vi.fn() });
		const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
		control("#ssh-input").value = key;
		panel.updateSsh(view);
		expect(control("#ssh-input").value).toBe(key);
		view.selected = { ...device, id: "b" };
		submit();
		expect(change).not.toHaveBeenCalled();
		view.selected = device;
		submit();
		expect(change).toHaveBeenCalledOnce();
		const report = change.mock.calls[0][3];
		report?.("Device busy");
		expect(control("#ssh-problem").textContent).toBe("Device busy");
		view.selected = { ...device, session: { ...ssh, state: "closing" } };
		panel.updateSsh(view);
		report?.("Could not provision SSH");
		expect(control("#error").textContent).toBe("Could not provision SSH");
		view.selected = { ...device, id: "b" };
		panel.updateSsh(view);
		expect(control("#ssh-input").value).toBe("");
		report?.("Request interrupted");
		expect(control("#error").textContent).toBe("Request interrupted");
		expect(control("#ssh-problem").hidden).toBe(true);
	});
});

describe("operator responses", () => {
	it("validates all shared states and rejects a single malformed device in a list", () => {
		for (const kind of SESSION_KINDS)
			for (const state of SESSION_STATES) {
				const session = { ...web, kind, state };
				expect(validSnapshot({ ...operator, devices: [{ ...device, session }] })).toBe(true);
			}
		for (const invalid of [
			{ id: "" },
			{ online: 1 },
			{ pressedAt: "now" },
			{ ssh: { ...device.ssh, pinned: null } },
			{ ssh: { ...device.ssh, terminal: "false" } },
			{ session: { ...web, kind: "other" } },
			{ session: { ...web, state: "unknown" } },
			{ session: { ...web, expires: null } },
			{ session: { ...ssh, sshConnection: [] } },
		]) {
			const data = { ...operator, devices: [device, { ...device, ...invalid }] };
			expect(() => decodeResponse(JSON.stringify({ data }), true, validSnapshot)).toThrow(
				"Unexpected response",
			);
		}
		expect(() => decodeResponse(JSON.stringify({ data: operator }), true, isAck)).toThrow(
			"Unexpected response",
		);
		expect(() => decodeResponse('{"data":{"ok":true}}', true, validSnapshot)).toThrow(
			"Unexpected response",
		);
	});
	it("accepts list and action envelopes and preserves service errors", () => {
		expect(decodeResponse(JSON.stringify({ data: operator }), true, validSnapshot)).toEqual(
			operator,
		);
		expect(decodeResponse('{"data":{"ok":true}}', true, isAck)).toEqual({ ok: true });
		expect(() => decodeResponse('{"error":"Device changed"}', false, isAck)).toThrow(
			"Device changed",
		);
		expect(() => decodeResponse('{"error":{}}', false, validSnapshot)).toThrow(
			"Service unavailable",
		);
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
			expect(() => decodeResponse(body, true, validSnapshot)).toThrow("Unexpected response");
		expect(() => decodeResponse("<html>gateway</html>", false, isAck)).toThrow(
			"Unexpected response",
		);
		expect(() => decodeResponse('{"data":{"ok":false}}', true, isAck)).toThrow(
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

it("confines browser and native launch targets to their own ready SSH leases", () => {
	const id = crypto.randomUUID();
	const h = "ssh-" + id + ".example.test";
	const d = {
		...device,
		ssh: { ...device.ssh!, terminal: true },
		session: { ...ssh, id, sshConnection: { hostname: h, hostKey } },
	};
	const command = connectionLine(operator, d, 1000, true, false);
	expect(command).toContain("nixstasis-support@" + h);
	expect(command).toContain("KnownHostsCommand=/bin/echo %h " + hostKey);
	expect(command).toContain("StrictHostKeyChecking=yes");
	expect(command).toContain("IdentityAgent=none");
	expect(command).toContain(
		"cloudflared access login --quiet https://" + h + "/ >/dev/null && ssh",
	);
	const render = (hostname: string, key: string) =>
		connectionLine(
			operator,
			{ ...d, session: { ...d.session, sshConnection: { hostname, hostKey: key } } },
			1000,
			true,
			false,
		);
	for (const key of [hostKey + "\n", hostKey + "' bad", "bad"]) expect(render(h, key)).toBe("");
	for (const bad of [
		h + "/path",
		h + ";other",
		h + "\n",
		h + "@evil.test",
		"ssh-" + crypto.randomUUID() + ".example.test",
		h + ":22",
	])
		expect(render(bad, hostKey)).toBe("");
	const url = "https://term-" + id + ".example.test/";
	const ready = { ...d, session: { ...d.session, sshConnection: null, terminalUrl: url } };
	expect(terminalUrl(operator, ready, 1000)).toBe(url);
	expect(terminalUrl(operator, ready, 100000)).toBe("");
	expect(terminalUrl({ ...operator, ssh: false }, ready, 1000)).toBe("");
	expect(
		terminalUrl(
			operator,
			{ ...ready, session: { ...ready.session, terminalUrl: url + "other" } },
			1000,
		),
	).toBe("");
});

describe("device list launches", () => {
	const id = "22571c38-b33e-423d-a0be-e8ed36123e7c";
	const lease = webId;
	const unit = { ...device, id, ssh: { ...device.ssh!, terminal: true } };
	const job = {
		id,
		action: "open" as const,
		scope: operator.scope,
		visitKey: operator.review.key,
		email: operator.email,
		at: 1000,
	};
	const model = { ...operator, devices: [unit] };
	it("offers both routes only with SSH permission and a verified terminal key", () => {
		expect(launchChoice(model, unit)).toBe("choose");
		expect(launchChoice({ ...model, ssh: false }, unit)).toBe("open");
		expect(launchChoice(model, { ...unit, web: false })).toBe("terminal");
		expect(launchChoice(model, device)).toBe("open");
		for (const flags of [{ changed: true }, { pinned: false }, { terminal: false }]) {
			expect(launchChoice(model, { ...unit, ssh: { ...unit.ssh, ...flags } })).toBe("open");
		}
		for (const overrides of [
			{ online: false },
			{ pending: true },
			{ session: web },
			{ session: ssh },
		]) {
			expect(launchChoice(model, { ...unit, ...overrides })).toBeUndefined();
		}
	});
	it("rechecks the current operator, scope, device and capabilities before creating access", () => {
		expect(launchDevice(model, job)).toBe(unit);
		expect(launchDevice({ ...model, issuedAt: 2000 }, job)).toBe(unit);
		expect(() =>
			launchDevice({ ...model, review: { ...model.review, key: "b".repeat(64) } }, job),
		).toThrow();
		expect(() => launchDevice({ ...model, email: "new@example.test" }, job)).toThrow();
		expect(() => launchDevice({ ...model, scope: "other" }, job)).toThrow();
		expect(() => launchDevice({ ...model, devices: [] }, job)).toThrow();
		expect(() => launchDevice({ ...model, ssh: false }, { ...job, action: "terminal" })).toThrow();
	});
	it("follows only the requested lease, route and verified destination", () => {
		const current = { ...unit, session: { ...web, id: lease } };
		const ready = { ...operator, devices: [current] };
		expect(browserUrl(ready, launchDevice(ready, job, lease), 1000)).toBe(web.url);
		for (const changes of [
			{ id: "another" },
			{ kind: "ssh" as const },
			{ expires: 500 },
			{ state: "closing" as const },
			{ state: "busy" as const },
		]) {
			const updated = { ...current, session: { ...current.session, ...changes } };
			expect(() => launchDevice({ ...ready, devices: [updated] }, job, lease)).toThrow();
		}
		const terminalUrl = "https://term-" + lease + ".example.test/";
		const t = { ...unit, session: { ...ssh, id: lease, terminalUrl, sshConnection: null } };
		expect(browserUrl(operator, t, 1000)).toBe(terminalUrl);
		expect(browserUrl({ ...operator, ssh: false }, t, 1000)).toBe("");
		expect(browserUrl(operator, t, 92000)).toBe("");
	});
	it("waits for refreshed readiness but rejects expired leases and malformed links", () => {
		const d = { ...unit, session: { ...web, id: lease } };
		const ready = { ...operator, now: 30995, devices: [d] };
		expect(browserUrl(ready, launchDevice(ready, job, lease, 31015), 31015)).toBe("");
		expect(() => launchDevice(ready, job, lease, web.expires)).toThrow();
		d.session.url = "http://unit.example.test/";
		expect(() => launchDevice(ready, job, lease, 31015)).toThrow();
	});
	it("consumes tab-local setup once and leaves no action in the URL", () => {
		const store = new Map<string, string>();
		const tab = {
			opener: {},
			sessionStorage: {
				setItem: (k: string, v: string) => store.set(k, v),
				getItem: (k: string) => store.get(k),
				removeItem: (k: string) => store.delete(k),
			},
			location: { replace: vi.fn() },
		};
		try {
			vi.stubGlobal("sessionStorage", tab.sessionStorage);
			vi.stubGlobal("window", { open: () => tab });
			openTab(operator, unit, "terminal");
			expect(tab.opener).toBeNull();
			expect(tab.location.replace).toHaveBeenCalledWith("/connect/");
			expect(takeLaunch()).toMatchObject({ id, action: "terminal", visitKey: model.review.key });
			expect(() => takeLaunch()).toThrow();
			vi.stubGlobal("window", { open: () => null });
			expect(() => openTab(operator, unit, "open")).toThrow(/Allow new tabs/);
			expect(store.size).toBe(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

it("validates activity and filters feedback independently of the latest device action", async () => {
	const { validActivity } = await import("../dashboard/api.js");
	const { duration, feedback, matchesActivity } = await import("../dashboard/outcome.js");
	const run = {
		deviceId: crypto.randomUUID(),
		id: crypto.randomUUID(),
		deviceName: "Warehouse",
		mac: "00:11:22:33:44:55",
		actor: "team@example.com",
		state: "failed",
		queued: 1000,
		started: 1500,
		finished: 6500,
		label: "APT upgrade",
		exitCode: 100,
		type: "menu",
		tracked: true,
	} as const;
	const data = { scope: "lab", email: run.actor, entries: [run] };
	expect(validActivity(data)).toBe(true);
	for (const fields of [
		{ deviceId: "invalid" },
		{ state: "stopped" },
		{ actor: 42 },
		{ queued: null },
		{ deviceName: null },
	])
		expect(validActivity({ ...data, entries: [{ ...run, ...fields }] })).toBe(false);
	for (const q of ["apt", "WAREHOUSE", "00:11", "team@", "exit 100"])
		expect(matchesActivity(run, q, "failed")).toBe(true);
	expect(duration(run)).toBe("5 sec");
	expect(feedback({ ...run, exitCode: undefined })).toBe("");
	expect(feedback(run)).toBe("Exit 100");
	const zero = { ...run, exitCode: 0 };
	expect(feedback(zero)).toBe("Exit 0");
	expect(matchesActivity(zero, "exit 0", "failed")).toBe(true);
	expect(matchesActivity(run, "", "succeeded")).toBe(false);
	expect(matchesActivity({ ...run, state: "running" }, "", "pending")).toBe(true);
	expect(matchesActivity({ ...run, state: "unconfirmed", busy: true }, "", "pending")).toBe(false);
	expect(matchesActivity({ ...run, state: "succeeded", tracked: false }, "", "accepted")).toBe(
		true,
	);
	expect(matchesActivity({ ...run, state: "succeeded" }, "", "accepted")).toBe(false);
});
