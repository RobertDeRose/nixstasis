/** @fileoverview Same-origin dashboard requests and operator response validation. */

import { uuid } from "../src/constants.ts";
import {
	validCatalog,
	RUN_STATES,
	FLASH_STATES,
	SESSION_KINDS,
	SESSION_STATES,
} from "../src/operator.ts";

/** @import {Action, Device, Snapshot} from "../src/operator.ts" */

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
 * @param {any} d Untrusted JSON device.
 * @return {d is Device} Whether the dashboard can render the device.
 */
function validDevice(d) {
	if (
		!d ||
		typeof d.id !== "string" ||
		!d.id ||
		(d.actions !== null && !validCatalog(d.actions)) ||
		(d.run !== null && (!RUN_STATES.includes(d.run?.state) || typeof d.run?.label !== "string")) ||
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
				FLASH_STATES.includes(flash.state))) &&
		(ssh === null ||
			(typeof ssh?.fingerprint === "string" &&
				typeof ssh.changed === "boolean" &&
				typeof ssh.pinned === "boolean")) &&
		(session === null ||
			(nullableText(session?.id) &&
				Number.isFinite(session.expires) &&
				SESSION_KINDS.includes(session.kind) &&
				SESSION_STATES.includes(session.state) &&
				nullableText(session.url) &&
				nullableText(session.sshConnection)))
	);
}

/**
 * @param {any} data Untrusted JSON payload.
 * @return {data is Snapshot} Whether the entire operator snapshot is valid.
 */
export function validSnapshot(data) {
	return (
		Number.isFinite(data?.now) &&
		typeof data.email === "string" &&
		typeof data.scope === "string" &&
		typeof data.admin === "boolean" &&
		typeof data.ssh === "boolean" &&
		typeof data.limited === "boolean" &&
		Array.isArray(data.devices) &&
		data.devices.every(validDevice)
	);
}

/**
 * @param {any} data Untrusted JSON payload.
 * @return {data is {ok: true, flash?:string}} Whether the operation was acknowledged.
 */
export function isAck(data) {
	return (
		data?.ok === true &&
		(data.flash === undefined || (typeof data.flash === "string" && uuid.test(data.flash)))
	);
}

/**
 * Decode an operator envelope and validate its payload before use.
 * Only display explicit API errors. Access pages and proxy responses may be HTML.
 * @template T
 * @param {string} text Response body.
 * @param {boolean} ok Whether the response succeeded.
 * @param {(data: unknown) => data is T} validate Expected response shape.
 * @return {T} Validated payload.
 * @throws {Error} On service errors or malformed responses.
 */
export function decodeResponse(text, ok, validate) {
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
	/** @type {unknown} */
	const data = body?.data;
	if (!validate(data)) throw new Error(INVALID);
	return data;
}

/**
 * Explain how to recover from a timeout or interrupted request.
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
 * @template T
 * @param {string} path Operator API suffix.
 * @param {RequestInit} options Method and optional cancellation.
 * @param {(data: unknown) => data is T} validate Expected response shape.
 * @return {Promise<T>} Validated data.
 */
async function request(path, options, validate) {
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
	return decodeResponse(text, response.ok, validate);
}

/**
 * Fetch and validate the operator's device list.
 * @param {AbortSignal} signal Cancel a superseded read.
 * @return {Promise<Snapshot>} Latest operator snapshot.
 */
export function fetchDevices(signal) {
	return request("", { signal }, validSnapshot);
}

/**
 * Submit a device action and require a positive acknowledgement.
 * @param {string} id Device ID.
 * @param {Action} action Operator action.
 * @param {Record<string,string>} input Action-specific fields.
 * @return {Promise<string|undefined>} Request ID when starting a flash.
 * @throws {Error} When the Worker omits the flash ID or the action fails.
 */
export async function postAction(id, action, input) {
	const ack = await request(
		"/" + encodeURIComponent(id) + "/" + action,
		{
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Mini-Action": "1" },
			body: JSON.stringify(input),
		},
		isAck,
	);
	if (action === "flash" && !ack.flash) throw new Error(INVALID);
	return ack.flash;
}
