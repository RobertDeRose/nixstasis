/** @fileoverview List, visit and device detail rendering with stable controls across polls. */

import { child, el, message, text } from "./dom.js";
import {
	accessStatus,
	active,
	canClose,
	age,
	deviceHash,
	LIGHT_LOCK,
	lightStatus,
	lockKey,
	matchesFilter,
	name,
	pressed,
	readyUrl,
} from "./state.js";
import { closeDialog, validDecision } from "./dialog.js";
import { updateSsh } from "./ssh.js";

/** @import {Device, View, Snapshot} from "./state.js" */

const finder = el("finder");
const detail = el("detail");
const list = el("list");
/** @type {Map<string,HTMLElement>} */
const rows = new Map();

/**
 * @param {HTMLElement} root Device row or detail.
 * @param {Device} d Listed device.
 * @param {View} view Current dashboard state.
 * @return {boolean} Whether the current access is SSH.
 */
function updateAccess(root, d, view) {
	const action = view.pending.get(lockKey(d.id, "open"));
	const web = child(root, ".web");
	const url = view.fresh && action !== "close" ? readyUrl(d, view.now) : undefined;
	const link = child(web, "a", HTMLAnchorElement);
	const open = child(web, '[data-action="open"]', HTMLButtonElement);
	const close = child(web, '[data-action="close"]', HTMLButtonElement);
	const busy = !!action;
	const ssh = d.session ? d.session.kind === "ssh" : action === "ssh" || action === "pin-ssh";
	const status =
		!view.fresh && d.session?.state === "ready"
			? "Checking access…"
			: accessStatus(d, view.now, action, url);
	const available = d.online && d.web && !d.pending;
	open.hidden = !!d.session || !available || busy;
	link.hidden = !url;
	if (url) link.href = url;
	else link.removeAttribute("href");
	close.hidden = !canClose(d.session) || (ssh && root !== detail);
	close.disabled = busy;
	web.setAttribute("aria-busy", String(busy));
	const connection = child(web, ".connection");
	text(connection, ssh && root !== detail ? "SSH · " + status : status);
	connection.hidden =
		!status || (root !== detail && (!!url || (!available && !d.session && !busy)));
	web.hidden = root !== detail && open.hidden && link.hidden && connection.hidden && close.hidden;
	return ssh;
}

/**
 * @param {HTMLElement} root Device row or detail.
 * @param {Device} d Listed device.
 * @param {View} view Current dashboard state.
 * @param {Device|undefined} current Scope-wide light reservation.
 * @return {boolean} Whether the current access is SSH.
 */
function updateUnit(root, d, view, current) {
	const { model, found, tried, pending, now } = view;
	root.dataset.id = d.id;
	const on = active(d, now);
	const lit = on && d.flash.state === "flashing";
	const fresh = pressed(d, now);
	root.classList.toggle("lit", lit);
	root.classList.toggle("pressed", fresh);
	root.classList.toggle("online", d.online && !d.pending);
	text(child(root, ".host"), d.host || d.mac);
	text(child(root, ".state"), lightStatus(d, now, tried.has(d.id)));
	const flash = child(root, ".flash", HTMLButtonElement);
	flash.hidden = !on && (d.pending || !d.identify || !d.online);
	flash.disabled =
		pending.has(LIGHT_LOCK) || (!!current && !on) || (on && d.flash.state === "stopping");
	flash.classList.toggle("stop", on);
	text(child(flash, "span"), !on ? "Flash light" : lit ? "Stop flashing" : "Stop");
	const confirmed = found.has(d.id);
	const canMark = tried.has(d.id);
	const confirm = child(root, ".confirm");
	text(
		confirm,
		confirmed ? "✓ Found · Undo" : fresh ? "Confirm ID" : canMark ? "Found it" : "Check label",
	);
	confirm.classList.toggle("found", confirmed || (!fresh && canMark));
	for (const action of ["approve", "reject"]) {
		const button = child(root, '[data-action="' + action + '"]', HTMLButtonElement);
		button.hidden = !d.pending || !model.admin;
		button.disabled = pending.has(lockKey(d.id, "approve"));
	}
	return updateAccess(root, d, view);
}

