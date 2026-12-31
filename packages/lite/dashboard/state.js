/** @fileoverview Pure dashboard decisions. All times are server epoch milliseconds. */

import { ipLiteral } from "../src/operator.ts";
import { minute, onlineWindow, readyWindow, leaseHost, validPath } from "../src/constants.ts";
import { isPending } from "./outcome.js";
import { publicKey } from "../src/keys.ts";

/** @import {Action, Device, Session, Snapshot} from "../src/operator.ts" */
/** @typedef {Map<string,Action>} Pending */

/**
 * @typedef {Object} View
 * @property {Snapshot} model
 * @property {Device|undefined} selected
 * @property {number} now
 * @property {boolean} fresh
 * @property {boolean} dark Active color scheme, including the system preference.
 * @property {Pending} pending
 * @property {Set<string>} found
 * @property {Set<string>} [savingReview] Membership writes awaiting a reply.
 * @property {Set<string>} [cleared] Previous selection available for undo.
 * @property {string} visitKey
 */

/**
 * Keeps the account readable while profile information loads or is unavailable.
 * @param {Snapshot} model Verified operator and permissions.
 * @param {import("../src/operator.ts").Profile|null} profile Optional display labels.
 * @return {{user:string,scope:string,initials:string}} Header labels and avatar.
 */
export function operatorLabels(model, profile) {
	const user = profile?.fullName?.trim() || model.email.split("@")[0];
	const scope = profile?.scopeName?.trim() || model.scope;
	const parts = user.split(/\s+/u);
	const initials =
		parts.length > 1
			? Array.from(parts[0])[0] + Array.from(parts[parts.length - 1])[0]
			: Array.from(user).slice(0, 2).join("");
	return { user, scope, initials: initials.toUpperCase() };
}

/**
 * @param {Device} d Device under review in a single or bulk action picker.
 * @return {string} Target identity that survives unrelated heartbeat updates.
 */
export function actionTarget(d) {
	return JSON.stringify([d.id, d.mac, d.host, name(d), d.actions]);
}

/**
 * @param {Snapshot} model Snapshot the operator reviewed.
 * @param {Device} d Reviewed device with a registered catalog.
 * @param {string} action Selected local ID.
 * @return {Record<string,string>} Confirmation fields for one action request.
 */
export function runInput(model, d, action) {
	if (!d.actions) throw new Error("Review the device actions again.");
	return {
		key: model.review.key,
		mac: d.mac,
		host: d.host ?? "",
		name: name(d),
		action,
		revision: d.actions.revision,
	};
}

/**
 * @param {Device} device Reported image references.
 * @param {boolean} dark Active dashboard theme.
 * @return {string|null} The current image digest or null for the built-in illustration.
 */
export function deviceIconHash(device, dark) {
	return dark ? (device.darkIconHash ?? device.iconHash) : device.iconHash;
}

const SECOND = 1000;

/**
 * @param {string} id Device ID.
 * @return {string} Shared lock for access changes.
 */
export function accessLock(id) {
	return "access:" + id;
}

/**
 * @param {string} id Device ID.
 * @return {string} Shared lock for enrollment and naming changes.
 */
export function adminLock(id) {
	return "admin:" + id;
}

/**
 * Groups mutually exclusive writes across both views.
 * @param {string} id Device ID.
 * @param {Action} action Requested operation.
 * @return {string} Lock for concurrent requests on a device.
 */
export function lockKey(id, action) {
	switch (action) {
		case "run":
			return "run:" + id;
		case "rename":
		case "approve":
		case "reject":
			return adminLock(id);
		default:
			return accessLock(id);
	}
}

/**
 * @param {Device} d Device in the current snapshot.
 * @return {boolean} Whether a registered action can be requested.
 */
export function canRun(d) {
	if (!usable(d) || !d.actions) return false;
	return !d.run || (!d.run.busy && !isPending(d.run));
}

/**
 * @param {Device} d Listed device.
 * @return {string} Operator-facing name.
 */
export function name(d) {
	return d.displayName || d.label || d.name || d.mac;
}

/**
 * @param {Device} d Listed device.
 * @return {string} Detail route.
 */
export function deviceHash(d) {
	return "#device/" + encodeURIComponent(d.id);
}

/**
 * @param {number} timestamp Event time.
 * @param {number} now Current time.
 * @return {string} Relative age or calendar date.
 */
export function age(timestamp, now) {
	const seconds = Math.max(0, Math.floor((now - timestamp) / SECOND));
	if (seconds < 60) return seconds + " sec ago";
	if (seconds < 3600) return Math.floor(seconds / 60) + " min ago";
	if (seconds < 86400) return Math.floor(seconds / 3600) + " hr ago";
	return new Date(timestamp).toLocaleDateString();
}

