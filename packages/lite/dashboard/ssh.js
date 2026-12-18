/** @fileoverview SSH host pinning, temporary key submission and owner-only clipboard access. */

import { matchesLease } from "./launch.js";
import { bindNative, clearNative, prepareNative } from "./native.js";
import { el, message, text } from "./dom.js";
import {
	accessLock,
	terminalUrl,
	nativeTarget,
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
const openTerminal = el("terminal-open", HTMLButtonElement);
const link = el("terminal-link", HTMLAnchorElement);
const nativeToggle = el("native-toggle", HTMLButtonElement);
const nativeOpen = el("native-open", HTMLAnchorElement);
let nativeForm = false;
/** @type {{id:string,visit:string,lease?:string}|undefined} */
let autoOpen;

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
	return d && !d.session?.native && !document.hidden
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
	const native = d && nativeTarget(d, line);
	if (native) nativeOpen.href = native.url;
	else nativeOpen.removeAttribute("href");
	nativeOpen.hidden = el("native-copy").hidden = !native;
	text(el("native-pin"), native && d?.ssh ? d.ssh.fingerprint : "");
	const url =
		view?.fresh && d && !busy(view, d) && !document.hidden
			? terminalUrl(view.model, d, view.now)
			: "";
	if (url) link.href = url;
	else link.removeAttribute("href");
	link.hidden = !url;
	if (
		autoOpen &&
		(!view ||
			!d ||
			d.id !== autoOpen.id ||
			view.visitKey !== autoOpen.visit ||
			!view.model.ssh ||
			view.pending.get(accessLock(d.id)) === "close" ||
			(autoOpen.lease && !matchesLease(d, autoOpen.lease, "terminal", view.now)))
	)
		autoOpen = undefined;
	if (url && autoOpen?.lease) {
		autoOpen = undefined;
		location.assign(url);
	}

	if (sshLine.value !== line) {
		sshLine.value = line;
		message("native-result");
		message("ssh-result");
	}
	el("ssh-ready").hidden = !line;

	// Keep a draft through ordinary polls, never across devices, identities or key changes.
	const action = d && sshAction(view.model, d);
	const context = action && formContext(view, d, action);
	if (sshContext !== context) {
		sshContext = context;
		nativeForm = false;
		clearNative();
		sshInput.value = "";
		message("ssh-problem");
	}
	const available = action === "ssh";
	el("terminal-options").hidden = !available;
	openTerminal.hidden = !d?.ssh?.terminal;
	el("ssh-form").hidden = !action || (available && !nativeForm);
	el("manual-toggle").hidden = !available;
	el("manual-toggle").setAttribute("aria-expanded", String(nativeForm));
	if (!view?.fresh || !d || !available || busy(view, d) || document.hidden) clearNative();
	if (!view?.fresh || !d?.ssh || d.pending || (!view.model.admin && !view.model.ssh)) {
		panel.hidden = true;
		return;
	}
	panel.hidden = false;

	const locked = busy(view, d);
	openTerminal.disabled = nativeToggle.disabled = locked;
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
	text(el("ssh-label"), pin ? "Verified host fingerprint" : "Ed25519 public key");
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
	const eligible = () => {
		const view = getView(),
			d = view?.selected;
		return !!(
			view?.fresh &&
			d &&
			!document.hidden &&
			!busy(view, d) &&
			sshAction(view.model, d) === "ssh" &&
			sshContext === formContext(view, d, "ssh")
		);
	};
	bindNative(eligible);
	nativeToggle.onclick = () => {
		const d = getView()?.selected;
		if (!d || !eligible()) return;
		if (!el("native-launch").hidden) return clearNative();
		nativeForm = false;
		message("ssh-problem");
		updateSsh(getView());
		return prepareNative(d.id);
	};
	el("manual-toggle").onclick = () => {
		if (!eligible()) return;
		clearNative();
		nativeForm = !nativeForm;
		updateSsh(getView());
		if (nativeForm) sshInput.focus();
	};
	openTerminal.onclick = async () => {
		const view = getView(),
			d = view?.selected;
		if (
			!view?.fresh ||
			!d?.ssh?.terminal ||
			document.hidden ||
			busy(view, d) ||
			sshAction(view.model, d) !== "ssh"
		)
			return;
		const target = { id: d.id, visit: view.visitKey };
		autoOpen = target;
		const ack = await change(d, "terminal", {});
		if (autoOpen !== target) return;
		autoOpen = ack?.lease ? { ...target, lease: ack.lease } : undefined;
		updateSsh(getView());
	};
	el("native-copy").onclick = async () => {
		const view = getView(),
			d = view?.selected;
		const target = d && nativeTarget(d, currentLine(view));
		if (!target || target.url !== nativeOpen.href) return;
		try {
			await navigator.clipboard.writeText(target.command);
			if (nativeOpen.href === target.url) message("native-result", "SSH command copied.");
		} catch {
			if (nativeOpen.href === target.url) message("native-result", target.command);
		}
	};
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
		const submitted = sshContext;
		void change(d, action, input, (reason) => {
			const local =
				submitted === sshContext &&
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
