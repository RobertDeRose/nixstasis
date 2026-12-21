/** @fileoverview Transient bulk selection, independent of saved visit membership. */
import { describeRun, submissionOnly } from "./outcome.js";
import { groupActions, sameTarget } from "./batch.js";
import { el, text } from "./dom.js";
import { name } from "./state.js";

/** @import {RunBatch} from "../dashboard.js" */
/** @import {View} from "./state.js" */
/** @import {Device} from "../src/operator.ts" */
/** @import {Group} from "./batch.js" */

const menu = el("bulk-action", HTMLSelectElement);
const bar = el("bulk-bar");
const all = el("bulk-all", HTMLButtonElement);
const review = el("bulk-review", HTMLButtonElement);
const dialog = el("bulk-dialog", HTMLDialogElement);
const confirm = el("bulk-run", HTMLButtonElement);
const result = el("bulk-result");
/** @type {Map<string, Device>} */
const checked = new Map();
/** @type {Group|undefined} */
let active;
let owner = "";
let sending = false;
// Count every reviewed target, including requests that never returned a run ID.
/** @type {{size:number, review:boolean}|undefined} */
let batch;
let reviewing = false;
/** @type {ReturnType<typeof setTimeout>|undefined} */
let dismissTimer;
/** @type {Map<string,string>} Device ID to the precise run acknowledged for this group. */
const tracked = new Map();

/** Prevent an earlier success from hiding a later result. */
function cancelDismissal() {
	clearTimeout(dismissTimer);
	dismissTimer = undefined;
}

/** Retire the current notification and stop following its requests. */
function dismissResult() {
	cancelDismissal();
	batch = undefined;
	tracked.clear();
	result.hidden = true;
}

/** Clear transient targets on cancel, navigation or loss of a fresh view. */
function reset() {
	if (dialog.open) dialog.close();
	checked.clear();
	active = undefined;
	menu.value = "";
	bar.hidden = true;
}

/**
 * Avoid rebuilding the native picker during polls unless choices or counts change.
 * @param {Map<string,Group>} groups Registrations shared by the current rows.
 */
function options(groups) {
	const sorted = [...groups].sort(
		([, a], [, b]) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
	);
	const labels = new Set();
	const duplicates = new Set();
	for (const [, { label }] of sorted) {
		if (labels.has(label)) duplicates.add(label);
		labels.add(label);
	}
	const choices = sorted.map(([key, { id, label, devices }]) => {
		const title = duplicates.has(label) ? label + " (" + id + ")" : label;
		return { key, title: title + " · " + devices.length };
	});
	const signature = JSON.stringify(choices);
	if (menu.dataset.choices === signature) return;
	menu.dataset.choices = signature;
	const value = menu.value;
	menu.replaceChildren(new Option("Bulk actions", ""));
	for (const { key, title } of choices) menu.add(new Option(title, key));
	menu.value = groups.has(value) ? value : "";
}

/**
 * Restrict selection to visible devices. A changed target invalidates an open
 * confirmation, even if another device with the same name just appeared.
 * @param {View|null} view Current operator snapshot.
 * @param {Device[]} [devices] Devices eligible for selection on this page, before action checks.
 * @param {boolean} [inReview] Keep Review selections separate from Devices.
 * @return {{devices:Device[], checked:Map<string,Device>}|undefined} Checkbox mode and eligible rows.
 */
export function updateBulk(view, devices, inReview = false) {
	if (reviewing !== inReview) {
		reset();
		reviewing = inReview;
	}
	if (view && view.visitKey !== owner) {
		reset();
		dismissResult();
		owner = view.visitKey;
	}
	result.hidden = !devices || batch?.review !== reviewing;
	if (view && !result.hidden) renderProgress(view);
	if (!view?.fresh || !devices) {
		reset();
		menu.hidden = true;
		return;
	}
	const groups = groupActions(devices, view.pending);
	// Keep the selection controls usable even when a filter leaves zero matches.
	if (active && menu.value && !groups.has(menu.value)) {
		groups.set(menu.value, { ...active, devices: [] });
	}
	active = groups.get(menu.value);
	options(groups);
	menu.hidden = !groups.size;
	menu.disabled = sending;
	bar.hidden = !active;
	if (!active) return;
	const available = new Map(active.devices.map((d) => [d.id, d]));
	for (const [id, original] of checked) {
		if (!sameTarget(original, available.get(id))) {
			checked.delete(id);
			if (dialog.open) {
				confirm.disabled = true;
				el("bulk-warning").hidden = false;
			}
		}
	}
	text(el("bulk-label"), active.label);
	all.disabled = !available.size;
	text(all, checked.size && checked.size === available.size ? "Deselect all" : "Select all");
	text(review, "Review (" + checked.size + ")");
	review.disabled = !checked.size;
	return { devices: active.devices, checked };
}

/**
 * @param {Device} device Target selected by the operator.
 * @param {string} [reason] Per-device error detail.
 * @return {HTMLLIElement} Plain text, including the MAC for duplicate names.
 */
