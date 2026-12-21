/** @fileoverview One explicit list choice opens one isolated connection tab. */
import { minute, uuid } from "../src/constants.ts";
import { canOpen, readyUrl, sshAction, terminalUrl } from "./state.js";

/** @import {Device, Snapshot} from "../src/operator.ts" */
/** @typedef {"open"|"terminal"} Route */
/** @typedef {{id:string, email:string, scope:string, visitKey:string, action:Route, at:number}} Launch */

const key = "lite.connect";

/**
 * @param {Snapshot} model Current permissions.
 * @param {Device} d Device in the list.
 * @return {Route|"choose"|undefined} Available route or a prompt to choose between routes.
 */
export function launchChoice(model, d) {
	const ssh = d.ssh?.terminal && sshAction(model, d) === "ssh";
	if (canOpen(d)) return ssh ? "choose" : "open";
	if (ssh) return "terminal";
}

/**
 * Opens the connection tab during the click, before asynchronous work. Only the new tab can consume
 * this handoff. A blocked popup cannot leave a reservation behind.
 * @param {Snapshot} model Current permissions.
 * @param {Device} d Selected device.
 * @param {Route} action Requested destination.
 */
export function openTab(model, d, action) {
	const tab = window.open("", "_blank");
	if (!tab) throw new Error("Allow new tabs for this site, then try again.");
	try {
		tab.opener = null;
		const job = {
			id: d.id,
			email: model.email,
			scope: model.scope,
			visitKey: model.review.key,
			action,
			at: Date.now(),
		};
		tab.sessionStorage.setItem(key, JSON.stringify(job));
		tab.location.replace("/connect/");
	} catch {
		tab.close();
		throw new Error("Could not prepare a new tab. Open the device name to connect instead.");
	}
}

/**
 * Consumes the selection before making any requests. Reloading or following a URL cannot start access.
 * @return {Launch} Fresh, tab-local selection.
 * @throws {Error} When the tab does not have a valid selection.
 */
export function takeLaunch() {
	const raw = sessionStorage.getItem(key);
	sessionStorage.removeItem(key);
	const job = raw && JSON.parse(raw);
	if (
		!job ||
		!uuid.test(job.id) ||
		typeof job.visitKey !== "string" ||
		!["open", "terminal"].includes(job.action) ||
		!Number.isFinite(job.at) ||
		Math.abs(Date.now() - job.at) > minute
	)
		throw new Error("Choose a device from the list to start access.");
	return job;
}

/**
 * @param {Snapshot} model Fresh operator snapshot.
 * @param {Launch} job Original selection.
 * @param {string=} lease Acknowledged reservation, if already requested.
 * @param {number=} now Server time including the list round trip.
 * @return {Device} Same operator, device and reservation throughout setup.
 * @throws {Error} If the selection has lost access or another session replaced it.
 */
export function launchDevice(model, job, lease, now = model.now) {
	const d = model.devices.find((item) => item.id === job.id);
	if (
		!d ||
		model.email !== job.email ||
		model.scope !== job.scope ||
		model.review.key !== job.visitKey
	)
		throw new Error("Device or account changed. Return to Devices.");
	if (!lease) {
		const choice = launchChoice(model, d);
		if (choice !== "choose" && choice !== job.action)
			throw new Error("Access is no longer available. Check the device in the list.");
	} else if (!matchesLease(d, lease, job.action, now)) {
		throw new Error("This session is no longer available. Check the device in the list.");
	}
	// A valid destination can age out in transit. Wait for the next heartbeat
	// only if the Worker actually supplied a usable link at snapshot time.
	if (lease && d.session?.state === "ready" && !browserUrl(model, d, model.now))
		throw new Error("Connection unavailable. Check Devices.");
	return d;
}

/**
 * @param {Device} d Current device.
 * @param {string} lease Acknowledged reservation.
 * @param {Route} action Original selection.
 * @param {number} now Server time.
 * @return {boolean} Whether this launch can still follow the reservation.
 */
export function matchesLease(d, lease, action, now) {
	const s = d.session;
	return (
		!!s &&
		s.id === lease &&
		s.kind === (action === "open" ? "web" : "ssh") &&
		s.state !== "busy" &&
		s.state !== "closing" &&
		s.expires > now
	);
}

/**
 * @param {Snapshot} model Current permissions.
 * @param {Device} d Listed device.
 * @param {number} now Conservative server time.
 * @return {string} A verified, owner-only browser destination, or empty text.
 */
export function browserUrl(model, d, now) {
	return readyUrl(d, now) || terminalUrl(model, d, now);
}
