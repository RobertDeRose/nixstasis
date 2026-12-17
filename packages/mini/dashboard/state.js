/** @fileoverview Pure dashboard decisions. All times are server epoch milliseconds. */

import { minute, readyWindow } from "../src/constants.ts";
import { publicKey } from "../src/keys.ts";

/** @typedef {{id: string, state: "queued"|"flashing"|"stopping"|"failed", expires: number}} Flash */
/** @typedef {{fingerprint: string, pinned: boolean, changed: boolean}} HostKey */
/**
 * @typedef {Object} Session
 * @property {string|null} id
 * @property {"web"|"ssh"} kind
 * @property {"creating"|"waiting"|"ready"|"closing"|"busy"} state
 * @property {number} expires
 * @property {string|null} url
 * @property {string|null} sshConnection
 */
/**
 * @typedef {Object} Device
 * @property {string} id
 * @property {string} name
 * @property {string} mac
 * @property {string|null} label
 * @property {string|null} host
 * @property {number} lastSeen
 * @property {number|null} pressedAt
 * @property {boolean} pending
 * @property {boolean} online
 * @property {boolean} sharedIp
 * @property {boolean} identify
 * @property {boolean} web
 * @property {boolean} failed
 * @property {Flash|null} flash
 * @property {HostKey|null} ssh
 * @property {Session|null} session
 */
/**
 * @typedef {Object} Snapshot
 * @property {number} now
 * @property {string} email
 * @property {string} scope
 * @property {boolean} admin
 * @property {boolean} ssh
 * @property {boolean} limited
 * @property {Device[]} devices
 */
/** @typedef {"approve"|"reject"|"open"|"close"|"flash"|"stop"|"pin-ssh"|"ssh"} Action */
/** @typedef {(device: Device, action: Action, input: Record<string,string>) => Promise<void>} Change */
/** @typedef {Map<string,Action>} Pending */

/**
 * @typedef {Object} View
 * @property {Snapshot} model
 * @property {Device|undefined} selected
 * @property {number} now
 * @property {boolean} fresh
 * @property {Pending} pending
 * @property {Set<string>} found
 * @property {Set<string>} tried
 * @property {string} visitKey
 */
/** @typedef {() => View|null} GetView */
/** @typedef {(d: Device, add: boolean) => void} Mark */

const SECOND = 1000;
export const LIGHT_LOCK = "light";

/**
 * Groups mutually exclusive writes across both views.
 * @param {string} id Device ID.
 * @param {Action} action Requested operation.
 * @return {string} Scope-wide light lock or device-specific lock.
 */
export function lockKey(id, action) {
	switch (action) {
		case "flash":
		case "stop":
			return LIGHT_LOCK;
		case "approve":
		case "reject":
			return "admin:" + id;
		default:
			return "access:" + id;
	}
}

/**
 * @param {Device} d Listed device.
 * @return {string} Operator-facing name.
 */
