/** @fileoverview Pre-approve devices by MAC address and enrollment key before they register. */

import { enrollmentKey, expectedLimit, macAddress } from "../src/constants.ts";
import { editExpected, fetchExpected } from "./api.js";
import { announce, el, message, text } from "./dom.js";

/** @import {GetView} from "../dashboard.js" */
/** @import {View} from "./state.js" */
/** @import {Expected} from "../src/operator.ts" */

const open = el("expect", HTMLButtonElement);
const dialog = el("expected", HTMLDialogElement);
const form = el("expected-form", HTMLFormElement);
const macs = el("expected-macs", HTMLTextAreaElement);
const key = el("expected-key", HTMLInputElement);
const add = el("expected-add", HTMLButtonElement);
const list = el("expected-list", HTMLUListElement);
/** Operator and scope that opened the dialog. A change closes it. @type {string|undefined} */
let owner;
/** Group shown in the dialog, which every edit names. */
let scope = "";
let busy = false;
/** Whether the dashboard is waiting for a current snapshot, which blocks edits. */
let stale = true;

/**
 * Splits pasted MAC addresses on whitespace, commas or semicolons.
 * @param {string} value Text from the form.
 * @return {{macs:string[], invalid:string|undefined}} Distinct lowercase addresses and the first bad entry.
 */
export function parseMacs(value) {
	const entries = value.split(/[\s,;]+/).filter(Boolean);
	return {
		macs: [...new Set(entries.map((mac) => mac.toLowerCase()))],
		invalid: entries.find((mac) => !macAddress.test(mac)),
	};
}

/** @param {View|null} view Latest state. Closes the dialog when the operator changes. */
export function updateExpected(view) {
	open.hidden = !view?.model.admin || location.hash.startsWith("#review");
	stale = !view?.fresh;
	open.disabled = stale;
	lock();
	if (owner && (owner !== view?.visitKey || !view.model.admin)) close();
}

/** Blocks edits during a request and until a stale dashboard refreshes. Keeps the entered text. */
function lock() {
	add.disabled = list.inert = busy || stale;
}

/** Clears the key as soon as the dialog closes. */
function close() {
	owner = undefined;
	dialog.close();
	form.reset();
	list.replaceChildren();
}

/** @param {string} next Group to display and edit. */
function showScope(next) {
	scope = next;
	text(el("expected-scope"), scope);
}

/** @param {Expected} expected Latest list and its group, which can be newer than the dashboard's. */
function show({ scope: current, devices }) {
	showScope(current);
	text(el("expected-count"), devices.length ? "Waiting to register" : "No devices are waiting.");
	list.replaceChildren(
		...devices.map(({ mac }) => {
			const item = document.createElement("li");
			const label = document.createElement("code");
			const remove = document.createElement("button");
			label.textContent = mac;
			remove.type = "button";
			remove.className = "link danger";
			remove.textContent = "Remove";
			remove.setAttribute("aria-label", "Remove " + mac);
			remove.onclick = () =>
				void load(
					() => editExpected({ scope, add: false, macs: [mac] }),
					() => {
						announce(mac + " removed.");
						macs.focus();
					},
				);
			item.append(label, remove);
			return item;
		}),
	);
}

/**
 * Runs one request at a time and ignores a reply that arrives after the dialog closed.
 * @param {() => Promise<Expected>} request Read or edit.
 * @param {(() => void)=} done Runs after a confirmed edit.
 */
async function load(request, done) {
	if (busy || stale) return;
	const current = owner;
	busy = true;
	lock();
	message("expected-problem");
	try {
		const expected = await request();
		if (owner !== current) return;
		show(expected);
		done?.();
	} catch (error) {
		if (owner !== current) return;
		if (request === fetchExpected) text(el("expected-count"), "The list could not be loaded.");
		message("expected-problem", error instanceof Error ? error.message : "Service unavailable");
	} finally {
		busy = false;
		lock();
	}
}

/** @param {GetView} getView Current operator and scope. */
export function bindExpected(getView) {
	open.onclick = () => {
		const view = getView();
		if (!view?.fresh || !view.model.admin || busy) return;
		owner = view.visitKey;
		showScope(view.model.scope);
		text(el("expected-count"), "Loading…");
		dialog.showModal();
		macs.focus();
		void load(fetchExpected);
	};
	el("expected-close").onclick = close;
	dialog.oncancel = (event) => {
		event.preventDefault();
		close();
	};
	form.onsubmit = (event) => {
		event.preventDefault();
		const view = getView();
		if (!owner || view?.visitKey !== owner) return;
		const parsed = parseMacs(macs.value);
		const problem = parsed.invalid
			? parsed.invalid + " is not a MAC address. Use six pairs separated by colons."
			: !parsed.macs.length || parsed.macs.length > expectedLimit
				? `Enter 1 to ${expectedLimit} MAC addresses.`
				: !enrollmentKey.test(key.value)
					? "Enter an enrollment key of 16 to 128 characters without spaces."
					: "";
		if (problem) {
			message("expected-problem", problem);
			return;
		}
		const entered = [macs.value, key.value];
		void load(
			() =>
				editExpected({
					scope,
					add: true,
					macs: parsed.macs,
					key: key.value,
				}),
			() => {
				const count = parsed.macs.length;
				announce(count + (count === 1 ? " device" : " devices") + " pre-approved.");
				// Keep anything entered for the next batch while this request ran.
				if (macs.value !== entered[0] || key.value !== entered[1]) return;
				form.reset();
				macs.focus();
			},
		);
	};
}