/**
 * @param {Device} d Listed device.
 * @return {boolean} Whether the device is approved and online.
 */
export function usable(d) {
	return d.online && !d.pending;
}

/**
 * @param {Device} d Listed device.
 * @return {boolean} Whether an approved device has yet to check in and report its details.
 */
export function connecting(d) {
	return !d.pending && !d.lastSeen;
}

/**
 * @param {Device} d Listed device.
 * @return {boolean} Whether a web reservation can start.
 */
export function canOpen(d) {
	return usable(d) && d.web && !d.session;
}

/**
 * @param {Device} d Listed device.
 * @param {string} query Search text.
 * @param {string} filter Selected status.
 * @return {boolean} Whether both filters include this device.
 */
export function matchesFilter(d, query, filter) {
	const term = query.trim().toLowerCase();
	return (
		([d.displayName, d.name, d.mac, d.label, d.host, d.uplink?.interface].some((v) =>
			v?.toLowerCase().includes(term),
		) ||
			(!!d.uplink && d.uplink.ip.includes(ipLiteral(term) ?? term))) &&
		(filter === "all" ||
			(filter === "online" && usable(d)) ||
			(filter === "pending" && d.pending) ||
			(filter === "sessions" && !!d.session))
	);
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @return {d is Device & {pressedAt:number}} Whether the button can still identify this device.
 */
export function pressed(d, now) {
	return d.pressedAt != null && now < d.pressedAt + minute;
}

/**
 * @param {Device} d Listed device.
 * @return {string} Enrollment or connectivity label.
 */
export function deviceStatus(d) {
	if (d.pending) return "Pending";
	if (connecting(d)) return "Connecting";
	return d.online ? "Online" : "Offline";
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @return {string} Highest-priority identification cue for a row.
 */
export function rowStatus(d, now) {
	if (pressed(d, now)) return "Button pressed";
	if (usable(d) && d.sharedIp) return "Shared public IP";
	return deviceStatus(d);
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @param {boolean=} confirmed Whether the device is in this visit.
 * @return {string} Identification guidance for device details.
 */
export function deviceHint(d, now, confirmed = false) {
	if (pressed(d, now)) return "Button pressed · " + age(d.pressedAt, now);
	if (d.pending) return "Waiting for approval.";
	if (connecting(d)) return "Waiting for first check-in.";
	if (confirmed) return "Added for review.";
	return "";
}

/**
 * The visit editor shows all devices so operators can add and remove selections.
 * @param {string} hash Dashboard route.
 * @return {{review:boolean, selecting:boolean}} Visit-only filter and checkbox mode.
 */
export function visitList(hash) {
	return { review: hash === "#review", selecting: hash === "#review/select" };
}

/**
 * @param {boolean} confirmed Already added to this visit.
 * @param {"devices"|"review"|"detail"} page Current dashboard page.
 * @return {string} Stable visit control independent of press and action timing.
 */
export function visitAction(confirmed, page) {
	if (page === "devices" && confirmed) return "In review";
	return confirmed ? "Remove from review" : "Add for review";
}

/**
 * @param {Device[]} devices Filtered list.
 * @param {boolean} review Whether the operator is reviewing this visit.
 * @param {number=} saved Total saved selections, including devices outside the page.
 * @return {{online:number, text:string}} Status count and display text.
 */
export function listCount(devices, review, saved = devices.length) {
	const online = devices.filter(usable).length;
	if (review) {
		const noun = saved === 1 ? "device" : "devices";
		const text =
			devices.length < saved
				? `Showing ${devices.length} of ${saved} saved ${noun}`
				: `${saved} ${noun} for review`;
		return { online, text };
	}
	const waiting = devices.filter((d) => d.pending).length;
	const text = online + (online === 1 ? " device" : " devices") + " online";
	return { online, text: text + (waiting ? " · " + waiting + " pending" : "") };
}

/**
 * @param {boolean} review Whether the operator is reviewing this visit.
 * @param {number} total Number of devices before filtering.
 * @param {number=} saved Total saved selections.
 * @return {string} Explanation for an empty list.
 */
export function emptyMessage(review, total, saved = 0) {
	if (review && saved) return "Your saved devices are outside the current device list.";
	if (review) return "No devices added for review yet.";
	return total ? "No matches. Try another name or filter." : "No devices have checked in yet.";
}

/**
 * @param {Device} d Listed device.
 * @return {boolean} Whether an administrator may revoke while cleanup finishes.
 */
export function canRevoke(d) {
	return !d.pending && (!d.session || d.session.state === "closing");
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @return {boolean} Whether both readiness and the lease are current.
 */
export function freshSession(d, now) {
	return (
		usable(d) &&
		d.session?.state === "ready" &&
		now < d.lastSeen + readyWindow &&
		now < d.session.expires
	);
}

/**
 * Remove the address and match from every view of a stale snapshot, including search and ranking.
 * @param {Device} d Device from the last successful poll.
 * @param {number} now Estimated server time.
 * @param {boolean} fresh Whether this tab has a current snapshot.
 * @return {Device} Device safe to display during this render.
 */
export function currentNetwork(d, now, fresh) {
	if (fresh && usable(d) && now <= d.lastSeen + onlineWindow) return d;
	return d.uplink || d.sharedIp ? { ...d, uplink: null, sharedIp: false } : d;
}

/**
 * Skips elapsed deadlines, including transitions already reflected by this render.
 * @param {Device[]} devices Listed devices.
 * @param {number} now Render time.
 * @return {number} Next state transition, or Infinity if none remain.
 */
export function nextExpiry(devices, now) {
	let next = Infinity;
	for (const d of devices) {
		if (pressed(d, now)) next = Math.min(next, d.pressedAt + minute);
		const cutoff = d.lastSeen + onlineWindow + 1;
		if ((d.uplink || d.sharedIp) && cutoff > now) next = Math.min(next, cutoff);
		if (d.session && d.session.state !== "closing" && d.session.expires > now) {
			next = Math.min(next, d.session.expires);
			if (freshSession(d, now)) next = Math.min(next, d.lastSeen + readyWindow);
		}
	}
	return next;
}

/**
 * Returns the destination of a current, owned HTTPS session.
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @return {string|undefined} Safe web destination for the ready owner.
 */
export function readyUrl(d, now) {
	const s = d.session;
	if (s?.kind !== "web" || !s.id || !s.url || !freshSession(d, now)) return;
	try {
		const url = new URL(s.url);
		if (
			leaseHost(url.hostname, "web", s.id) &&
			validPath(url.pathname) &&
			s.url === "https://" + url.hostname + url.pathname
		)
			return url.href;
	} catch {
		return;
	}
}

/**
 * Allows an identified reservation to be closed until the server reports it closing.
 * A slow read can put the conservative local clock ahead of the server.
 * @param {Session|null} session Last confirmed reservation.
 * @return {session is Session & {id:string}} Whether the operator can still ask the Worker to close it.
 */
export function canClose(session) {
	return !!session?.id && session.state !== "closing";
}

/**
 * @param {Device} d Listed device.
 * @param {Action|undefined} action Outstanding access write.
 * @return {Session["kind"]} Current or requested access kind.
 */
export function accessKind(d, action) {
	return (
		d.session?.kind ??
		(action === "ssh" || action === "terminal" || action === "pin-ssh" ? "ssh" : "web")
	);
}

/**
 * Describes a pending access change or the current reservation.
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @param {Action|undefined} action Outstanding access write.
 * @param {string|undefined} url Validated destination.
 * @param {boolean} fresh Whether the visible tab has a current snapshot.
 * @return {string} Access summary for either session kind.
 */
export function accessStatus(d, now, action, url, fresh) {
	const s = d.session;
	if (!fresh && s?.state === "ready") return "Checking access…";
	if (!s) {
		if (action === "pin-ssh") return "Pinning host key…";
		if (action) return "Requesting access…";
		if (!canOpen(d)) return "Unavailable";
		return d.failed ? "Connection failed" : "";
	}
	if (action === "close" || s.state === "closing") return "Closing…";
	if (s.expires <= now) return "Checking access…";
	if (s.state === "busy") return "In use by another operator";
	if (s.state === "checking") return "Waiting for Cloudflare Access…";
	if (freshSession(d, now)) {
		const end = new Date(s.expires).toLocaleTimeString();
		if (s.kind === "ssh") return "Ready · Expires " + end;
		return url ? "Expires " + end : "Link unavailable";
	}
	if (d.failed) return "Connection failed";
	return s.state === "creating" ? "Preparing access…" : "Waiting for device…";
}

/**
 * Returns the SSH action the operator may take now.
 * @param {Snapshot} model Current permissions.
 * @param {Device} d Selected device.
 * @return {"pin-ssh"|"ssh"|undefined} Allowed operation before checking outstanding writes.
 */
export function sshAction(model, d) {
	if (!d.ssh || !usable(d) || d.session) return;
	if (d.ssh.changed || !d.ssh.pinned) return model.admin ? "pin-ssh" : undefined;
	if (model.ssh) return "ssh";
}

/**
 * Explains which prerequisites still block the SSH workflow.
 * @param {Snapshot} model Current permissions.
 * @param {Device} d Selected device with SSH support.
 * @param {number} now Current time.
 * @param {string} line Available SSH command.
 * @param {boolean} busy Whether an access change is outstanding.
 * @return {string} Guidance for the SSH panel.
 */
export function sshNotes(model, d, now, line, busy) {
	if (!d.ssh) return "";
	const { pinned, changed } = d.ssh;
	const notes = [];
	if (changed) notes.push("Verify why the host key changed before trusting a replacement.");
	if (!pinned || changed) {
		if (!model.admin) notes.push("Ask an admin to verify and pin the host key.");
		else if (d.session) notes.push("End the current session before pinning.");
		else if (!d.online) notes.push("The device must be online to pin its host key.");
	} else if (!model.ssh) notes.push("Your account cannot request SSH access.");
	else if (d.session?.kind === "web") notes.push("End web access before requesting SSH.");
	else if (!d.session && !d.online) notes.push("SSH requires an online device.");
	else if (d.session?.terminalUrl)
		notes.push("Choose Stop access before switching from the browser terminal to Native SSH.");
	else if (freshSession(d, now) && !line && !busy) notes.push("SSH command unavailable.");
	return notes.join(" ");
}

/**
 * Rechecks permissions, the host pin and local deadlines before exposing an SSH command.
 * @param {Snapshot} model Current permissions.
 * @param {Device} d Selected device.
 * @param {number} now Current time.
 * @param {boolean} fresh Whether the snapshot is from the current visible visit.
 * @param {boolean} busy Whether an access change is outstanding.
 * @return {string} Copyable OpenSSH command, empty when unavailable.
 */
export function connectionLine(model, d, now, fresh, busy) {
	const s = d.session;
	if (
		!fresh ||
		busy ||
		!model.ssh ||
		!d.ssh?.pinned ||
		d.ssh.changed ||
		s?.kind !== "ssh" ||
		!s.id ||
		s.terminalUrl ||
		!s.sshConnection ||
		!freshSession(d, now)
	)
		return "";
	// Only interpolate a lease-bound DNS name and a canonical Ed25519 key into shell text.
	const { hostname, hostKey } = s.sshConnection;
	if (!leaseHost(hostname, "ssh", s.id) || !publicKey(hostKey)) return "";
	return [
		'test -f "${lite_dir:?Generate a key in this terminal first}/key" &&',
		"cloudflared access login --quiet https://" + hostname + "/ >/dev/null &&",
		'ssh -F /dev/null -i "$lite_dir/key"',
		"-o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o ClearAllForwardings=yes",
		"-o HostKeyAlgorithms=ssh-ed25519 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/dev/null -o GlobalKnownHostsFile=/dev/null",
		"-o 'KnownHostsCommand=/bin/echo %h " + hostKey + "'",
		"-o 'ProxyCommand=cloudflared access ssh --hostname %h'",
		"nixstasis-support@" + hostname,
	].join(" ");
}

/**
 * Allows one terminal line ending from the clipboard. Preserves all key bytes.
 * @param {string} value Textarea input.
 * @return {string|null} One line, or null for unsafe input.
 */
export function singleLine(value) {
	const line = value.replace(/\r?\n$/, "");
	return /private key|[\r\n\u2028\u2029]/i.test(line) ? null : line;
}

/**
 * @param {"pin-ssh"|"ssh"} action Allowed operation.
 * @param {string} input Pasted key or independently obtained fingerprint.
 * @param {string} fingerprint Device-reported host key fingerprint.
 * @return {Record<string,string>|null} Canonical action fields, or null on mismatch.
 */
export function sshRequest(action, input, fingerprint) {
	const value = singleLine(input);
	if (action === "pin-ssh")
		// Only the algorithm name ignores case. The digest is Base64, where case matters.
		return value?.trim().replace(/^sha256:/i, "SHA256:") === fingerprint ? { fingerprint } : null;
	const key = publicKey(value);
	return key ? { publicKey: key } : null;
}

/**
 * @param {Device} d Listed device.
 * @return {import("../src/operator.ts").Catalog["items"][number]|undefined} The single quick choice advertised by an approved device, if present.
 */
export function quickAction(d) {
	return d.pending ? undefined : d.actions?.items.find((item) => item.type === "quick");
}

/**
 * @param {Snapshot} model Verified role.
 * @param {Device} d Current device.
 * @param {number} now Server time.
 * @return {string} Only a ready, pinned terminal may navigate.
 */
export function terminalUrl(model, d, now) {
	const s = d.session;
	if (
		!model.ssh ||
		!d.ssh?.terminal ||
		!d.ssh.pinned ||
		d.ssh.changed ||
		!freshSession(d, now) ||
		!s?.id ||
		s.kind !== "ssh" ||
		!s.terminalUrl
	)
		return "";
	const url = s.terminalUrl;
	if (!url.startsWith("https://") || !url.endsWith("/")) return "";
	return leaseHost(url.slice("https://".length, -1), "term", s.id) ? url : "";
}
