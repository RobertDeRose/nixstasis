/** @fileoverview List, visit and device detail rendering with stable controls across polls. */

import { deviceListLimit, flashWindow } from "../src/constants.ts";
import { child, el, message, text } from "./dom.js";
import {
	accessKind,
	accessLock,
	accessStatus,
	active,
	adminLock,
	age,
	canClose,
	canFlash,
	canOpen,
	canRevoke,
	canStop,
	confirmLabel,
	deviceHash,
	deviceHint,
	deviceStatus,
	emptyMessage,
	LIGHT_LOCK,
	lightHolder,
	lightStatus,
	listCount,
	lit,
	matchesFilter,
	name,
	pressed,
	readyUrl,
	rowStatus,
	usable,
} from "./state.js";

/** @import {Device, Snapshot} from "../src/operator.ts" */
/** @import {View} from "./state.js" */

const finder = el("finder");
const detail = el("detail");
const list = el("list");
/** @type {Map<string,HTMLElement>} */
const rows = new Map();

/**
 * @param {HTMLElement} root Device row or detail.
 * @param {Device} d Listed device.
 * @param {View} view Current dashboard state.
 * @return {void}
 */
function updateAccess(root, d, view) {
	const compact = root !== detail;
	const action = view.pending.get(accessLock(d.id));
	const web = child(root, ".web");
	const url = view.fresh && action !== "close" ? readyUrl(d, view.now) : undefined;
	const link = child(web, "a", HTMLAnchorElement);
	const open = child(web, '[data-action="open"]', HTMLButtonElement);
	const close = child(web, '[data-action="close"]', HTMLButtonElement);
	const busy = !!action;
	const ssh = accessKind(d, action) === "ssh";
	const status = accessStatus(d, view.now, action, url, view.fresh);
	open.hidden = !canOpen(d) || busy;
	link.hidden = !url;
	if (url) link.href = url;
	else link.removeAttribute("href");
	close.hidden = !canClose(d.session) || (ssh && compact);
	close.disabled = busy;
	web.setAttribute("aria-busy", String(busy));
	const connection = child(web, ".connection");
	text(connection, ssh && compact ? "SSH · " + status : status);
	connection.hidden = !status || (compact && (!!url || (open.hidden && !d.session && !busy)));
	web.hidden = compact && open.hidden && link.hidden && connection.hidden && close.hidden;
}

/**
 * @param {HTMLElement} root Device row or detail.
 * @param {Device} d Listed device.
 * @param {View} view Current dashboard state.
 * @param {Device|undefined} current Scope-wide light reservation.
 * @return {void}
 */
function updateUnit(root, d, view, current) {
	const { model, found, tried, pending, now } = view;
	root.dataset.id = d.id;
	const on = active(d, now);
	const flashing = lit(d, now);
	const fresh = pressed(d, now);
	root.classList.toggle("lit", flashing);
	root.classList.toggle("pressed", fresh);
	root.classList.toggle("online", usable(d));
	root.classList.toggle("pending", d.pending);
	text(child(root, ".host"), d.host || d.mac);
	text(child(root, ".state"), lightStatus(d, now, tried.has(d.id)));
	const flash = child(root, ".flash", HTMLButtonElement);
	flash.dataset.action = on ? "stop" : "flash";
	flash.dataset.flashId = on ? d.flash.id : "";
	flash.hidden = !on && !canFlash(d);
	flash.disabled = pending.has(LIGHT_LOCK) || (!!current && !canStop(d, now));
	flash.classList.toggle("stop", on);
	text(child(flash, "span"), !on ? "Flash light" : flashing ? "Stop flashing" : "Stop");
	const confirmed = found.has(d.id);
	const canMark = tried.has(d.id);
	const confirm = child(root, ".confirm");
	text(confirm, confirmLabel(confirmed, fresh, canMark));
	confirm.classList.toggle("found", confirmed || (!fresh && canMark));
	for (const action of ["approve", "reject"]) {
		const button = child(root, '[data-action="' + action + '"]', HTMLButtonElement);
		button.hidden = !d.pending || !model.admin;
		button.disabled = pending.has(adminLock(d.id));
	}
	updateAccess(root, d, view);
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
	updateUnit(detail, d, view, current);
	const ssh = accessKind(d, pending.get(accessLock(d.id))) === "ssh";
	text(el("detail-title"), ssh || d.ssh ? "Device access" : "Device web UI");
	text(el("access-label"), ssh ? "SSH access" : "Web access");
	text(child(detail, "h1"), name(d));
	text(child(detail, ".hint"), deviceHint(d, now));
	text(child(detail, ".status"), deviceStatus(d));
	text(child(detail, ".seen"), age(d.lastSeen, now));
	text(child(detail, ".mac"), d.mac);
	const deviceName = child(detail, ".name");
	text(deviceName, d.name || d.mac);
	if (deviceName.parentElement) deviceName.parentElement.hidden = !d.name || d.name === name(d);
	child(detail, ".network").hidden = !d.sharedIp;
	child(detail, '[data-action="label"]').hidden =
		found.has(d.id) || (!pressed(d, now) && !tried.has(d.id));
	const revoke = child(detail, '[data-action="revoke"]', HTMLButtonElement);
	revoke.hidden = !model.admin || !canRevoke(d);
	revoke.disabled = pending.has(adminLock(d.id));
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
			child(el("row", HTMLTemplateElement).content, "li").cloneNode(true)
		);
		setupUnit(item);
		rows.set(d.id, item);
	}
	updateUnit(item, d, view, current);
	const link = child(item, ".name", HTMLAnchorElement);
	link.href = deviceHash(d);
	text(link, name(d));
	const match = child(item, ".matches");
	text(child(match, "span"), rowStatus(d, now));
	text(
		child(match, "small"),
		pressed(d, now) ? age(d.pressedAt, now) : "Seen " + age(d.lastSeen, now),
	);
	return item;
}