/**
 * Clone each template directly at its final position.
 * @param {HTMLElement} root Device row or detail.
 * @return {void}
 */
function setupUnit(root) {
	child(root, ".illustration, .identity").prepend(
		el("lamp", HTMLTemplateElement).content.cloneNode(true),
	);
	child(root, ".actions").append(el("controls", HTMLTemplateElement).content.cloneNode(true));
	const web = el("web-controls", HTMLTemplateElement).content.cloneNode(true);
	if (root === detail) child(root, ".access").append(web);
	else child(root, ".flash").after(web);
}

setupUnit(detail);

/**
 * @param {Device} d Selected device.
 * @param {View} view Current dashboard state.
 * @param {Device|undefined} current Scope-wide light reservation.
 * @return {void}
 */
function showDetail(d, view, current) {
	const { model, found, tried, pending, now } = view;
	const ssh = updateUnit(detail, d, view, current);
	text(el("detail-title"), ssh || d.ssh ? "Device access" : "Device web UI");
	text(el("access-label"), ssh ? "SSH access" : "Web access");
	text(child(detail, "h1"), name(d));
	text(
		child(detail, ".hint"),
		pressed(d, now)
			? "Button pressed · " + age(d.pressedAt, now)
			: d.pending
				? "Waiting for pairing approval."
				: d.identify && d.online
					? "Identify this device by its light."
					: "Identify this device by its label.",
	);
	text(child(detail, ".status"), d.pending ? "Pending" : d.online ? "Online" : "Offline");
	text(child(detail, ".seen"), age(d.lastSeen, now));
	text(child(detail, ".mac"), d.mac);
	text(child(detail, ".name"), d.name || d.mac);
	child(detail, ".name").parentElement.hidden = !d.name || d.name === name(d);
	child(detail, ".network").hidden = !d.sharedIp;
	child(detail, '[data-action="label"]').hidden =
		found.has(d.id) || (!pressed(d, now) && !tried.has(d.id));
	const revoke = child(detail, '[data-action="revoke"]', HTMLButtonElement);
	revoke.hidden = !model.admin || d.pending || !!d.session;
	revoke.disabled = pending.has(lockKey(d.id, "approve"));
}

/**
 * @param {Device} d Listed device.
 * @param {View} view Current dashboard state.
 * @param {Device|undefined} current Scope-wide light reservation.
 * @return {HTMLElement} Stable list item.
 */
function row(d, view, current) {
	const { now } = view;
	let item = rows.get(d.id);
	if (!item) {
		item = /** @type {HTMLElement} */ (
			el("row", HTMLTemplateElement).content.firstElementChild.cloneNode(true)
		);
		setupUnit(item);
		rows.set(d.id, item);
	}
	updateUnit(item, d, view, current);
	const link = child(item, ".name", HTMLAnchorElement);
	link.href = deviceHash(d);
	text(link, name(d));
	const match = child(item, ".matches");
	text(
		child(match, "span"),
		pressed(d, now)
			? "Button pressed"
			: d.pending
				? "Pending"
				: !d.online
					? "Offline"
					: d.sharedIp
						? "Shared public IP"
						: "Online",
	);
	text(
		child(match, "small"),
		pressed(d, now) ? age(d.pressedAt, now) : "Seen " + age(d.lastSeen, now),
	);
	return item;
}

/**
 * @param {View} view Current dashboard state.
 * @param {Device|undefined} current Scope-wide light reservation.
 * @param {number} count Confirmed devices still in scope.
 * @return {void}
 */
