/** @fileoverview Dashboard entry point. Coordinate polling, writes and local expiry. */

import logo from "../server/priv/static/images/logo.svg?url";
import { fetchDevices, postAction } from "./dashboard/api.js";
import { bindActions, updateActions } from "./dashboard/actions.js";
import { bindControls } from "./dashboard/controls.js";
import { bindDialog, closeDialog, revalidateDecision } from "./dashboard/dialog.js";
import { bindSsh, updateSsh } from "./dashboard/ssh.js";
import { announce, el, message } from "./dashboard/dom.js";
import {
	canStop,
	deviceHash,
	LIGHT_LOCK,
	lightHolder,
	lit,
	lockKey,
	name,
	nextExpiry,
} from "./dashboard/state.js";
import { loadVisit, saveVisit } from "./dashboard/visit.js";
import { render, showOperator, unavailable, updateTimes } from "./dashboard/views.js";

/** @import {Action, Device, Snapshot} from "./src/operator.ts" */
/** @typedef {typeof getView} GetView */
/** @typedef {typeof change} Change */
/** @typedef {typeof mark} Mark */
/** @import {Pending, View} from "./dashboard/state.js" */
/** @import {Visit} from "./dashboard/visit.js" */

const POLL_MS = 5000;
const TICK_MS = 1000;
/** @type {Pending} */
const pending = new Map();
/** @type {Set<string>} */
const completed = new Set();
/** @type {Snapshot|null} */
let model = null;
/** @type {Visit|undefined} */
let visit;
/** @type {{visit:Visit, device:string, flash:string}|undefined} */
let started;
/** @type {number|undefined} */
let poll;
/** @type {AbortController|undefined} */
let inflight;
let sentAt = 0;
let expiry = Infinity;
let fresh = false;

/**
 * Estimate server time from the request send time.
 * Charge the entire list round trip against device deadlines. Slow reads must
 * never extend an acknowledgement or lease.
 * @param {Snapshot} snapshot Latest successful read.
 * @return {number} Conservative server time.
 */
function serverTime(snapshot) {
	return snapshot.now + (performance.now() - sentAt);
}

/**
 * Read the selected device and dashboard state at one instant.
 * @return {View|null} Dashboard state with one consistent clock reading.
 */
function getView() {
	if (!model || !visit) return null;
	const selected = model.devices.find((d) => deviceHash(d) === location.hash);
	const now = serverTime(model);
	return { ...visit, model, selected, now, pending, fresh };
}

/**
 * Recompute the next transition on every render, ignoring elapsed deadlines.
 * @return {void}
 */
function redraw() {
	const view = getView();
	if (!view) return;
	expiry = nextExpiry(view.model.devices, view.now);
	render(view);
	updateSsh(view);
	updateActions(view);
	revalidateDecision(view);
}

/**
 * Update tab-local confirmations and stop an active light when its device is found.
 * @param {Device} d Confirmed device.
 * @param {boolean} add Whether to add or undo the confirmation.
 * @return {void}
 */
function mark(d, add) {
	const view = getView();
	if (!view) return;
	const { found, now } = view;
	if (add) found.add(d.id);
	else found.delete(d.id);
	const saved = saveVisit(view);
	announce(name(d) + (add ? " added to this visit." : " removed from this visit."));
	if (add && !pending.has(LIGHT_LOCK) && canStop(d, now))
		void change(d, "stop", { flash: d.flash.id });
	else redraw();
	if (!saved) message("error", "This visit is only available until you reload the page.");
}

/**
 * Serialize conflicting writes, route errors to the initiating control and refresh the list.
 * @param {Device} d Target device.
 * @param {Action} action Requested operation.
 * @param {Record<string,string>} input Operation-specific fields.
 * @param {(reason:string) => void} [report] Override the page error destination.
 * @return {Promise<void>} Resolves after requesting a replacement snapshot.
 */
async function change(d, action, input, report = (reason) => message("error", reason)) {
	const key = lockKey(d.id, action);
	if (pending.has(key)) return;
	pending.set(key, action);
	const owner = visit;
	const trackFlash = action === "flash" && owner && !owner.found.has(d.id);
	let failure;
	message("error");
	redraw();
	try {
		const flash = await postAction(d.id, action, input);
		if (trackFlash && flash) started = { visit: owner, device: d.id, flash };
	} catch (error) {
		failure = error instanceof Error ? error.message : "Device action failed.";
	}
	completed.add(key);
	await refresh();
	if (failure && visit === owner) report(failure);
}

/**
 * Supersede older reads. Release completed writes only after a fresh snapshot,
 * even if another write or manual refresh cancels this request.
 * @return {Promise<void>} Resolves after reconciliation or cancellation.
 */
async function refresh() {
	clearTimeout(poll);
	inflight?.abort();
	const controller = new AbortController();
	inflight = controller;
	const sent = performance.now();
	el("refresh").setAttribute("aria-busy", "true");
	try {
		const data = await fetchDevices(controller.signal);
		if (controller.signal.aborted) return;
		for (const key of completed) pending.delete(key);
		completed.clear();
		const nextVisit = loadVisit(data, visit);
		if (nextVisit !== visit) {
			closeDialog();
			message("error");
		}
		visit = nextVisit;
		model = data;
		fresh = !document.hidden;
		sentAt = sent;
		const now = serverTime(data);
		for (const d of data.devices) {
			if (lit(d, now)) visit.tried.add(d.id);
		}
		showOperator(data);
		redraw();
		// A confirmation may have arrived while the start request held the lock.
		// Only stop the request this tab started, even if another poll superseded ours.
		const request = started;
		started = undefined;
		if (request?.visit === visit && visit.found.has(request.device)) {
			const d = data.devices.find((item) => item.id === request.device);
			if (d && canStop(d, now, request.flash)) void change(d, "stop", { flash: request.flash });
		}
	} catch (error) {
		if (controller.signal.aborted) return;
		model = null;
		fresh = false;
		updateSsh(null);
		updateActions(null);
		closeDialog();
		unavailable(error instanceof Error ? error.message : "Service unavailable");
	} finally {
		if (!controller.signal.aborted) {
			el("refresh").setAttribute("aria-busy", "false");
			const view = getView();
			const anyLight = view && !!lightHolder(view.model.devices, view.now);
			if (!document.hidden) poll = setTimeout(refresh, anyLight ? TICK_MS : POLL_MS);
		}
	}
}

el("brand", HTMLImageElement).src = logo;
bindDialog(getView, mark, change);
bindSsh(getView, change);
bindActions(getView, change);
bindControls(getView, mark, change, redraw);
el("refresh").onclick = () => {
	message("error");
	void refresh();
};
document.addEventListener("visibilitychange", () => {
	clearTimeout(poll);
	fresh = false;
	closeDialog();
	redraw();
	if (!document.hidden) void refresh();
});
setInterval(() => {
	if (document.hidden) return;
	const view = getView();
	if (!view) return;
	if (view.now >= expiry) redraw();
	else updateTimes(view);
}, TICK_MS);
void refresh();
