/** @fileoverview Pairing, revocation and physical identification confirmations. */

import { el, message, text } from "./dom.js";
import { canRevoke, matchesLabel, name, pressed } from "./state.js";

/** @import {Device} from "../src/operator.ts" */
/** @import {Change, GetView, Mark} from "../dashboard.js" */
/** @import {View} from "./state.js" */
/** @typedef {"approve"|"reject"|"revoke"|"label"|"press"} DecisionAction */

const confirm = el("confirm", HTMLButtonElement);
const labelInput = el("label", HTMLInputElement);
const code = el("code", HTMLInputElement);
const dialog = el("decision", HTMLDialogElement);
/** @type {{action: DecisionAction, scope:string, d?: Pick<Device,"id"|"mac"|"pending"|"pressedAt"> & {displayName: string}}|undefined} */
let decision;

/**
 * Capture only the identity and pairing state needed for later revalidation.
 * @param {DecisionAction} action Requested confirmation.
 * @param {Device|undefined} d Device for a targeted dialog.
 * @param {string} scope Operator scope.
 * @return {void}
 */
export function ask(action, d, scope) {
	const label = action === "label";
	const verify = action === "press";
	const pairing = !label && !verify && !!d?.pending;
	decision = {
		action,
		scope,
		d: d && {
			id: d.id,
			mac: d.mac,
			displayName: name(d),
			pending: d.pending,
			pressedAt: d.pressedAt,
		},
	};
	el("confirm-form", HTMLFormElement).reset();
	code.disabled = el("pair").hidden = !pairing;
	labelInput.disabled = el("label-field").hidden = !label;
	confirm.disabled = false;
	message("problem");
	if (label) {
		text(el("title"), d ? "Add " + name(d) + " to this visit?" : "Add a device to this visit");
		text(
			el("details"),
			"Enter the device name shown in the list or the MAC address on the device. For AP labels, the four digits are enough.",
		);
		text(confirm, "Add to visit");
	} else {
		if (!d) return;
		if (verify) {
			text(el("title"), "Is this " + name(d) + "?");
			text(
				el("details"),
				"Match " + d.mac + " to the device you just pressed. This only adds it to your visit.",
			);
			text(confirm, "Add to visit");
		} else {
			const title = { approve: "Approve", reject: "Reject", revoke: "Revoke" }[action];
			text(el("title"), title + " " + name(d) + "?");
			text(
				el("details"),
				action === "approve"
					? "Verify " + d.mac + " and enter the code from the device to add it to " + scope + "."
					: "This revokes the current credentials for " +
							d.mac +
							" and ends any remote session." +
							(pairing ? " Enter the code from the device." : ""),
			);
			text(confirm, title);
		}
	}
	dialog.showModal();
	(label ? labelInput : pairing ? code : el("cancel")).focus();
}

/**
 * Explain stale decisions in the dialog and disable confirmation until it is reopened.
 * @param {View} view Latest device state and permissions.
 * @return {{action: DecisionAction, current?: Device}|undefined} Validated decision and target.
 */
export function revalidateDecision({ model, now, fresh }) {
	if (!dialog.open || confirm.disabled || !decision) return;
	if (!fresh || document.hidden || decision.scope !== model.scope) {
		closeDialog();
		return;
	}
	const { action, d } = decision;
	if (!d) return { action };
	const current = model.devices.find((item) => item.id === d.id);
	if (
		!current ||
		current.pending !== d.pending ||
		current.mac !== d.mac ||
		name(current) !== d.displayName ||
		(!["press", "label"].includes(action) && !model.admin) ||
		(action === "revoke" && !canRevoke(current))
	) {
		message("problem", "This device has changed. Close and check it again.");
	} else if (action === "press" && (!pressed(current, now) || current.pressedAt !== d.pressedAt)) {
		message("problem", "That button press expired or changed. Press again or use the printed ID.");
	} else return { action, current };
	confirm.disabled = true;
}

/**
 * Discard any captured pairing state.
 * @return {void}
 */
export function closeDialog() {
	dialog.close();
	code.value = "";
	decision = undefined;
}

/**
 * Bind cancellation and revalidate the captured decision before submitting it.
 * @param {GetView} getView Current dashboard state at submission time.
 * @param {Mark} mark Record an explicit visit confirmation.
 * @param {Change} change Dispatch an admin action.
 * @return {void}
 */
export function bindDialog(getView, mark, change) {
	el("cancel").onclick = closeDialog;
	el("confirm-form", HTMLFormElement).onsubmit = (event) => {
		event.preventDefault();
		const view = getView();
		if (!view) return;
		const valid = revalidateDecision(view);
		if (!valid) return;
		const { model, found } = view;
		const { action, current } = valid;
		if (action === "label" || action === "press") {
			let match = current;
			if (action === "label") {
				const matches = model.devices.filter((item) => matchesLabel(item, labelInput.value));
				if (matches.length > 1)
					return message("problem", "More than one match. Enter the full MAC address.");
				match = matches[0];
			}
			if (!match || (current && match.id !== current.id))
				return message("problem", "No matching device. Check the label and try again.");
			if (found.has(match.id)) return message("problem", "Already confirmed for this visit.");
			closeDialog();
			mark(match, true);
			return;
		}
		if (!current) return;
		/** @type {Record<string,string>} */
		const input = current.pending ? { code: code.value, scope: model.scope } : {};
		closeDialog();
		void change(current, action === "approve" ? "approve" : "reject", input);
	};
}
