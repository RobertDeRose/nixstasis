/** @fileoverview Prepare native OpenSSH links only for an explicit device selection. */
import { request } from "./api.js";
import { el, message } from "./dom.js";
import { uuid, minute } from "../src/constants.ts";

const panel = el("native-launch");
const open = el("launch-open", HTMLAnchorElement);
const copy = el("launch-copy", HTMLButtonElement);
const toggle = el("native-toggle", HTMLButtonElement);
let timer = 0;
let generation = 0;
let command = "";
let deadline = 0;

/**
 * @param {any} data Worker reply.
 * @return {data is {id:string,lifetime:number}} Only a canonical, short-lived local alias.
 */
function valid(data) {
	return (
		typeof data?.id === "string" &&
		uuid.test(data.id) &&
		Number.isSafeInteger(data.lifetime) &&
		data.lifetime > 0 &&
		data.lifetime <= 2 * minute
	);
}

/** Clear a stale launch and discard pending replies for a different device or identity. */
export function clearNative() {
	generation++;
	clearTimeout(timer);
	panel.hidden = true;
	toggle.setAttribute("aria-expanded", "false");
	open.removeAttribute("href");
	command = "";
	deadline = 0;
	message("launch-result");
}

/**
 * @param {string} id Selected device UUID.
 * @return {Promise<void>} Only a link is issued. OpenSSH requests the lease later.
 */
export async function prepareNative(id) {
	clearNative();
	const current = generation;
	const sent = Date.now();
	panel.hidden = false;
	toggle.setAttribute("aria-expanded", "true");
	el("launch-options").hidden = true;
	message("launch-result", "Preparing a one-time link…");
	try {
		const data = await request(
			"/devices/" + encodeURIComponent(id) + "/native",
			{
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Lite-Action": "1" },
				body: "{}",
			},
			valid,
		);
		if (current !== generation) return;
		const destination = "nixstasis-support@" + data.id + ".lite-ssh.invalid";
		open.href = "ssh://" + destination;
		command = "ssh -F ~/.ssh/nixstasis-lite/openssh.conf " + destination;
		deadline = sent + data.lifetime;
		message("launch-result");
		el("launch-options").hidden = false;
		timer = window.setTimeout(expire, Math.max(0, deadline - Date.now()));
	} catch (error) {
		if (current === generation)
			message(
				"launch-result",
				error instanceof Error ? error.message : "Could not prepare a link.",
			);
	}
}

/** Remove the expired target while allowing the technician to request a replacement. */
function expire() {
	clearNative();
	message("ssh-problem", "Link expired. Choose Native SSH to get a new link.");
}

/**
 * @param {()=>boolean} eligible Recheck permissions and freshness before launch.
 * @return {void}
 */
export function bindNative(eligible) {
	const usable = () => {
		if (!command || !eligible()) return false;
		if (Date.now() < deadline) return true;
		expire();
		return false;
	};
	open.onclick = (event) => {
		if (!usable()) event.preventDefault();
	};
	copy.onclick = async () => {
		if (!usable()) return;
		const current = generation;
		try {
			await navigator.clipboard.writeText(command);
			if (current === generation) message("launch-result", "SSH command copied.");
		} catch {
			if (current === generation) message("launch-result", command);
		}
	};
}