function showList(view, current, count) {
	const { model, found, now } = view;
	const review = location.hash === "#review";
	child(finder, ".back").hidden = !review;
	text(child(finder, "h1"), review ? "Review visit" : "Find a device");
	text(
		child(finder, ".heading p"),
		review
			? "Devices you confirmed in this browser tab."
			: "Flash a light for 10 seconds to see which device is in front of you.",
	);
	el("review").hidden = review || !count;
	text(el("review"), "Review visit (" + count + ")");
	el("help").hidden = review;
	el("filter-toggle").hidden = review;
	el("filters", HTMLFormElement).hidden =
		review || el("filter-toggle").getAttribute("aria-expanded") !== "true";

	const query = el("search", HTMLInputElement).value;
	const filter = el("filter", HTMLSelectElement).value;
	const devices = model.devices.filter((d) =>
		review ? found.has(d.id) : matchesFilter(d, query, filter),
	);
	const online = devices.filter((d) => d.online && !d.pending).length;
	const waiting = devices.filter((d) => d.pending).length;
	text(
		el("count"),
		review
			? count + " found"
			: online +
					(online === 1 ? " device" : " devices") +
					" online" +
					(waiting ? " · " + waiting + " pending" : ""),
	);
	el("count").classList.toggle("online", online > 0);
	text(
		el("light-info"),
		current ? name(current) + " " + current.flash.state : "One light at a time",
	);
	const rank = (d) => (pressed(d, now) ? d.pressedAt : d.sharedIp && d.online ? 1 : 0);
	devices.sort((a, b) => rank(b) - rank(a));
	// Keep live controls mounted during polls so focus and clicks survive updates.
	const visible = new Set(devices.map((d) => d.id));
	for (const [id, item] of rows) {
		if (!visible.has(id)) {
			item.remove();
			rows.delete(id);
		}
	}
	devices.forEach((d, index) => {
		const item = row(d, view, current);
		if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
	});
	message(
		"empty",
		devices.length
			? ""
			: review
				? "No devices confirmed for this visit."
				: model.devices.length
					? "No matches. Try another name or filter."
					: "No devices have checked in yet.",
	);
}

/**
 * @param {Snapshot} model Current operator and scope.
 * @return {void}
 */
export function showOperator(model) {
	text(el("operator"), [model.email, model.admin ? "Admin" : "Operator"].join(" · "));
	text(el("avatar"), model.email.slice(0, 2).toUpperCase());
	text(el("scope"), model.scope + (model.limited ? " (first 250)" : ""));
	el("loading").hidden = true;
}

/**
 * Remove any inactive destinations, including hidden rows left from a previous route.
 * @param {HTMLElement} root Inactive section.
 * @return {void}
 */
function clearLinks(root) {
	for (const link of root.querySelectorAll(".web a[href]")) {
		link.removeAttribute("href");
		link.setAttribute("hidden", "");
	}
}

/**
 * @param {string} reason Failure to display.
 * @return {void}
 */
export function unavailable(reason) {
	updateSsh(null);
	closeDialog();
	clearLinks(detail);
	list.replaceChildren();
	rows.clear();
	detail.hidden = finder.hidden = el("filter-toggle").hidden = true;
	for (const id of ["operator", "avatar", "scope"]) text(el(id), "");
	message("loading", "Device list unavailable. " + reason);
}

/**
 * @param {View} view State at one instant across all controls.
 * @return {void}
 */
export function render(view) {
	validDecision(view);
	const { model, found, selected, now } = view;
	const count = model.devices.filter((d) => found.has(d.id)).length;
	const current = model.devices.find((d) => active(d, now));
	if (selected && !finder.hidden) clearLinks(finder);
	if (!selected && !detail.hidden) clearLinks(detail);
	finder.hidden = !!selected;
	detail.hidden = !selected;
	child(detail, ".review").hidden = !count;
	el("filter-toggle").hidden = !!selected;
	updateSsh(view);
	if (selected) showDetail(selected, view, current);
	else showList(view, current, count);
}

/**
 * Refresh only running countdowns between transitions.
 * @param {View} view Current dashboard state.
 * @return {void}
 */
export function updateTimes({ model, now, tried }) {
	for (const d of model.devices) {
		const root = detail.hidden ? rows.get(d.id) : detail.dataset.id === d.id ? detail : null;
		if (!root) continue;
		if (d.flash?.state === "flashing" && active(d, now))
			text(child(root, ".state"), lightStatus(d, now, tried.has(d.id)));
		if (pressed(d, now)) {
			const elapsed = age(d.pressedAt, now);
			if (root === detail) text(child(root, ".hint"), "Button pressed · " + elapsed);
			else text(child(root, ".matches small"), elapsed);
		}
	}
}
