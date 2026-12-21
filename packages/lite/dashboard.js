/** @fileoverview Dashboard entry point. Coordinate polling, writes and local expiry. */

import { macAddress } from "./src/constants.ts";
import { bindTheme } from "./dashboard/theme.js";
import { fetchDevices, fetchProfile, postAction } from "./dashboard/api.js";
import { bindActions, updateActions } from "./dashboard/actions.js";
import { dispatch } from "./dashboard/batch.js";
import { loadPhoto } from "./dashboard/graph.js";
import { bindBulk, updateBulk, trackRun } from "./dashboard/bulk.js";
import { bindControls } from "./dashboard/controls.js";
import { bindDialog, closeDialog, revalidateDecision } from "./dashboard/dialog.js";
import { bindRename, updateRename } from "./dashboard/rename.js";
import { bindSsh, updateSsh } from "./dashboard/ssh.js";
import { announce, el, message } from "./dashboard/dom.js";
import { deviceHash, lockKey, name, nextExpiry } from "./dashboard/state.js";
import { editVisit, loadVisit } from "./dashboard/visit.js";
import { render, showOperator, unavailable, updateTimes } from "./dashboard/views.js";

/** @import {Action, Device, Snapshot} from "./src/operator.ts" */
/** @typedef {typeof getView} GetView */
/** @typedef {typeof change} Change */
/** @typedef {typeof runBatch} RunBatch */
/** @typedef {typeof mark} Mark */
/** @import {Pending, View} from "./dashboard/state.js" */
/** @import {Visit, VisitEdit} from "./dashboard/visit.js" */

const search = el("search", HTMLInputElement);
const POLL_MS = 5000;
const TICK_MS = 1000;
/** @type {Pending} */
const pending = new Map();
/** @type {Set<string>} */
const completed = new Set();
/** @type {Snapshot|null} */
let model = null;
/** @type {import("./src/operator.ts").Profile|null} */
let profile = null;
const connectPhoto = el("connect-photo", HTMLButtonElement);

/** Detach the old account's photo permission action before accepting new data. */
function clearProfile() {
	profile = null;
	connectPhoto.hidden = true;
	connectPhoto.onclick = null;
}
/** @type {Visit|undefined} */
let visit;
/** @type {number|undefined} */
let poll;
/** @type {AbortController|undefined} */
let inflight;
let sentAt = 0;
let expiry = Infinity;
let fresh = false;
let dark = false;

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
	return { ...visit, model, selected, now, pending, fresh, dark };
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
	updateRename(view);
	updateSsh(view);
	updateActions(view);
	revalidateDecision(view);
}

/**
 * Save the review selection without sending a device command.
 * @param {Device} d Selected device.
 * @param {boolean} add Whether to include this device.
 * @return {void}
 */
function mark(d, add) {
	void updateVisit(
		{ id: d.id, add },
		name(d) + (add ? " added for review." : " removed from review."),
	);
}

/**
 * Announce confirmed changes and reconcile the list after concurrent edits.
 * @param {VisitEdit} edit Selection change.
 * @param {string} status Screen reader announcement.
 * @return {Promise<void>} Resolves after saving and reconciling this list.
 */
async function updateVisit(edit, status) {
	if (!model || !visit || !fresh) return;
	const owner = visit;
	message("error");
	const saving = editVisit(owner, edit);
	redraw();
	try {
		await saving;
		if (visit === owner) announce(status);
	} catch (error) {
		if (visit === owner)
			message(
				"error",
				"Could not confirm your review list change. " +
					(error instanceof Error ? error.message : "Refresh and try again."),
			);
	}
	if (visit !== owner) return;
	redraw();
	if (!owner.savingReview.size) await refresh();
}

/**
 * Serialize conflicting writes, route errors to the initiating control and refresh the list.
 * @param {Device} d Target device.
 * @param {Action} action Requested operation.
 * @param {Record<string,string>} input Operation-specific fields.
 * @param {(reason:string) => void} [report] Override the page error destination.
 * @return {Promise<Awaited<ReturnType<typeof postAction>>|undefined>} Acknowledgement for this visit.
 */
