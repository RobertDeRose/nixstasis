/** @fileoverview List, visit and device detail rendering with stable controls across polls. */

import { deviceListLimit } from "../src/constants.ts";
import { checkAccessMenu } from "./access-menu.js";
import { updateActivity } from "./activity.js";
import { updateBulk } from "./bulk.js";
import { browserUrl, launchChoice } from "./launch.js";
import { actionStatus, menuItems, updateProgress } from "./actions.js";
import { child, el, message, text } from "./dom.js";
import {
	operatorLabels,
	accessKind,
	accessLock,
	accessStatus,
	adminLock,
	age,
	canClose,
	canOpen,
	canRun,
	lockKey,
	quickAction,
	canRevoke,
	connecting,
	visitAction,
	visitList,
	deviceHash,
	deviceIconHash,
	deviceHint,
	deviceStatus,
	emptyMessage,
	listCount,
	currentNetwork,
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
 */
function updateAccess(root, d, view) {
	const compact = root !== detail;
	const action = view.pending.get(accessLock(d.id));
	const web = child(root, ".web");
	const url =
		view.fresh && !action
			? compact
				? browserUrl(view.model, d, view.now)
				: readyUrl(d, view.now)
			: undefined;
	const link = child(web, "a", HTMLAnchorElement);
	const open = child(web, '[data-action="open"]', HTMLButtonElement);
	const close = child(root, '[data-action="close"]', HTMLButtonElement);
	const busy = !!action;
	const ssh = accessKind(d, action) === "ssh";
	const status = accessStatus(d, view.now, action, url, view.fresh);
	const choice = compact ? launchChoice(view.model, d) : canOpen(d) ? "open" : undefined;
	open.hidden = !choice || busy;
	open.disabled = !view.fresh;
	if (choice === "choose") open.setAttribute("popovertarget", "access-options");
	else open.removeAttribute("popovertarget");
	text(
		child(open, "span"),
		choice === "choose" ? "Open device" : choice === "terminal" ? "SSH terminal" : "Open device UI",
	);
	text(link, ssh ? "SSH terminal ↗" : "Open web UI ↗");
	link.hidden = !url;
	if (url) link.href = url;
	else link.removeAttribute("href");
	close.hidden = !canClose(d.session) || (ssh && compact && !url);
	close.disabled = busy;
	web.setAttribute("aria-busy", String(busy));
	const connection = child(root, ".connection");
	text(connection, ssh && compact ? "SSH · " + status : status);
	const showProgress = !!d.session || busy || (d.failed && !!choice);
	connection.hidden = !status || (compact && (!!url || !showProgress));
	web.hidden = compact && open.hidden && link.hidden;
}

/**
 * @param {HTMLElement} root Device row or detail.
 * @param {Device} d Listed device.
 * @param {View} view Current dashboard state.
 * @param {"devices"|"review"|"detail"} page Current dashboard page.
 */
function updateUnit(root, d, view, page) {
	const { model, found, pending, now } = view;
	root.dataset.id = d.id;
	const image = child(root, ".lamp img", HTMLImageElement);
	const digest = deviceIconHash(d, view.dark);
	const path = digest
		? "/api/operator/devices/" + encodeURIComponent(d.id) + "/icon/" + digest
		: null;
	if (image.getAttribute("src") !== path) {
		image.classList.remove("loaded");
		if (path) image.src = path;
		else image.removeAttribute("src");
	}
	const fresh = pressed(d, now);
	root.classList.toggle("pressed", fresh);
	root.classList.toggle("online", usable(d));
	root.classList.toggle("pending", d.pending);
	root.classList.toggle("connecting", connecting(d));
	text(child(root, ".host"), d.host || d.mac);
	const address = child(root, ".uplink");
	address.hidden = !d.uplink;
	text(child(address, "span, dt"), d.uplink?.interface ? d.uplink.interface + ":" : "");
	text(child(address, "bdi"), d.uplink?.ip ?? "");
	if (root !== detail) {
		const state = child(root, ".state");
		state.dataset.outcome = d.run?.state ?? "";
		text(state, connecting(d) ? deviceHint(d, now) : actionStatus(d, true));
		updateProgress(
			child(root, ".action-progress", HTMLProgressElement),
			view.fresh ? d : undefined,
		);
	}
	const quick = child(root, ".quick", HTMLButtonElement);
	const choice = quickAction(d);
	quick.hidden = !choice;
	quick.disabled = !view.fresh || !canRun(d) || pending.has(lockKey(d.id, "run"));
	quick.dataset.choice = choice?.id ?? "";
	quick.dataset.revision = d.actions?.revision ?? "";
	text(quick, choice?.label ?? "");
	if (root !== detail) {
		const button = child(root, ".more-actions", HTMLButtonElement);
		button.hidden = !menuItems(d).length;
		button.disabled = quick.disabled;
		button.dataset.revision = quick.dataset.revision;
		button.setAttribute("aria-label", "Actions for " + name(d));
	}
	const confirm = child(root, ".confirm", HTMLButtonElement);
	confirm.disabled = !view.fresh || !!view.savingReview?.has(d.id);
	const added = found.has(d.id);
	const label = visitAction(added, page);
	text(confirm, label);
	confirm.setAttribute("aria-label", label + " · " + name(d));
	if (page === "devices") confirm.setAttribute("aria-pressed", String(added));
	else confirm.removeAttribute("aria-pressed");
	for (const action of ["approve", "reject"]) {
		const button = child(root, '[data-action="' + action + '"]', HTMLButtonElement);
		button.hidden = !d.pending || !model.admin;
		button.disabled = pending.has(adminLock(d.id));
	}
	updateAccess(root, d, view);
}

/**
 * Clones each template directly at its final position.
 * @param {HTMLElement} root Device row or detail.
 */
function setupUnit(root) {
	child(root, ".illustration, .identity").prepend(
		el("lamp", HTMLTemplateElement).content.cloneNode(true),
	);
	const image = child(root, ".lamp img", HTMLImageElement);
	image.onload = () =>
		image.classList.toggle("loaded", image.naturalWidth === 128 && image.naturalHeight === 128);
	image.onerror = () => image.classList.remove("loaded");
	child(root, ".actions").prepend(el("controls", HTMLTemplateElement).content.cloneNode(true));
	const web = el("web-controls", HTMLTemplateElement).content.cloneNode(true);
	const status = el("connection-status", HTMLTemplateElement).content.cloneNode(true);
	const stop = el("stop-access", HTMLTemplateElement).content.cloneNode(true);
	if (root === detail) {
		child(root, ".access").append(web);
		child(root, ".web").append(status, stop);
	} else {
		child(root, ".quick").after(web, child(root, ".more-actions"));
		child(root, ".uplink").after(status);
		child(root, ".text-actions").prepend(stop);
	}
}

setupUnit(detail);

/**
 * @param {Device} d Selected device.
 * @param {View} view Current dashboard state.
 */
function showDetail(d, view) {
	const { model, found, pending, now } = view;
	updateUnit(detail, d, view, "detail");
	const ssh = accessKind(d, pending.get(accessLock(d.id))) === "ssh";
	text(el("detail-title"), ssh || d.ssh ? "Device access" : "Device web UI");
	text(el("access-label"), ssh ? "SSH access" : "Web access");
	text(child(detail, "h1"), name(d));
	text(child(detail, "#device-hint"), deviceHint(d, now, found.has(d.id)));
	text(child(detail, ".status"), deviceStatus(d));
	text(child(detail, ".seen"), connecting(d) ? "Not yet" : age(d.lastSeen, now));
	text(child(detail, ".mac"), d.mac);
	const deviceName = child(detail, ".name");
	const hostname = d.host?.replace(/\.local\.?$/i, "") || d.name;
	text(deviceName, hostname || d.mac);
	if (deviceName.parentElement) deviceName.parentElement.hidden = !hostname || hostname === name(d);
	child(detail, ".network").hidden = !d.sharedIp;
	const revoke = child(detail, '[data-action="revoke"]', HTMLButtonElement);
	revoke.hidden = !model.admin || !canRevoke(d);
	revoke.disabled = pending.has(adminLock(d.id));
}

/**
 * @param {Device} d Listed device.
 * @param {View} view Current dashboard state.
 * @param {ReturnType<typeof visitList>} mode List page and selection state.
 * @param {Map<string,Device>=} checked Bulk targets, independent of the current visit.
 * @return {HTMLElement} Stable list item.
 */
function row(d, view, { review, selecting }, checked) {
	const { now } = view;
	let item = rows.get(d.id);
	if (!item) {
		item = /** @type {HTMLElement} */ (
			child(el("row", HTMLTemplateElement).content, "li").cloneNode(true)
		);
		setupUnit(item);
		rows.set(d.id, item);
	}
	updateUnit(item, d, view, review ? "review" : "devices");
	const link = child(item, ".name", HTMLAnchorElement);
	const pick = child(item, ".pick");
	pick.hidden = !selecting && !checked;
	child(item, ".actions").hidden = !pick.hidden;
	if (!pick.hidden) {
		link.removeAttribute("href");
		const box = child(pick, "input", HTMLInputElement);
		box.value = d.id;
		box.disabled = selecting && (!view.fresh || !!view.savingReview?.has(d.id));
		box.checked = (checked ?? view.found).has(d.id);
		box.setAttribute("aria-label", name(d) + " · " + d.mac);
	} else {
		link.href = deviceHash(d);
	}
	text(link, name(d));
	const match = child(item, ".matches");
	text(child(match, "span"), rowStatus(d, now));
	text(
		child(match, "small"),
		pressed(d, now) ? age(d.pressedAt, now) : connecting(d) ? "" : "Seen " + age(d.lastSeen, now),
	);
	return item;
}

/**
 * @param {View} view Current dashboard state.
 * @param {ReturnType<typeof visitList>} mode List page and selection state.
 * @param {number} count Visit size across all filters.
 */
function showList(view, mode, count) {
	const { model, found, now } = view;
	const { review, selecting } = mode;
	el("finish-visit").hidden = !selecting;
	message("selected-count", selecting ? count + " selected" : "");
	const clear = el("clear-visit", HTMLButtonElement);
	clear.disabled = !view.fresh || !!view.savingReview?.size;
	text(clear, view.cleared ? "Undo" : "Clear list (" + count + ")");
	text(child(finder, "h1"), selecting ? "Edit list" : review ? "Review" : "Devices");
	el("help").hidden = review || selecting;
	el("filters").hidden = review;

	const query = el("search", HTMLInputElement).value;
	const filter = el("filter", HTMLSelectElement).value;
	child(finder, '[type="reset"]').hidden = !query && filter === "all";
	const filtered = model.devices
		.map((d) => currentNetwork(d, now, view.fresh))
		.filter((d) => (review ? found.has(d.id) : matchesFilter(d, query, filter)));
	const bulk = updateBulk(
		view,
		selecting || (review && view.savingReview?.size) ? undefined : filtered,
		review,
	);
	el("edit-visit").hidden = !review || !!bulk;
	clear.hidden = !review || !!bulk || (!count && !view.cleared);
	const devices = bulk?.devices ?? filtered;
	list.classList.toggle("selecting", selecting || !!bulk);
	text(
		child(finder, ".heading p"),
		bulk
			? review
				? "Select devices from your review list for this action."
				: "Select devices for this action. Filtering clears hidden selections."
			: selecting
				? "Check devices to add them. Uncheck to remove them."
				: review
					? "Your list syncs wherever you sign in to this group."
					: "Press the device button to move it to the top of the list.",
	);
	const summary = listCount(devices, review, count);
	text(el("count"), bulk ? devices.length + " eligible" : summary.text);
	el("count").classList.toggle("online", summary.online > 0);
	/**
	 * @param {Device} d Listed device.
	 * @return {number} Sort priority, highest for the latest button press.
	 */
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
		const item = row(d, view, mode, bulk?.checked);
		if (list.children[index] === item) return;
		const focused = document.activeElement;
		list.insertBefore(item, list.children[index] ?? null);
		if (focused instanceof HTMLElement && item.contains(focused))
			focused.focus({ preventScroll: true });
	});
	message(
		"empty",
		devices.length
			? ""
			: review && view.cleared && !count
				? "Review list cleared."
				: bulk
					? review
						? "No devices in this review list can run this action."
						: "No eligible devices. Check your filters or choose another action."
					: emptyMessage(review, model.devices.length, count),
	);
}

