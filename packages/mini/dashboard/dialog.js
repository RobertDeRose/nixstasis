/** @fileoverview Pairing, revocation and physical identification confirmations. */

import { el, message, text } from "./dom.js";
import { matchesLabel, name, pressed } from "./state.js";

/** @import {Change, Device, GetView, Mark, View} from "./state.js" */
/** @typedef {"approve"|"reject"|"revoke"|"label"|"press"} DecisionAction */

const confirm = el("confirm", HTMLButtonElement);
const labelInput = el("label", HTMLInputElement);
const code = el("code", HTMLInputElement);
const dialog = el("decision", HTMLDialogElement);
/** @type {{action: DecisionAction, d?: Pick<Device,"id"|"mac"|"name"|"pending"|"pressedAt">}|undefined} */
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
	const pairing = !label && !verify && d.pending;
	const title = { approve: "Approve", reject: "Reject", revoke: "Revoke" }[action];
	decision = {
		action,
		d: d && { id: d.id, mac: d.mac, name: name(d), pending: d.pending, pressedAt: d.pressedAt },
	};
	el("confirm-form", HTMLFormElement).reset();
	code.disabled = el("pair").hidden = !pairing;
	labelInput.disabled = el("label-field").hidden = !label;
	confirm.disabled = false;
	message("problem");
	if (label) {
		text(el("title"), d ? "Check " + name(d) : "Check a label");
		text(
			el("details"),
			"Enter the four digits after AP, the full device label or its MAC address.",
		);
		text(confirm, "Confirm label");
	} else if (verify) {
		text(el("title"), "Is this " + name(d) + "?");
		text(
			el("details"),
			"Match " + d.mac + " to the device you just pressed. This only adds it to your visit.",
		);
		text(confirm, "Found it");
	} else {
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
	dialog.showModal();
	(label ? labelInput : pairing ? code : el("cancel")).focus();
}

/**
 * @param {View} view Latest device state and permissions.
 * @return {boolean} Whether the decision is still actionable.
 */
export function validDecision({ model, now }) {
	if (!dialog.open || confirm.disabled) return false;
	const { action, d } = decision;
	if (!d) return true;
	const current = model.devices.find((item) => item.id === d.id);
	if (
		!current ||
		current.pending !== d.pending ||
		current.mac !== d.mac ||
		name(current) !== d.name ||
		(!["press", "label"].includes(action) && !model.admin) ||
		(action === "revoke" && current.session)
	) {
		message("problem", "This device has changed. Close and check it again.");
	} else if (action === "press" && (!pressed(current, now) || current.pressedAt !== d.pressedAt)) {
		message("problem", "That button press expired or changed. Press again or check the label.");
	} else return true;
	confirm.disabled = true;
	return false;
}

/**
 * Discard any captured pairing state.
 * @return {void}
 */
export function closeDialog() {
	dialog.close();
	decision = undefined;
}

/**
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
		if (!view || !validDecision(view)) return;
		const { model, found } = view;
		const { action, d } = decision;
		if (action === "label" || action === "press") {
			let match = model.devices.find((item) => item.id === d?.id);
			if (action === "label") {
				const matches = model.devices.filter((item) => matchesLabel(item, labelInput.value));
				if (matches.length > 1)
					return message("problem", "More than one match. Enter the full MAC address.");
				match = matches[0];
				if (!match || (d && match.id !== d.id))
					return message("problem", "No matching device. Check the label and try again.");
			}
			if (found.has(match.id)) return message("problem", "Already confirmed for this visit.");
			closeDialog();
			mark(match, true);
			return;
		}
		const input = d.pending ? { code: code.value } : {};
		closeDialog();
		void change(
			model.devices.find((item) => item.id === d.id),
			action === "approve" ? "approve" : "reject",
			input,
		);
	};
}
