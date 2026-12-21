/** @fileoverview Run a device-advertised choice after an explicit selection. */
import { updateHistory } from "./history.js";
import { describeRun } from "./outcome.js";
import { el, text } from "./dom.js";
import { canRun, lockKey, name } from "./state.js";

/** @import {Change, GetView} from "../dashboard.js" */
/** @import {View} from "./state.js" */
/** @import {Catalog, Device} from "../src/operator.ts" */

const menu = el("action-choice", HTMLSelectElement);
const submit = el("run-selected", HTMLButtonElement);
const status = el("action-status");
const bar = el("action-progress", HTMLProgressElement);
const dialog = el("row-actions", HTMLDialogElement);
const rowMenu = el("row-choice", HTMLSelectElement);
const rowRun = el("row-run", HTMLButtonElement);
/** @type {string|undefined} */
let rowId;
/**
 * @param {import("../src/operator.ts").Device|undefined} device Current device.
 * @param {boolean} [compact] Keep the row summary short under the hostname.
 * @return {string} The last reported outcome, without script output.
 */
export function actionStatus(device, compact = false) {
	const run = device?.run;
	if (!run) return "";
	if (compact && run.state === "running")
		return run.label + " · " + (run.percent === undefined ? "Running" : run.percent + "%");
	return describeRun(
		run,
		menuItems(device).some((item) => item.label === run.label),
	);
}

/**
 * Keep a native progress control across polls. No value means indeterminate.
 * @param {HTMLProgressElement} meter Device row or detail progress bar.
 * @param {Device|undefined} device Current device from a fresh snapshot.
 */
export function updateProgress(meter, device) {
	const run = device?.run;
	meter.hidden = !run || !["queued", "sent", "running"].includes(run.state);
	if (!device || !run || meter.hidden) {
		meter.removeAttribute("value");
		meter.removeAttribute("aria-label");
		return;
	}
	meter.setAttribute("aria-label", run.label + " · " + name(device));
	if (run.percent === undefined) meter.removeAttribute("value");
	else meter.value = run.percent;
}

/**
 * @param {Device|undefined} d Current device.
 * @return {Catalog["items"]} Menu entries available to an approved device.
 */
export function menuItems(d) {
	return d?.pending ? [] : (d?.actions?.items.filter((item) => item.type === "menu") ?? []);
}

/**
 * @param {View|null} view Current visit.
 * @param {Device|undefined} d Device displayed to the operator.
 * @return {string} Identity of the target, including all displayed choices.
 */
function identity(view, d) {
	return view?.fresh && d && menuItems(d).length
		? JSON.stringify([view.visitKey, d.id, d.mac, d.host, name(d), d.actions])
		: "";
}

/**
 * @param {HTMLSelectElement} select Action picker to populate.
 * @param {Device|undefined} d Approved device.
 * @param {string} key Identity captured when the options were displayed.
 * @return {void}
 */
function populate(select, d, key) {
	select.dataset.identity = key;
	select.replaceChildren(new Option("Choose an action", ""));
	if (key) for (const choice of menuItems(d)) select.add(new Option(choice.label, choice.id));
}

/**
 * @param {View} view Visit when the button was pressed.
 * @param {Device} d Listed device.
 * @return {void}
 */
export function openActions(view, d) {
	const key = identity(view, d);
	if (!key || !canRun(d) || view.pending.has(lockKey(d.id, "run")) || document.hidden) return;
	rowId = d.id;
	text(el("row-title"), "Actions for " + name(d));
	text(el("row-device"), d.host || d.mac);
	populate(rowMenu, d, key);
	const items = menuItems(d);
	if (items.length === 1) rowMenu.value = items[0].id;
	rowRun.disabled = !rowMenu.value;
	dialog.showModal();
}

/**
 * Dismiss the dialog if a refresh changed the device, catalog or operator.
 * @param {View|null} view Latest permissions and device list.
 * @return {Device|undefined} Original target if the request is still valid.
 */
function rowTarget(view) {
	if (!dialog.open) return;
	const d = view?.model.devices.find((item) => item.id === rowId);
	if (
		!view ||
		!d ||
		view.selected ||
		document.hidden ||
		!canRun(d) ||
		view.pending.has(lockKey(d.id, "run")) ||
		identity(view, d) !== rowMenu.dataset.identity
	) {
		dialog.close();
		return;
	}
	return d;
}

/**
 * Keep the selection across refreshes only for the same device and catalog.
 * @param {View|null} view Most recent dashboard state.
 * @return {void}
 */
export function updateActions(view) {
	rowTarget(view);
	updateHistory(view);
	const d = view?.selected;
	const key = identity(view, d);
	el("actions").hidden = !key && !d?.run;
	el("run-action").hidden = !key;
	if (menu.dataset.identity !== key) populate(menu, d, key);
	menu.disabled = !view?.fresh || !d || !canRun(d) || view.pending.has(lockKey(d.id, "run"));
	submit.disabled = menu.disabled || !menu.value;
	status.dataset.outcome = d?.run?.state ?? "";
	text(status, actionStatus(d));
	updateProgress(bar, view?.fresh ? d : undefined);
}

/**
 * Recheck the selected device and catalog before sending only an ID and revision.
 * @param {GetView} getView Current visit.
 * @param {Change} change Submit a scoped operator action.
 * @return {void}
 */
export function bindActions(getView, change) {
	el("row-cancel").onclick = () => dialog.close();
	rowMenu.onchange = () => {
		rowRun.disabled = !rowMenu.value;
	};
	el("row-action", HTMLFormElement).onsubmit = (event) => {
		event.preventDefault();
		const d = rowTarget(getView());
		if (!d?.actions || !menuItems(d).some((item) => item.id === rowMenu.value)) return;
		dialog.close();
		void change(d, "run", { action: rowMenu.value, revision: d.actions.revision });
	};
	menu.onchange = () => updateActions(getView());
	el("run-action", HTMLFormElement).onsubmit = (event) => {
		event.preventDefault();
		const view = getView();
		updateActions(view);
		const d = view?.selected;
		if (
			document.hidden ||
			submit.disabled ||
			!d?.actions ||
			!menuItems(d).some((item) => item.id === menu.value)
		)
			return;
		const action = menu.value;
		menu.value = "";
		void change(d, "run", { action, revision: d.actions.revision });
	};
}
