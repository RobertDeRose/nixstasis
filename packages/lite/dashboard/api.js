/** @fileoverview Same-origin dashboard requests and operator response validation. */

import { deviceListLimit, expectedLimit, macAddress, uuid } from "../src/constants.ts";
import {
	activityLimit,
	historyLimit,
	parseUplink,
	validAvatar,
	validDisplayName,
	validCatalog,
	validPercent,
	NAME_SYNC_STATES,
	RUN_STATES,
	SESSION_KINDS,
	SESSION_STATES,
} from "../src/operator.ts";

/** @import {Action, Device, Profile, Snapshot} from "../src/operator.ts" */

const OPERATOR = "/api/operator";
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
 * @param {unknown} value An optional device image digest.
 * @return {boolean} Whether the icon reference is absent or a SHA-256 digest.
 */
function validIcon(value) {
	return value === null || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
}

/**
 * Checks nested fields before replacing the last complete snapshot.
 * @param {any} d Untrusted JSON device.
 * @return {d is Device} Whether the dashboard can render the device.
 */
function validDevice(d) {
	if (
		!d ||
		typeof d.id !== "string" ||
		!d.id ||
		(d.actions !== null && !validCatalog(d.actions)) ||
		(d.run !== null && !validRun(d.run)) ||
		typeof d.name !== "string" ||
		typeof d.mac !== "string" ||
		!nullableText(d.host) ||
		(d.nameSync == null
			? d.nameRevision != null
			: !NAME_SYNC_STATES.includes(d.nameSync) ||
				typeof d.nameRevision !== "string" ||
				!uuid.test(d.nameRevision)) ||
		(d.uplink !== null && (!d.online || d.pending || !parseUplink(d.uplink))) ||
		!nullableText(d.label) ||
		(d.displayName !== null && !validDisplayName(d.displayName)) ||
		!validIcon(d.iconHash) ||
		!validIcon(d.darkIconHash) ||
		(!d.iconHash && d.darkIconHash !== null) ||
		!Number.isFinite(d.lastSeen) ||
		!(d.pressedAt === null || Number.isFinite(d.pressedAt)) ||
		![d.online, d.pending, d.keyed, d.sharedIp, d.web, d.failed].every(
			(v) => typeof v === "boolean",
		)
	)
		return false;
	const { session, ssh } = d;
	return (
		(ssh === null ||
			(typeof ssh?.fingerprint === "string" &&
				typeof ssh.changed === "boolean" &&
				(ssh.terminal === undefined || typeof ssh.terminal === "boolean") &&
				typeof ssh.pinned === "boolean")) &&
		(session === null ||
			(nullableText(session?.id) &&
				Number.isFinite(session.expires) &&
				SESSION_KINDS.includes(session.kind) &&
				SESSION_STATES.includes(session.state) &&
				nullableText(session.url) &&
				(session.terminalUrl === undefined || typeof session.terminalUrl === "string") &&
				(session.sshConnection === null ||
					(typeof session.sshConnection?.hostname === "string" &&
						typeof session.sshConnection.hostKey === "string"))))
	);
}

/**
 * @param {unknown} ids Device identifiers from a Review read or edit.
 * @return {ids is string[]} Whether the list contains only UUIDs within the device limit.
 */
function validIds(ids) {
	return (
		Array.isArray(ids) &&
		ids.length <= deviceListLimit &&
		ids.every((id) => typeof id === "string" && uuid.test(id))
	);
}

/**
 * @param {any} data Untrusted JSON payload.
 * @return {data is Snapshot} Whether the entire operator snapshot is valid.
 */
export function validSnapshot(data) {
	return (
		Number.isFinite(data?.now) &&
		(data.issuedAt === undefined || (Number.isSafeInteger(data.issuedAt) && data.issuedAt > 0)) &&
		typeof data.email === "string" &&
		typeof data.scope === "string" &&
		typeof data.admin === "boolean" &&
		typeof data.ssh === "boolean" &&
		typeof data.limited === "boolean" &&
		typeof data.review?.key === "string" &&
		/^[a-f0-9]{64}$/.test(data.review.key) &&
		validIds(data.review.ids) &&
		Array.isArray(data.devices) &&
		data.devices.every(validDevice)
	);
}

