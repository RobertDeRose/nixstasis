/** @fileoverview Tab-local visit storage, navigation, filters and operator actions. */

import { announce, el, message } from "./dom.js";
import { ask, bindDialog, closeDialog } from "./dialog.js";
import { bindSsh } from "./ssh.js";
import { active, canClose, deviceHash, LIGHT_LOCK, name, pressed, readyUrl } from "./state.js";

/** @import {Change, GetView, Snapshot, View} from "./state.js" */
/** @typedef {Pick<View,"found"|"tried"|"visitKey">} Visit */

/**
 * @param {Snapshot} data New operator snapshot.
 * @param {Visit|undefined} previous Last visit in this tab.
 * @return {Visit} In-memory confirmations scoped to this operator and scope.
 */
export function loadVisit(data, previous) {
	const key = "mini.visit." + JSON.stringify([data.scope, data.email]);
	if (key === previous?.visitKey) return previous;
	closeDialog();
	let found = new Set();
	try {
		const saved = JSON.parse(sessionStorage.getItem(key));
		if (Array.isArray(saved)) found = new Set(saved.filter((id) => typeof id === "string"));
	} catch {
		// Storage can be unavailable in private browsing. Keep this visit in memory.
	}
	return { found, tried: new Set(), visitKey: key };
}

/**
 * @param {GetView} getView Live snapshot and permissions.
 * @param {Change} change Submit an action.
 * @param {() => void} render Reconcile both views.
 * @return {void}
 */
export function bindControls(getView, change, render) {
	/** @type {import("./state.js").Mark} */
	const mark = (d, add) => {
		const { found, visitKey, now, pending } = getView();
		if (add) found.add(d.id);
		else found.delete(d.id);
		try {
			sessionStorage.setItem(visitKey, JSON.stringify([...found]));
		} catch {
			message("error", "This visit is only available until you reload the page.");
		}
		announce(name(d) + (add ? " added to this visit." : " removed from this visit."));
		if (add && !pending.has(LIGHT_LOCK) && active(d, now) && d.flash.state !== "stopping")
			void change(d, "stop", { flash: d.flash.id });
		else render();
	};

	bindDialog(getView, mark, change);
	bindSsh(getView, change);

	// A timer can be delayed while a tab is backgrounded.
	const checkLink = (event) => {
		const link = event.target.closest(".web a");
		if (!link) return;
		const view = getView();
		const id = link.closest("[data-id]").dataset.id;
		const d = view?.model.devices.find((item) => item.id === id);
		if (!view?.fresh || !d || readyUrl(d, view.now) !== link.href) {
			event.preventDefault();
			render();
		}
	};
	const main = document.querySelector("main");
	const filters = el("filters", HTMLFormElement);
	main.addEventListener("click", checkLink);
	main.addEventListener("auxclick", checkLink);
	main.addEventListener("click", (event) => {
		const view = getView();
		if (!(event.target instanceof Element)) return;
		const button = event.target.closest("button[data-action]");
		if (!(button instanceof HTMLButtonElement) || button.disabled || !view) return;
		const { model, now, found, tried } = view;
		const id = button.closest("[data-id]")?.getAttribute("data-id");
		const d = model.devices.find((item) => item.id === id);
		if (!d) return;
		const action = button.dataset.action;
		switch (action) {
			case "flash":
				if (active(d, now)) void change(d, "stop", { flash: d.flash.id });
				else if (!model.devices.some((item) => active(item, now))) void change(d, "flash", {});
				break;
			case "open":
				if (d.pending || !d.online || !d.web || d.session) return;
				location.hash = deviceHash(d);
				void change(d, "open", {});
				break;
			case "close":
				if (!d.session || !canClose(d.session)) return;
				void change(d, "close", { lease: d.session.id });
				break;
			case "confirm":
				if (found.has(d.id)) mark(d, false);
				else if (pressed(d, now)) ask("press", d, model.scope);
				else if (tried.has(d.id)) mark(d, true);
				else ask("label", d, model.scope);
				break;
			case "approve":
			case "reject":
			case "revoke":
			case "label":
				ask(action, d, model.scope);
				break;
		}
	});

	el("check").onclick = () => ask("label", undefined, getView().model.scope);
	el("filter-toggle").onclick = () => {
		const show = filters.hidden;
		el("filter-toggle").setAttribute("aria-expanded", String(show));
		if (!show) filters.reset();
		render();
		if (show) el("search", HTMLInputElement).focus();
	};
	filters.onsubmit = (event) => event.preventDefault();
	filters.oninput = render;
	filters.onreset = () => queueMicrotask(render);
	window.addEventListener("hashchange", () => {
		closeDialog();
		render();
		const heading = document.querySelector("section:not([hidden]) h1");
		if (heading instanceof HTMLElement) heading.focus();
		window.scrollTo(0, 0);
	});
}