export function name(d) {
	return d.label || d.name || d.mac;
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
 * @param {string} value Physical label or MAC entered by the operator.
 * @return {boolean} Whether the identifier matches exactly after normalization.
 */
export function matchesLabel(d, value) {
	const normalized = value.trim().toLowerCase();
	const label = (d.label || d.name).toLowerCase();
	if (!normalized) return false;
	if (label === normalized || (/^\d{4}$/.test(normalized) && label === "ap-" + normalized))
		return true;
	const mac = (text) => text.toLowerCase().replace(/[:.\s-]/g, "");
	return mac(d.mac) === mac(normalized);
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
		[d.name, d.mac, d.label, d.host].some((v) => v?.toLowerCase().includes(term)) &&
		(filter === "all" ||
			(filter === "online" && d.online && !d.pending) ||
			(filter === "pending" && d.pending) ||
			(filter === "sessions" && !!d.session))
	);
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @return {boolean} Whether the button can still identify this device.
 */
export function pressed(d, now) {
	return d.pressedAt != null && now < d.pressedAt + minute;
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @return {boolean} Whether this light still reserves the scope.
 */
export function active(d, now) {
	return !!d.flash && d.flash.state !== "failed" && now < d.flash.expires;
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @param {boolean} tried Whether a flash was acknowledged this visit.
 * @return {string} Indicator status for the row and detail.
 */
export function lightStatus(d, now, tried) {
	if (active(d, now)) {
		if (d.flash.state === "queued") return "Queued · Waiting for device";
		if (d.flash.state === "stopping") return "Stopping…";
		return "Flashing · " + Math.ceil((d.flash.expires - now) / SECOND) + "s";
	}
	if (d.flash?.state === "failed" && d.flash.expires > now) return "Flash failed";
	return tried ? "Light off" : "";
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @return {boolean} Whether both readiness and the lease are current.
 */
export function freshSession(d, now) {
	return (
		d.online &&
		!d.pending &&
		d.session?.state === "ready" &&
		now < d.lastSeen + readyWindow &&
		now < d.session.expires
	);
}

/**
 * Skip elapsed deadlines, including transitions already reflected by this render.
 * @param {Device[]} devices Listed devices.
 * @param {number} now Render time.
 * @return {number} Next state transition, or Infinity if none remain.
 */
export function nextExpiry(devices, now) {
	let next = Infinity;
	for (const d of devices) {
		if (pressed(d, now)) next = Math.min(next, d.pressedAt + minute);
		if (d.flash && d.flash.expires > now) next = Math.min(next, d.flash.expires);
		if (d.session && d.session.state !== "closing" && d.session.expires > now) {
			next = Math.min(next, d.session.expires);
			if (freshSession(d, now)) next = Math.min(next, d.lastSeen + readyWindow);
		}
	}
	return next;
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @return {string|undefined} Safe web destination for the ready owner.
 */
export function readyUrl(d, now) {
	const s = d.session;
	if (s?.kind !== "web" || !s.id || !s.url || !freshSession(d, now)) return;
	try {
		const url = new URL(s.url);
		if (url.protocol === "https:" && !url.username && !url.password) return url.href;
	} catch {
		return;
	}
}

/**
 * A slow read can put the conservative local clock ahead of the server.
 * @param {Session|null} session Last confirmed reservation.
 * @return {boolean} Whether the operator can still ask the Worker to close it.
 */
export function canClose(session) {
	return !!session?.id && session.state !== "closing";
}

/**
 * @param {Device} d Listed device.
 * @param {number} now Current time.
 * @param {Action|undefined} action Outstanding access write.
 * @param {string|undefined} url Validated destination.
 * @return {string} Access summary for either session kind.
 */
export function accessStatus(d, now, action, url) {
	const s = d.session;
	if (!s) {
		if (action === "pin-ssh") return "Pinning host key…";
		if (action) return "Requesting access…";
		if (!d.online || !d.web || d.pending) return "Unavailable";
		return d.failed ? "Connection failed" : "";
	}
	if (action === "close" || s.state === "closing") return "Closing…";
	if (s.expires <= now) return "Checking access…";
	if (s.state === "busy") return "In use by another operator";
	if (freshSession(d, now)) {
		const end = new Date(s.expires).toLocaleTimeString();
		if (s.kind === "ssh") return "Ready · Ends " + end;
		return url ? "Ends " + end : "Link unavailable";
	}
	if (d.failed) return "Connection failed";
	return s.state === "creating" ? "Preparing access…" : "Waiting for device…";
}

/**
 * @param {Snapshot} model Current permissions.
 * @param {Device} d Selected device.
 * @return {"pin-ssh"|"ssh"|undefined} Allowed operation before checking outstanding writes.
 */
export function sshAction(model, d) {
	if (!d.ssh || !d.online || d.pending || d.session) return;
	if (d.ssh.changed || !d.ssh.pinned) return model.admin ? "pin-ssh" : undefined;
	if (model.ssh) return "ssh";
}

/**
 * @param {Snapshot} model Current permissions.
 * @param {Device} d Selected device.
 * @param {number} now Current time.
 * @param {boolean} fresh Whether the snapshot is from the current visible visit.
 * @param {boolean} busy Whether an access change is outstanding.
 * @return {string} Copyable helper input, empty when unavailable.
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
		!freshSession(d, now)
	)
		return "";
	const line = s.sshConnection;
	return typeof line === "string" && !/[\r\n\u2028\u2029]/.test(line) ? line : "";
}

/**
 * Allow one terminal line ending from the clipboard. Preserve all key bytes.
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
		return value?.startsWith("SHA256:") && value === fingerprint ? { fingerprint } : null;
	const key = publicKey(value);
	return key ? { publicKey: key } : null;
}
