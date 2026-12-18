/** @fileoverview SSH host pinning, temporary key submission and owner-only clipboard access. */

import { el, message, text } from "./dom.js";
import {
	accessLock,
	connectionLine,
	singleLine,
	sshAction,
	sshNotes,
	sshRequest,
} from "./state.js";

/** @import {Device} from "../src/operator.ts" */
/** @import {Change, GetView} from "../dashboard.js" */
/** @import {View} from "./state.js" */

const sshInput = el("ssh-input", HTMLTextAreaElement);
const sshLine = el("ssh-line", HTMLTextAreaElement);
const panel = el("ssh");
/** @type {string|undefined} */
let sshContext;

/**
 * @param {View} view Current dashboard state.
 * @param {Device} d Selected device.
 * @return {boolean} Whether an access change is outstanding.
 */
function busy(view, d) {
	return view.pending.has(accessLock(d.id));
}

/**
 * Bind drafts to the rendered action, identity, device and host key.
 * @param {View} view Current dashboard state.
 * @param {Device} d Selected device.
 * @param {"pin-ssh"|"ssh"} action Available action.
 * @return {string} Identity of this form.
 */
function formContext(view, d, action) {
	return JSON.stringify([view.visitKey, d.id, d.mac, d.ssh?.fingerprint, d.ssh?.changed, action]);
}

/**
 * Recheck readiness at copy time, including between timer ticks.
 * @param {View|null} view Current dashboard state.
 * @return {string} Connection line or empty text.
 */
function currentLine(view) {
	const d = view?.selected;
	return d && !document.hidden
		? connectionLine(view.model, d, view.now, view.fresh, busy(view, d))
		: "";
}

/**
 * Refresh the SSH panel and clear obsolete drafts, connection lines and feedback.
 * @param {View|null} view Current selection, or null on loss of access.
 * @return {void}
 */
export function updateSsh(view) {
	const d = view?.selected;
	const line = currentLine(view);
	if (sshLine.value !== line) {
		sshLine.value = line;
		message("ssh-result");
	}
	el("ssh-ready").hidden = !line;

	// Keep a draft through ordinary polls, never across devices, identities or key changes.
	const action = d && sshAction(view.model, d);
	const context = action && formContext(view, d, action);
	if (sshContext !== context) {
		sshContext = context;
		sshInput.value = "";
		message("ssh-problem");
	}
	el("ssh-form").hidden = !action;
	if (!view?.fresh || !d?.ssh || d.pending || (!view.model.admin && !view.model.ssh)) {
		panel.hidden = true;
		return;
	}
	panel.hidden = false;

	const locked = busy(view, d);
	panel.setAttribute("aria-busy", String(locked));
	const { pinned, changed } = d.ssh;
	el("host-key").classList.toggle("changed", changed);
	text(
		el("host-key"),
		changed ? "Host key changed" : pinned ? "Host key pinned" : "Host key not pinned",
	);
	message("ssh-note", sshNotes(view.model, d, view.now, line, locked));

	if (!action) return;
	sshInput.disabled = el("ssh-submit", HTMLButtonElement).disabled = locked;
	const pin = action === "pin-ssh";
	el("pin-guide").hidden = !pin;
	el("key-guide").hidden = pin;
	sshInput.setAttribute("aria-describedby", pin ? "pin-guide" : "key-guide");
	text(el("ssh-label"), pin ? "Verified host fingerprint" : "Helper public key");
	sshInput.placeholder = pin ? "SHA256:…" : "ssh-ed25519 …";
	text(
		el("ssh-submit", HTMLButtonElement),
		pin ? (changed ? "Replace host key" : "Pin host key") : "Request SSH",
	);
}

/**
 * Bind SSH input, submission, error display and revalidated clipboard access.
 * @param {GetView} getView Live permissions and selection.
 * @param {Change} change Submit an authorized write.
 * @return {void}
 */
export function bindSsh(getView, change) {
	sshInput.oninput = () => {
		const value = singleLine(sshInput.value);
		if (value === null) {
			sshInput.value = "";
			message("ssh-problem", "Enter a single line. Never paste a private key.");
		} else {
			if (value !== sshInput.value) sshInput.value = value;
			message("ssh-problem");
		}
	};

	el("ssh-form").onsubmit = (event) => {
		event.preventDefault();
		const view = getView();
		const d = view?.selected;
		if (!view?.fresh || document.hidden || panel.hidden || !d?.ssh || busy(view, d)) return;
		const action = sshAction(view.model, d);
		if (!action || sshContext !== formContext(view, d, action)) return;
		const input = sshRequest(action, sshInput.value, d.ssh.fingerprint);
		if (!input) {
			if (action === "pin-ssh")
				return message(
					"ssh-problem",
					"Fingerprint mismatch. Verify it independently and try again.",
				);
			sshInput.value = "";
			return message("ssh-problem", "Paste only the helper's one-line ssh-ed25519 public key.");
		}
		message("ssh-problem");
		void change(d, action, input, (reason) => {
			const local =
				!document.hidden &&
				!panel.hidden &&
				!el("ssh-form").hidden &&
				getView()?.selected?.id === d.id;
			message(local ? "ssh-problem" : "error", reason);
		});
	};

	el("ssh-copy").onclick = async () => {
		if (panel.hidden || el("ssh-ready").hidden) return;
		const line = currentLine(getView());
		if (!line || line !== sshLine.value) return;
		try {
			await navigator.clipboard.writeText(line);
			if (line === sshLine.value && line === currentLine(getView()))
				message("ssh-result", "Copied.");
		} catch {
			if (line !== sshLine.value || line !== currentLine(getView())) return;
			sshLine.focus();
			sshLine.select();
			message("ssh-result", "Line selected. Copy it manually.");
		}
	};
}