/**
 * @param {any} data Untrusted JSON payload.
 * @return {data is {ok: true, lease?:string,runId?:string}} Whether the operation was acknowledged.
 */
export function isAck(data) {
	return (
		data?.ok === true &&
		(data.runId === undefined || (typeof data.runId === "string" && uuid.test(data.runId))) &&
		(data.lease === undefined || typeof data.lease === "string")
	);
}

/**
 * Decodes an operator envelope and validates its payload before use.
 * Displays only explicit API errors. Access pages and proxy responses may be HTML.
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
 * Explains how to recover from a timeout or interrupted request.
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
		response = await fetch(OPERATOR + path, {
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
 * @param {any} data Display labels from the verified operator profile.
 * @return {data is Profile} Whether the fields have the expected shape.
 */
function validProfile(data) {
	return (
		typeof data?.email === "string" &&
		typeof data.scope === "string" &&
		nullableText(data.fullName) &&
		nullableText(data.scopeName) &&
		(data.avatarJpeg === undefined || validAvatar(data.avatarJpeg)) &&
		(data.entraPhotos === undefined ||
			(uuid.test(data.entraPhotos?.tenantId) && uuid.test(data.entraPhotos?.clientId)))
	);
}

/** @return {Promise<Profile|null>} Presentation-only details, if available. */
export function fetchProfile() {
	return request("/profile", {}, validProfile).catch(() => null);
}

/**
 * Fetches and validates the operator's device list.
 * @param {AbortSignal} signal Cancel a superseded read.
 * @param {string=} pendingMac Prioritize an exact pending enrollment before truncation.
 * @return {Promise<Snapshot>} Latest operator snapshot.
 */
export function fetchDevices(signal, pendingMac = "") {
	const query = pendingMac ? "?pendingMac=" + encodeURIComponent(pendingMac) : "";
	return request("/devices" + query, { signal }, validSnapshot);
}

/**
 * Submits a device action and requires a positive acknowledgement.
 * @param {string} id Device ID.
 * @param {Action} action Operator action.
 * @param {Record<string,string>} input Action-specific fields.
 * @return {Promise<{ok:true, lease?:string,runId?:string}>} Includes a run ID or browser lease when requested.
 * @throws {Error} When the request fails or a run cannot be tracked.
 */
export function postAction(id, action, input) {
	return action === "run" ? postRun(id, input) : postDevice(id, action, input, isAck);
}

/**
 * @param {string} id Device ID.
 * @param {Record<string,string>} input Reviewed operator, device identity and catalog selection.
 * @return {Promise<{ok:true, runId:string}>} Confirmed request and its tracking ID.
 * @throws {Error} If the Worker cannot confirm a specific run.
 */
export async function postRun(id, input) {
	const ack = await postDevice(id, "run", input, isAck);
	if (!ack.runId) throw new Error("Request unconfirmed. Check Activity before retrying.");
	return { ok: true, runId: ack.runId };
}

/**
 * @template T
 * @param {string} id Device or lease ID.
 * @param {Action|"ticket"} action Operator endpoint.
 * @param {Record<string,string>} input Request fields.
 * @param {(data: unknown) => data is T} validate Endpoint response contract.
 * @return {Promise<T>} Validated response.
 */
export function postDevice(id, action, input, validate) {
	return request(
		"/devices/" + encodeURIComponent(id) + "/" + action,
		{
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Lite-Action": "1" },
			body: JSON.stringify(input),
		},
		validate,
	);
}

/**
 * @param {any} value Response with the IDs actually changed by this edit.
 * @return {value is {ids:string[]}} Whether the acknowledgement is usable for undo.
 */
function validReviewEdit(value) {
	return validIds(value?.ids);
}

/**
 * Sends only the edited IDs, including when navigating away from the dashboard.
 * @param {string} key Account and group guard from the snapshot.
 * @param {boolean} add Whether to include the IDs.
 * @param {string[]} ids Changed selection.
 * @return {Promise<{ids:string[]}>} Acknowledged IDs.
 */
