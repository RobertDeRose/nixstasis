/** @fileoverview Confirm administrative changes to device enrollment. */

import { enrollmentKey, pairingCode } from "../src/constants.ts";
import { el, message, text } from "./dom.js";
import { canRevoke, name } from "./state.js";

/** @import {Device} from "../src/operator.ts" */
/** @import {Change, GetView} from "../dashboard.js" */
/** @import {View} from "./state.js" */
/** @typedef {"approve"|"reject"|"revoke"} DecisionAction */

const confirm = el("confirm", HTMLButtonElement);
const code = el("code", HTMLInputElement);
const dialog = el("decision", HTMLDialogElement);
/** @type {{action: DecisionAction, scope:string, d: Pick<Device,"id"|"mac"|"pending"|"keyed"> & {displayName: string}}|undefined} */
let decision;

/**
 * Captures only the identity and pairing state needed for later revalidation.
 * @param {DecisionAction} action Requested confirmation.
 * @param {Device} d Device to approve, reject or revoke.
 * @param {string} scope Operator scope.
 */
export function ask(action, d, scope) {
	const pairing = d.pending;
	decision = {
		action,
		scope,
		d: {
			id: d.id,
			mac: d.mac,
			displayName: name(d),
			pending: d.pending,
			keyed: d.keyed,
		},
	};
	el("confirm-form", HTMLFormElement).reset();
	code.disabled = el("pair").hidden = !pairing;
	code.type = d.keyed ? "password" : "text";
	code.placeholder = d.keyed ? "" : "12 hexadecimal digits";
	code.pattern = d.keyed ? pairingCode.source + "|" + enrollmentKey.source : pairingCode.source;
	const proof = d.keyed ? "enrollment key or pairing code" : "code from the device";
	text(el("code-label"), d.keyed ? "Enrollment key or pairing code" : "Device pairing code");
	confirm.disabled = false;
	message("problem");
	const title = { approve: "Approve", reject: "Reject", revoke: "Revoke" }[action];
	text(el("title"), title + " " + name(d) + "?");
	text(
		el("details"),
		action === "approve"
			? "Verify " + d.mac + " and enter the " + proof + " to add it to " + scope + "."
			: "This revokes the current credentials for " +
					d.mac +
					" and ends any remote session." +
					(pairing ? " Enter the " + proof + "." : ""),
	);
	text(confirm, title);
	dialog.showModal();
	(pairing ? code : el("cancel")).focus();
}

/**
 * Explains stale decisions in the dialog and disables confirmation until it is reopened.
 * @param {View} view Latest device state and permissions.
 * @return {{action: DecisionAction, current: Device}|undefined} Validated decision and target.
 */
export function revalidateDecision({ model, fresh }) {
	if (!dialog.open || confirm.disabled || !decision) return;
	if (!fresh || document.hidden || decision.scope !== model.scope) {
		closeDialog();
		return;
	}
	const { action, d } = decision;
	const current = model.devices.find((item) => item.id === d.id);
	if (
		!current ||
		current.pending !== d.pending ||
		current.keyed !== d.keyed ||
		current.mac !== d.mac ||
		name(current) !== d.displayName ||
		!model.admin ||
		(action === "revoke" && !canRevoke(current))
	) {
		message("problem", "This device has changed. Close and check it again.");
	} else return { action, current };
	confirm.disabled = true;
}

/**
 * Discards any captured pairing state.
 */
export function closeDialog() {
	dialog.close();
	code.value = "";
	decision = undefined;
}

/**
 * Binds cancellation and revalidates the captured decision before submitting it.
 * @param {GetView} getView Current dashboard state at submission time.
 * @param {Change} change Dispatch an admin action.
 */
export function bindDialog(getView, change) {
	el("cancel").onclick = closeDialog;
	dialog.oncancel = (event) => {
		event.preventDefault();
		closeDialog();
	};
	el("confirm-form", HTMLFormElement).onsubmit = (event) => {
		event.preventDefault();
		const view = getView();
		if (!view) return;
		const valid = revalidateDecision(view);
		if (!valid) return;
		const { action, current } = valid;
		/** @type {Record<string,string>} */
		const input = current.pending ? { code: code.value, scope: view.model.scope } : {};
		closeDialog();
		void change(current, action === "approve" ? "approve" : "reject", input);
	};
}