/**
 * Keeps initials underneath until the photo decodes. Clears the old photo on
 * account changes even when the next operator has the same initials.
 * @param {string} initials Fallback text.
 * @param {string | undefined} jpeg Validated base64 JPEG.
 */
function showAvatar(initials, jpeg) {
	const avatar = el("avatar");
	text(avatar, initials);
	const current = avatar.querySelector("img");
	const src = jpeg ? "data:image/jpeg;base64," + jpeg : null;
	if (current?.getAttribute("src") === src) return;
	current?.remove();
	if (!src) return;
	const photo = new Image();
	photo.alt = "";
	photo.hidden = true;
	photo.onload = () => {
		photo.hidden = false;
	};
	photo.src = src;
	avatar.append(photo);
}

/**
 * Shows the current operator and scope, including any device list limit.
 * @param {Snapshot} model Current operator and scope.
 * @param {import("../src/operator.ts").Profile|null} profile Optional display labels.
 */
export function showOperator(model, profile) {
	const { user, initials, scope } = operatorLabels(model, profile);
	text(el("operator"), user);
	showAvatar(initials, profile?.avatarJpeg);
	text(
		el("scope"),
		[
			scope + (model.limited ? " (first " + deviceListLimit + ")" : ""),
			model.admin ? "Admin" : "Operator",
		].join(" · "),
	);
	el("loading").hidden = true;
}