export function postReview(key, add, ids) {
	return request(
		"/review",
		{
			method: "POST",
			keepalive: true,
			headers: { "Content-Type": "application/json", "X-Lite-Action": "1" },
			body: JSON.stringify({ key, add, ids }),
		},
		validReviewEdit,
	);
}

/**
 * @param {any} value Untrusted list of pre-approved devices.
 * @return {value is import("../src/operator.ts").Expected} Whether every row can be shown and removed.
 */
export function validExpected(value) {
	return (
		typeof value?.scope === "string" &&
		Array.isArray(value.devices) &&
		value.devices.length <= expectedLimit &&
		value.devices.every(
			(/** @type {any} */ row) =>
				typeof row?.mac === "string" && macAddress.test(row.mac) && Number.isFinite(row.added),
		)
	);
}

/** @return {Promise<import("../src/operator.ts").Expected>} Devices waiting to register in this scope. */
export function fetchExpected() {
	return request("/expected", {}, validExpected);
}

/**
 * @param {{scope:string, add:boolean, macs:string[], key?:string}} edit Devices to add or remove.
 * @return {Promise<import("../src/operator.ts").Expected>} The list after the edit.
 */
export function editExpected(edit) {
	return request(
		"/expected",
		{
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Lite-Action": "1" },
			body: JSON.stringify(edit),
		},
		validExpected,
	);
}

/**
 * @param {any} run Untrusted action status.
 * @return {boolean} Whether the status has valid public fields for its state.
 */
function validRun(run) {
	return (
		RUN_STATES.includes(run?.state) &&
		typeof run.label === "string" &&
		typeof run.id === "string" &&
		uuid.test(run.id) &&
		(run.type === "quick" || run.type === "menu") &&
		(run.message === undefined || (typeof run.message === "string" && run.message.length <= 96)) &&
		(run.percent === undefined ||
			(run.state === "running" && run.tracked === true && validPercent(run.percent))) &&
		(run.exitCode === undefined || Number.isInteger(run.exitCode)) &&
		(run.tracked === undefined || typeof run.tracked === "boolean") &&
		(run.busy === undefined || typeof run.busy === "boolean")
	);
}

/**
 * @param {any} row Untrusted history entry.
 * @return {boolean} Whether the run includes an actor and valid timestamps.
 */
function validEntry(row) {
	return (
		validRun(row) &&
		typeof row.actor === "string" &&
		Number.isFinite(row.queued) &&
		Math.abs(row.queued) <= 8.64e15 &&
		(row.started === null || Number.isFinite(row.started)) &&
		(row.finished === null || Number.isFinite(row.finished))
	);
}

/**
 * @param {any} value Scoped history from the Worker.
 * @return {value is import("../src/operator.ts").HistoryEntry[]} Validated rows.
 */
function validHistory(value) {
	return Array.isArray(value) && value.length <= historyLimit && value.every(validEntry);
}

/**
 * @param {string} id Approved device.
 * @param {AbortSignal} signal Cancel when selection changes.
 * @return {Promise<import("../src/operator.ts").HistoryEntry[]>} Latest requests for the device.
 */
export function fetchHistory(id, signal) {
	return request("/devices/" + encodeURIComponent(id) + "/history", { signal }, validHistory);
}

/**
 * @param {any} value Untrusted feed.
 * @return {value is import("../src/operator.ts").Activity} Whether all rows have a device and outcome.
 */
export function validActivity(value) {
	return (
		typeof value?.email === "string" &&
		typeof value.scope === "string" &&
		Array.isArray(value.entries) &&
		value.entries.length <= activityLimit &&
		value.entries.every(
			(/** @type {any} */ row) =>
				validEntry(row) &&
				typeof row.deviceId === "string" &&
				uuid.test(row.deviceId) &&
				typeof row.deviceName === "string" &&
				typeof row.mac === "string",
		)
	);
}

/**
 * @param {AbortSignal} signal Cancel when the operator leaves Activity.
 * @return {Promise<import("../src/operator.ts").Activity>} Recent requests in the current scope.
 */
export function fetchActivity(signal) {
	return request("/activity", { signal }, validActivity);
}
