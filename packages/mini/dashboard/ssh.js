/** @fileoverview SSH host pinning, temporary key submission and owner-only clipboard access. */

import { el, message, text } from "./dom.js";
import {
	connectionLine,
	freshSession,
	lockKey,
	sshAction,
	sshRequest,
	singleLine,
} from "./state.js";

/** @import {Change, GetView, View} from "./state.js" */

const sshInput = el("ssh-input", HTMLTextAreaElement);
const sshLine = el("ssh-line", HTMLTextAreaElement);
let sshContext;

/**
 * Recheck readiness at copy time, including between timer ticks.
 * @param {View|null} view Current dashboard state.
 * @return {string} Connection line or empty text.
 */
function currentLine(view) {
	const d = view?.selected;
	return d
		? connectionLine(view.model, d, view.now, view.fresh, view.pending.has(lockKey(d.id, "ssh")))
		: "";
}

/**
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
	const context =
		action &&
		JSON.stringify([view.visitKey, d.id, d.mac, d.ssh.fingerprint, d.ssh.changed, action]);
	if (sshContext !== context) {
		sshContext = context;
		sshInput.value = "";
		message("ssh-problem");
	}
	el("ssh-form").hidden = !action;
	el("ssh").hidden = !view?.fresh || !d?.ssh || d.pending || (!view.model.admin && !view.model.ssh);
	if (el("ssh").hidden) return;

	const { model, pending, now } = view;
	const busy = pending.has(lockKey(d.id, "ssh"));
	el("ssh").setAttribute("aria-busy", String(busy));
	const { pinned, changed } = d.ssh;
	el("host-key").classList.toggle("changed", changed);
	text(
		el("host-key"),
		changed ? "Host key changed" : pinned ? "Host key pinned" : "Host key not pinned",
	);
	const notes = [];
	if (changed) notes.push("Verify why the host key changed before trusting a replacement.");
	if (!pinned || changed) {
		if (!model.admin) notes.push("Ask an admin to verify and pin the host key.");
		else if (d.session) notes.push("End the current session before pinning.");
		else if (!d.online) notes.push("The device must be online to pin its host key.");
	} else if (!model.ssh) notes.push("Your account cannot request SSH access.");
	else if (d.session?.kind === "web") notes.push("End web access before requesting SSH.");
	else if (!d.session && !d.online) notes.push("SSH requires an online device.");
	else if (freshSession(d, now) && !line && !busy) notes.push("SSH connection line unavailable.");
	message("ssh-note", notes.join(" "));

	if (!action) return;
	sshInput.disabled = el("ssh-submit", HTMLButtonElement).disabled = busy;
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
		if (
			!view?.fresh ||
			!d ||
			d.id !== el("detail").dataset.id ||
			view.pending.has(lockKey(d.id, "ssh"))
		)
			return;
		const action = sshAction(view.model, d);
		if (!action) return;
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
		void change(d, action, input);
	};

	el("ssh-copy").onclick = async () => {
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