/**
 * Removes inactive interface labels, addresses and destinations, including hidden rows left from a previous route.
 * @param {HTMLElement} root Inactive section.
 */
function clearInactive(root) {
	for (const ip of root.querySelectorAll(".uplink bdi, .uplink span, .uplink dt"))
		ip.textContent = "";
	for (const link of root.querySelectorAll(".web a[href]")) {
		link.removeAttribute("href");
		link.setAttribute("hidden", "");
	}
}

/**
 * Clears operator details and destinations when the list cannot be loaded.
 * @param {string} reason Failure to display.
 */
export function unavailable(reason) {
	for (const link of document.querySelectorAll(".sidebar nav a[aria-current]"))
		link.removeAttribute("aria-current");
	clearInactive(detail);
	list.replaceChildren();
	checkAccessMenu();
	rows.clear();
	detail.hidden = finder.hidden = el("activity").hidden = el("confirmed").hidden = true;
	updateActivity(null);
	for (const id of ["operator", "avatar", "scope"]) text(el(id), "");
	message("loading", "Device list unavailable. " + reason);
}

/**
 * Reconciles the list or selected device and removes links from the inactive view.
 * @param {View} view State at one instant across all controls.
 */
export function render(view) {
	const mode = visitList(location.hash);
	const { found, selected } = view;
	const count = found.size;
	const activity = location.hash === "#activity";
	const page = activity ? "#activity" : mode.review || mode.selecting ? "#review" : "#devices";
	if ((activity || selected) && !finder.hidden) clearInactive(finder);
	if (!selected && !detail.hidden) clearInactive(detail);
	finder.hidden = activity || !!selected;
	el("activity").hidden = !activity;
	document.title =
		(activity ? "Activity" : page === "#review" ? "Review" : "Devices") + " · Nixstasis Lite";
	const refresh = el("refresh");
	refresh.title = activity ? "Refresh activity" : "Refresh devices";
	refresh.setAttribute("aria-label", refresh.title);
	updateActivity(activity ? view : null);
	detail.hidden = !selected;
	const confirmed = el("confirmed");
	confirmed.hidden = count === 0;
	text(confirmed, String(count));
	for (const link of document.querySelectorAll(".sidebar nav a")) {
		if (link.getAttribute("href") === page) link.setAttribute("aria-current", "page");
		else link.removeAttribute("aria-current");
	}
	if (selected || activity) {
		updateBulk(view);
		if (selected) showDetail(currentNetwork(selected, view.now, view.fresh), view);
	} else showList(view, mode, count);
	checkAccessMenu();
}

/**
 * Refreshes only running countdowns between transitions.
 * @param {View} view Current dashboard state.
 */
export function updateTimes({ model, now }) {
	for (const d of model.devices) {
		const root = detail.hidden ? rows.get(d.id) : detail.dataset.id === d.id ? detail : null;
		if (!root) continue;

		if (pressed(d, now)) {
			if (root === detail) text(child(root, "#device-hint"), deviceHint(d, now));
			else text(child(root, ".matches small"), age(d.pressedAt, now));
		}
	}
}