async function change(d, action, input, report = (reason) => message("error", reason)) {
	const key = lockKey(d.id, action);
	if (pending.has(key)) return;
	pending.set(key, action);
	const owner = visit;

	let failure, ack;
	message("error");
	redraw();
	try {
		ack = await postAction(d.id, action, input);
	} catch (error) {
		failure = error instanceof Error ? error.message : "Device action failed.";
	}
	completed.add(key);
	await refresh();
	if (failure && visit === owner) report(failure);
	return visit === owner ? ack : undefined;
}

/**
 * Lock all reviewed devices before starting requests. Reconcile the group with
 * one fresh read so individual responses cannot abort each other's refresh.
 * @param {Device[]} targets Validated checkbox selection.
 * @param {string} action Shared registered action ID.
 * @return {Promise<import("./dashboard/batch.js").Failure[]>} Requests without a positive acknowledgement.
 */
async function runBatch(targets, action) {
	const owner = visit;
	const keys = targets.map((device) => lockKey(device.id, "run"));
	for (const key of keys) pending.set(key, "run");
	message("error");
	redraw();
	try {
		return await dispatch(
			targets,
			action,
			() => (visit === owner ? getView() : null),
			postAction,
			(d, id) => {
				if (visit === owner) trackRun(d, id);
			},
		);
	} finally {
		for (const key of keys) completed.add(key);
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
	inflight?.abort();
	const controller = new AbortController();
	inflight = controller;
	const sent = performance.now();
	el("refresh").setAttribute("aria-busy", "true");
	try {
		const data = await fetchDevices(controller.signal, pendingLookup());
		if (controller.signal.aborted) return;
		for (const key of completed) pending.delete(key);
		completed.clear();
		const nextVisit = loadVisit(data, visit);
		if (nextVisit !== visit) {
			closeDialog();
			message("error");
		}
		if (!model || visit !== nextVisit || model.issuedAt !== data.issuedAt) {
			clearProfile();
			// Refresh once per Access session without delaying device polling.
			void fetchProfile().then((result) => {
				if (
					visit !== nextVisit ||
					!model ||
					model.issuedAt !== data.issuedAt ||
					result?.email !== model.email ||
					result.scope !== model.scope
				)
					return;
				profile = result;
				showOperator(model, profile);
				if (result.entraPhotos) {
					void loadPhoto(
						result.entraPhotos,
						result.email,
						connectPhoto,
						() => profile === result,
						(photo) => {
							if (profile !== result || !model) return;
							result.fullName ??= photo.name;
							result.avatarJpeg = photo.jpeg;
							showOperator(model, result);
						},
					);
				}
			});
		}
		visit = nextVisit;
		model = data;
		fresh = !document.hidden;
		sentAt = sent;
		showOperator(data, profile);
		redraw();
	} catch (error) {
		if (controller.signal.aborted) return;
		model = null;
		clearProfile();
		fresh = false;
		updateSsh(null);
		updateRename(null);
		updateActions(null);
		updateBulk(null);
		closeDialog();
		unavailable(error instanceof Error ? error.message : "Service unavailable");
	} finally {
		if (!controller.signal.aborted) {
			el("refresh").setAttribute("aria-busy", "false");
			if (!document.hidden) poll = setTimeout(refresh, POLL_MS);
		}
	}
}

/** Only send a complete MAC when the local list can omit an approval candidate. */
function pendingLookup() {
	const query = search.value.trim();
	return model?.admin && model.limited && macAddress.test(query) ? query : "";
}

search.addEventListener("input", () => {
	if (pendingLookup()) void refresh();
});
bindTheme((next) => {
	if (next === dark) return;
	dark = next;
	redraw();
});
bindDialog(getView, change);
bindSsh(getView, change);
bindRename(getView, change);
bindActions(getView, change);
bindBulk(redraw, runBatch);
bindControls(getView, mark, change, redraw);
el("clear-visit").onclick = () => {
	if (visit?.cleared) void updateVisit("undo", "Review list restored.");
	else void updateVisit("clear", "Review list cleared. Undo is available.");
};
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