function deviceLine(device, reason) {
	const item = document.createElement("li");
	text(item, name(device) + " · " + device.mac + (reason ? " — " + reason : ""));
	return item;
}

/**
 * @param {Device} device Row from the current snapshot.
 * @param {boolean} include Requested checkbox state.
 */
export function pickTarget(device, include) {
	if (!active?.devices.includes(device) || dialog.open) return;
	if (include) checked.set(device.id, device);
	else checked.delete(device.id);
}

/**
 * @param {() => void} redraw Revalidate rows against the current snapshot.
 * @param {RunBatch} run Submit a confirmed set and reconcile it once.
 */
export function bindBulk(redraw, run) {
	menu.onchange = () => {
		if (dialog.open) dialog.close();
		checked.clear();
		dismissResult();
		redraw();
	};
	el("bulk-cancel").onclick = () => {
		reset();
		redraw();
		menu.focus();
	};
	all.onclick = () => {
		if (!active) return;
		if (checked.size === active.devices.length) checked.clear();
		else for (const d of active.devices) checked.set(d.id, d);
		redraw();
	};
	review.onclick = () => {
		redraw();
		if (!active || !checked.size || sending || document.hidden) return;
		const count = checked.size + (checked.size === 1 ? " device" : " devices");
		text(el("bulk-title"), "Run " + active.label + " on " + count + "?");
		text(el("bulk-id"), active.id);
		el("bulk-targets").replaceChildren(...Array.from(checked.values(), (d) => deviceLine(d)));
		confirm.disabled = false;
		el("bulk-warning").hidden = true;
		dialog.showModal();
	};
	el("bulk-back").onclick = () => dialog.close();
	el("bulk-dismiss").onclick = dismissResult;
	confirm.onclick = async () => {
		redraw();
		if (!dialog.open || confirm.disabled || !active || !checked.size || sending || document.hidden)
			return;
		const { id, label } = active;
		const targets = [...checked.values()];
		const key = owner;
		reset();
		batch = { size: targets.length, review: reviewing };
		sending = true;
		el("bulk-progress").hidden = true;
		text(el("bulk-summary"), "Sending " + label + " to " + targets.length + "…");
		const errors = el("bulk-errors");
		errors.replaceChildren();
		el("bulk-dismiss").hidden = true;
		try {
			const request = run(targets, id);
			result.scrollIntoView({ block: "nearest" });
			const failures = await request;
			if (key !== owner) return;
			const queued = targets.length - failures.length;
			text(
				el("bulk-summary"),
				label +
					" · Queued on " +
					queued +
					" of " +
					targets.length +
					(targets.length === 1 ? " device." : " devices.") +
					(failures.length ? " Check the devices below before retrying." : ""),
			);
			errors.replaceChildren(...failures.map(({ device, reason }) => deviceLine(device, reason)));
		} finally {
			sending = false;
			el("bulk-dismiss").hidden = false;
			redraw();
		}
	};
}

/** @param {Device} device Reviewed target.
 * @param {string} id Worker-issued request ID.
 */
export function trackRun(device, id) {
	tracked.set(device.id, id);
}

/** @param {View} view Current scoped snapshot, independent of search filters. */
function renderProgress(view) {
	el("bulk-progress").hidden = !tracked.size || sending;
	if (!tracked.size || sending) return;
	let done = 0,
		failed = 0,
		accepted = 0,
		unknown = 0;
	const rows = [];
	for (const [id, request] of tracked) {
		const device = view.model.devices.find((d) => d.id === id);
		const run = device?.run?.id === request ? device.run : null;
		const row = document.createElement("li");
		row.dataset.outcome = run?.state ?? "unconfirmed";
		const menu =
			device?.actions?.items.some((item) => item.label === run?.label && item.type === "menu") ??
			true;
		if (!run || ["unconfirmed", "expired", "cancelled"].includes(run.state)) unknown++;
		else if (run.state === "failed") failed++;
		else if (run.state === "succeeded") {
			if (submissionOnly(run, menu)) accepted++;
			else done++;
		}
		text(
			row,
			(device ? name(device) + " · " + device.mac : "Device unavailable") +
				" — " +
				(run ? describeRun(run, menu) : "Check action history"),
		);
		rows.push(row);
	}
	// Polls must not restart the ten seconds after the last confirmed success.
	if (done !== batch?.size) cancelDismissal();
	else dismissTimer ??= setTimeout(dismissResult, 10_000);

	const waiting = tracked.size - done - failed - accepted - unknown;
	text(
		el("bulk-totals"),
		[
			done + " completed",
			failed + " failed",
			waiting + " pending",
			accepted ? accepted + " accepted" : "",
			unknown ? unknown + " unconfirmed" : "",
		]
			.filter(Boolean)
			.join(" · "),
	);
	const list = el("bulk-jobs");
	const signature = JSON.stringify(rows.map((row) => row.textContent));
	if (list.dataset.content !== signature) {
		list.dataset.content = signature;
		list.replaceChildren(...rows);
	}
}
