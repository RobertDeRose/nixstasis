/** @fileoverview Same-origin dashboard requests and operator response validation. */

/** @import {Action, Device, Snapshot} from "./state.js" */

const DEVICES = "/api/operator/devices";
const READ_TIMEOUT = 15_000;
const WRITE_TIMEOUT = 60_000;
const INVALID = "Unexpected response. Reload to check your sign-in.";

/**
 * @param {unknown} value Nullable response field.
 * @return {boolean} Whether this is a string or null.
 */
function nullableText(value) {
	return value === null || typeof value === "string";
}

/**
 * Check nested fields before replacing the last complete snapshot.
 * @param {Device} d Untrusted JSON device.
 * @return {boolean} Whether the dashboard can render the device.
 */
function validDevice(d) {
	if (
		!d ||
		typeof d.id !== "string" ||
		!d.id ||
		typeof d.name !== "string" ||
		typeof d.mac !== "string" ||
		!nullableText(d.host) ||
		!nullableText(d.label) ||
		!Number.isFinite(d.lastSeen) ||
		!(d.pressedAt === null || Number.isFinite(d.pressedAt)) ||
		![d.online, d.pending, d.sharedIp, d.identify, d.web, d.failed].every(
			(v) => typeof v === "boolean",
		)
	)
		return false;
	const { flash, session, ssh } = d;
	return (
		(flash === null ||
			(typeof flash?.id === "string" &&
				Number.isFinite(flash.expires) &&
				["queued", "flashing", "stopping", "failed"].includes(flash.state))) &&
		(ssh === null ||
			(typeof ssh?.fingerprint === "string" &&
				typeof ssh.changed === "boolean" &&
				typeof ssh.pinned === "boolean")) &&
		(session === null ||
			(nullableText(session?.id) &&
				Number.isFinite(session.expires) &&
				["web", "ssh"].includes(session.kind) &&
				["creating", "waiting", "ready", "closing", "busy"].includes(session.state) &&
				nullableText(session.url) &&
				nullableText(session.sshConnection)))
	);
}

/**
 * Only display explicit API errors. Access pages and proxy responses may be HTML.
 * @param {string} text Response body.
 * @param {boolean} ok Whether the response succeeded.
 * @param {boolean} write Whether to expect an action acknowledgement.
 * @return {Snapshot|{ok: true}} Validated payload.
 * @throws {Error} On service errors or malformed responses.
 */
export function decodeResponse(text, ok, write) {
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error(INVALID);
	}
	if (!ok) {
		throw new Error(
			typeof body?.error === "string" && body.error.trim() ? body.error : "Service unavailable",
		);
	}
	const data = body?.data;
	if (write) {
		if (data?.ok !== true) throw new Error(INVALID);
	} else if (
		!Number.isFinite(data?.now) ||
		typeof data.email !== "string" ||
		typeof data.scope !== "string" ||
		typeof data.admin !== "boolean" ||
		typeof data.ssh !== "boolean" ||
		typeof data.limited !== "boolean" ||
		!Array.isArray(data.devices) ||
		!data.devices.every(validDevice)
	) {
		throw new Error(INVALID);
	}
	return data;
}

/**
 * @param {unknown} error Transport or body read failure.
 * @param {boolean} write Whether the device may have changed.
 * @return {string} Recovery guidance without raw fetch errors.
 */
export function networkMessage(error, write) {
	const reason =
		error !== null && typeof error === "object" && "name" in error && error.name === "TimeoutError"
			? "Request timed out."
			: "Connection interrupted.";
	return (
		reason +
		(write ? " Check the device before retrying." : " Check your connection or reload to sign in.")
	);
}

/**
 * @param {string} path Operator API suffix.
 * @param {RequestInit} options Method and optional cancellation.
 * @return {Promise<Snapshot|{ok: true}>} Validated data.
 */
async function request(path, options) {
	const write = options.method === "POST";
	const timeout = AbortSignal.timeout(write ? WRITE_TIMEOUT : READ_TIMEOUT);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	let response, text;
	try {
		response = await fetch(DEVICES + path, {
			redirect: "error",
			cache: "no-store",
			credentials: "same-origin",
			referrerPolicy: "same-origin",
			...options,
			signal,
		});
		text = await response.text();
	} catch (error) {
		throw new Error(networkMessage(signal.reason ?? error, write));
	}
	return decodeResponse(text, response.ok, write);
}

/**
 * @param {AbortSignal} signal Cancel a superseded read.
 * @return {Promise<Snapshot>} Latest operator snapshot.
 */
export async function fetchDevices(signal) {
	return /** @type {Snapshot} */ (await request("", { signal }));
}

/**
 * @param {string} id Device ID.
 * @param {Action} action Operator action.
 * @param {Record<string,string>} input Action-specific fields.
 * @return {Promise<void>} Resolves on acknowledgement.
 */
export async function postAction(id, action, input) {
	await request("/" + encodeURIComponent(id) + "/" + action, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Mini-Action": "1" },
		body: JSON.stringify(input),
	});
}
