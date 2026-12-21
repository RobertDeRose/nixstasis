/** @fileoverview Edit the shared Lite display name without changing the reported identity. */
import { validDisplayName } from "../src/operator.ts";
import { announce, el, message, text } from "./dom.js";
import { adminLock, name } from "./state.js";

/** @import {Change, GetView} from "../dashboard.js" */
/** @import {View} from "./state.js" */

const edit = el("rename", HTMLButtonElement);
const form = el("rename-form", HTMLFormElement);
const input = el("display-name", HTMLInputElement);
const save = el("rename-save", HTMLButtonElement);
const reset = el("rename-reset", HTMLButtonElement);
const cancel = el("rename-cancel", HTMLButtonElement);
/** @type {{id:string, visitKey:string, previous:string}|undefined} */
let draft;

/** Discards the draft when leaving this device or operator. */
function finish() {
	draft = undefined;
	form.hidden = true;
	el("device-heading").hidden = false;
	input.value = "";
	message("rename-error");
}

/**
 * Preserves unsaved text through polling and disables writes on stale snapshots.
 * @param {View|null} view Current selection, or null when access is lost.
 */
export function updateRename(view) {
	const d = view?.selected;
	edit.hidden = !d || d.pending || !view.model.admin;
	if (draft && (edit.hidden || draft.id !== d?.id || draft.visitKey !== view?.visitKey)) finish();
	if (!d || edit.hidden) return;
	const busy = view.pending.has(adminLock(d.id));
	edit.disabled = busy || !view.fresh;
	if (!draft) return;
	input.disabled = cancel.disabled = busy;
	reset.disabled = save.disabled = edit.disabled;
	text(save, busy ? "Saving…" : "Save");
}

/**
 * @param {GetView} getView Current device and administrator permissions.
 * @param {Change} change Submit a scoped rename and refreshes the list.
 */
export function bindRename(getView, change) {
	edit.onclick = () => {
		const view = getView(),
			d = view?.selected;
		if (!view?.fresh || !d || d.pending || !view.model.admin || document.hidden) return;
		draft = { id: d.id, visitKey: view.visitKey, previous: d.displayName ?? "" };
		input.value = name(d);
		reset.hidden = !d.displayName;
		el("device-heading").hidden = true;
		form.hidden = false;
		updateRename(view);
		input.focus();
		input.select();
	};
	cancel.onclick = () => {
		finish();
		edit.focus();
	};
	form.onkeydown = (event) => {
		if (event.key === "Escape") cancel.click();
	};
	/** @param {boolean} restore Explicitly return to the latest device-reported name. */
	async function submit(restore) {
		const view = getView(),
			d = view?.selected,
			target = draft;
		if (
			!view?.fresh ||
			!d ||
			!target ||
			target.id !== d.id ||
			target.visitKey !== view.visitKey ||
			!view.model.admin ||
			d.pending ||
			document.hidden ||
			view.pending.has(adminLock(d.id))
		)
			return;
		const value = restore ? "" : input.value.trim();
		if (!restore && !validDisplayName(value)) {
			message("rename-error", "Enter a display name of up to 64 characters.");
			input.focus();
			return;
		}
		if (!restore && value === name(d)) return cancel.click();
		message("rename-error");
		const ok = await change(d, "rename", { name: value, previous: target.previous }, (reason) => {
			if (draft === target) message("rename-error", reason);
		});
		if (ok && draft === target) {
			finish();
			edit.focus();
			announce(restore ? "Reported name restored." : "Device renamed to " + value + ".");
		}
	}
	form.onsubmit = (event) => {
		event.preventDefault();
		void submit(false);
	};
	reset.onclick = () => void submit(true);
}
