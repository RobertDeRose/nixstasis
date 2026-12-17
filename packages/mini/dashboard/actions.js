/** @fileoverview Run a device-advertised choice after an explicit selection. */
import { el, text } from "./dom.js";
import { canRun, lockKey } from "./state.js";

/** @import {Change, GetView} from "../dashboard.js" */
/** @import {View} from "./state.js" */

const menu = el("action-choice", HTMLSelectElement);
const submit = el("run-selected", HTMLButtonElement);
const status = el("action-status");
const outcomes = {
	queued: "Waiting for device",
	sent: "Waiting for result",
	succeeded: "Completed",
	failed: "Failed",
	cancelled: "Cancelled",
	expired: "Expired before delivery",
	unconfirmed: "Result unknown. Check the device before retrying.",
};

/**
 * Keep the selection across refreshes only for the same device and catalog.
 * @param {View|null} view Most recent dashboard state.
 * @return {void}
 */
export function updateActions(view) {
	const d = view?.selected;
	const actions = view?.fresh && !d?.pending ? d?.actions : null;
	el("actions").hidden = !actions && !d?.run;
	el("run-action").hidden = !actions;
	const identity = actions && d ? JSON.stringify([view?.visitKey, d.id, actions]) : "";
	if (menu.dataset.identity !== identity) {
		menu.dataset.identity = identity;
		menu.replaceChildren(new Option("Choose an action", ""));
		for (const choice of actions?.items ?? []) menu.add(new Option(choice.label, choice.id));
	}
	menu.disabled = !view?.fresh || !d || !canRun(d) || view.pending.has(lockKey(d.id, "run"));
	submit.disabled = menu.disabled || !menu.value;
	text(status, d?.run ? d.run.label + " · " + outcomes[d.run.state] : "");
}

/**
 * Recheck the selected device and catalog before sending only an ID and revision.
 * @param {GetView} getView Current visit.
 * @param {Change} change Submit a scoped operator action.
 * @return {void}
 */
export function bindActions(getView, change) {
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
			!d.actions.items.some((item) => item.id === menu.value)
		)
			return;
		const action = menu.value;
		menu.value = "";
		void change(d, "run", { action, revision: d.actions.revision });
	};
}
