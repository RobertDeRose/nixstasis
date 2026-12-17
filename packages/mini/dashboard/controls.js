/** @fileoverview Navigation, filters and device actions for the list and detail views. */

import { child, el } from "./dom.js";
import { ask, closeDialog } from "./dialog.js";
import {
	canClose,
	canFlash,
	canOpen,
	canStop,
	deviceHash,
	lightHolder,
	pressed,
	readyUrl,
} from "./state.js";

/** @import {Change, GetView, Mark} from "../dashboard.js" */

/**
 * Bind delegated device actions and recheck expiring links before navigation.
 * @param {GetView} getView Live snapshot and permissions.
 * @param {Mark} mark Record or undo an explicit visit confirmation.
 * @param {Change} change Submit an action.
 * @param {() => void} render Reconcile both views.
 * @return {void}
 */
export function bindControls(getView, mark, change, render) {
	/**
	 * Recheck links at click time because expiry timers can lag in background tabs.
	 * @param {MouseEvent} event Primary or auxiliary click.
	 */
	const checkLink = (event) => {
		if (!(event.target instanceof Element)) return;
		const link = event.target.closest(".web a");
		if (!(link instanceof HTMLAnchorElement)) return;
		const view = getView();
		const id = link.closest("[data-id]")?.getAttribute("data-id");
		const d = view?.model.devices.find((item) => item.id === id);
		if (document.hidden || !view?.fresh || !d || readyUrl(d, view.now) !== link.href) {
			event.preventDefault();
			render();
		}
	};
	const main = child(document, "main");
	const filters = el("filters", HTMLFormElement);
	main.addEventListener("click", checkLink);
	main.addEventListener("auxclick", checkLink);
	main.addEventListener("click", (event) => {
		const view = getView();
		if (!(event.target instanceof Element)) return;
		const button = event.target.closest("button[data-action]");
		if (
			!(button instanceof HTMLButtonElement) ||
			button.disabled ||
			!view?.fresh ||
			document.hidden
		)
			return;
		const { model, now, found, tried } = view;
		const id = button.closest("[data-id]")?.getAttribute("data-id");
		const d = model.devices.find((item) => item.id === id);
		if (!d) return;
		const action = button.dataset.action;
		switch (action) {
			case "stop":
				if (canStop(d, now, button.dataset.flashId ?? ""))
					void change(d, "stop", { flash: d.flash.id });
				break;
			case "flash":
				if (!lightHolder(model.devices, now) && canFlash(d)) void change(d, "flash", {});
				break;
			case "open":
				if (!canOpen(d)) return;
				location.hash = deviceHash(d);
				void change(d, "open", {});
				break;
			case "close":
				if (!canClose(d.session)) return;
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

	el("check").onclick = () => {
		const view = getView();
		if (view) ask("label", undefined, view.model.scope);
	};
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
