/** @fileoverview Dashboard entry point. Coordinate polling, writes and local expiry. */

import logo from "../server/priv/static/images/logo.svg?url";
import { fetchDevices, postAction } from "./dashboard/api.js";
import { el, message } from "./dashboard/dom.js";
import { active, deviceHash, lockKey, nextExpiry } from "./dashboard/state.js";
import { bindControls, loadVisit } from "./dashboard/visit.js";
import { render, showOperator, unavailable, updateTimes } from "./dashboard/views.js";

/** @import {Action, Device, Pending, Snapshot, View} from "./dashboard/state.js" */
/** @import {Visit} from "./dashboard/visit.js" */

const POLL_MS = 5000;
const TICK_MS = 1000;
/** @type {Pending} */
const pending = new Map();
const completed = new Set();
/** @type {Snapshot|null} */
let model = null;
/** @type {Visit|undefined} */
let visit;
let poll, request, started, expiry;
let fresh = false;

/**
 * Charge the entire list round trip against device deadlines. Slow reads must
 * never extend an acknowledgement or lease.
 * @return {View|null} Dashboard state with one consistent clock reading.
 */
function getView() {
	if (!model) return null;
	const selected = model.devices.find((d) => deviceHash(d) === location.hash);
	const now = model.now + (performance.now() - started);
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
}

/**
 * @param {Device} d Target device.
 * @param {Action} action Requested operation.
 * @param {Record<string,string>} input Operation-specific fields.
 * @return {Promise<void>} Resolves after requesting a replacement snapshot.
 */
async function change(d, action, input) {
	const key = lockKey(d.id, action);
	if (pending.has(key)) return;
	pending.set(key, action);
	const owner = visit;
	message("error");
	redraw();
	try {
		await postAction(d.id, action, input);
	} catch (error) {
		if (visit !== owner) return;
		const local =
			(action === "pin-ssh" || action === "ssh") &&
			getView()?.selected?.id === d.id &&
			!el("ssh").hidden;
		message(local ? "ssh-problem" : "error", error.message);
	} finally {
		completed.add(key);
		await refresh();
	}
}

/**
 * Supersede older reads. Release completed writes only after a fresh snapshot,
 * even if another write or manual refresh cancels this request.
 * @return {Promise<void>} Resolves after reconciliation or cancellation.
 */
async function refresh() {
	clearTimeout(poll);
	request?.abort();
	const controller = new AbortController();
	request = controller;
	const sent = performance.now();
	el("refresh").setAttribute("aria-busy", "true");
	try {
		const data = await fetchDevices(controller.signal);
		if (controller.signal.aborted) return;
		for (const key of completed) pending.delete(key);
		completed.clear();
		visit = loadVisit(data, visit);
		model = data;
		fresh = !document.hidden;
		started = sent;
		const { now } = getView();
		for (const d of data.devices) {
			if (active(d, now) && d.flash.state === "flashing") visit.tried.add(d.id);
		}
		showOperator(data);
		redraw();
	} catch (error) {
		if (controller.signal.aborted) return;
		model = null;
		fresh = false;
		unavailable(error.message);
	} finally {
		if (!controller.signal.aborted) {
			el("refresh").setAttribute("aria-busy", "false");
			const view = getView();
			const flashing = view?.model.devices.some((d) => active(d, view.now));
			if (!document.hidden) poll = setTimeout(refresh, flashing ? TICK_MS : POLL_MS);
		}
	}
}

el("brand", HTMLImageElement).src = logo;
bindControls(getView, change, redraw);
el("refresh").onclick = () => {
	message("error");
	void refresh();
};
document.addEventListener("visibilitychange", () => {
	clearTimeout(poll);
	fresh = false;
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