/**
 * @param {View} view Current dashboard state.
 * @param {Device|undefined} current Scope-wide light reservation.
 * @param {boolean} review Whether this is the visit review.
 * @return {void}
 */
function showList(view, current, review) {
	const { model, found, now } = view;

	text(child(finder, "h1"), review ? "Review visit" : "Devices");
	text(
		child(finder, ".heading p"),
		review
			? "Devices you confirmed in this browser tab."
			: `Flash a light for ${flashWindow / 1000} seconds to identify a device.`,
	);
	el("help").hidden = review;
	el("filters", HTMLFormElement).hidden = review;

	const query = el("search", HTMLInputElement).value;
	const filter = el("filter", HTMLSelectElement).value;
	child(finder, '[type="reset"]').hidden = !query && filter === "all";
	const devices = model.devices.filter((d) =>
		review ? found.has(d.id) : matchesFilter(d, query, filter),
	);
	const summary = listCount(devices, review);
	text(el("count"), summary.text);
	el("count").classList.toggle("online", summary.online > 0);
	text(
		el("light-info"),
		current?.flash ? name(current) + " " + current.flash.state : "One light at a time",
	);
	/** @param {Device} d Listed device. */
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
	message("empty", devices.length ? "" : emptyMessage(review, model.devices.length));
}

/**
 * Show the current operator and scope, including any device list limit.
 * @param {Snapshot} model Current operator and scope.
 * @return {void}
 */
export function showOperator(model) {
	text(el("operator"), model.email);
	text(el("avatar"), model.email.slice(0, 2).toUpperCase());
	text(
		el("scope"),
		[
			model.scope + (model.limited ? " (first " + deviceListLimit + ")" : ""),
			model.admin ? "Admin" : "Operator",
		].join(" · "),
	);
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
 * Clear operator details and destinations when the list cannot be loaded.
 * @param {string} reason Failure to display.
 * @return {void}
 */
export function unavailable(reason) {
	clearLinks(detail);
	list.replaceChildren();
	rows.clear();
	detail.hidden = finder.hidden = el("confirmed").hidden = true;
	for (const id of ["operator", "avatar", "scope"]) text(el(id), "");
	message("loading", "Device list unavailable. " + reason);
}

/**
 * Reconcile the list or selected device and remove links from the inactive view.
 * @param {View} view State at one instant across all controls.
 * @return {void}
 */
export function render(view) {
	const review = location.hash === "#review";
	const { model, found, selected, now } = view;
	const count = model.devices.filter((d) => found.has(d.id)).length;
	const current = lightHolder(model.devices, now);
	if (selected && !finder.hidden) clearLinks(finder);
	if (!selected && !detail.hidden) clearLinks(detail);
	finder.hidden = !!selected;
	detail.hidden = !selected;
	const confirmed = el("confirmed");
	confirmed.hidden = count === 0;
	text(confirmed, String(count));
	for (const link of document.querySelectorAll(".sidebar nav a")) {
		if (link.getAttribute("href") === (review ? "#review" : "#devices"))
			link.setAttribute("aria-current", "page");
		else link.removeAttribute("aria-current");
	}
	if (selected) showDetail(selected, view, current);
	else showList(view, current, review);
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
		if (lit(d, now)) text(child(root, ".state"), lightStatus(d, now, tried.has(d.id)));
		if (pressed(d, now)) {
			if (root === detail) text(child(root, ".hint"), deviceHint(d, now));
			else text(child(root, ".matches small"), age(d.pressedAt, now));
		}
	}
}
