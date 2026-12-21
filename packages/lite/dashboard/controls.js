/** @fileoverview Navigation, filters and device actions for the list and detail views. */

import { bindAccessMenu } from "./access-menu.js";
import { openActions } from "./actions.js";
import { pickTarget } from "./bulk.js";
import { browserUrl } from "./launch.js";
import { child, el } from "./dom.js";
import { ask, closeDialog } from "./dialog.js";
import { canClose, canOpen, canRun, quickAction, lockKey } from "./state.js";

/** @import {Change, GetView, Mark} from "../dashboard.js" */

/**
 * Bind delegated device actions and recheck expiring links before navigation.
 * @param {GetView} getView Live snapshot and permissions.
 * @param {Mark} mark Update the operator's saved review list.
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
		if (
			document.hidden ||
			!view?.fresh ||
			!d ||
			browserUrl(view.model, d, view.now) !== link.href
		) {
			event.preventDefault();
			render();
		}
	};
	const openFromList = bindAccessMenu(getView);
	const main = child(document, "main");
	const filters = el("filters", HTMLFormElement);
	main.addEventListener("click", checkLink);
	main.addEventListener("auxclick", checkLink);
	main.addEventListener("click", (event) => {
		const view = getView();
		if (!(event.target instanceof Element)) return;
		const button = event.target.closest("button[data-action]");
		if (!(button instanceof HTMLButtonElement) || button.disabled || !view || document.hidden)
			return;
		const { model, found } = view;
		const id = button.closest("[data-id]")?.getAttribute("data-id");
		const d = model.devices.find((item) => item.id === id);
		if (!d) return;
		const action = button.dataset.action;
		if (action === "confirm") {
			mark(d, !found.has(d.id));
			return;
		}
		if (!view.fresh) return;
		switch (action) {
			case "menu":
				if (button.dataset.revision === d.actions?.revision) openActions(view, d);
				break;
			case "quick": {
				const choice = quickAction(d);
				if (
					!choice ||
					!d.actions ||
					!canRun(d) ||
					view.pending.has(lockKey(d.id, "run")) ||
					button.dataset.choice !== choice.id ||
					button.dataset.revision !== d.actions.revision
				)
					return;
				void change(d, "run", { action: choice.id, revision: d.actions.revision });
				break;
			}
			case "open":
				if (button.closest("#list")) openFromList(button, d);
				else if (canOpen(d)) void change(d, "open", {});
				break;
			case "close":
				if (!canClose(d.session)) return;
				void change(d, "close", { lease: d.session.id });
				break;
			case "approve":
			case "reject":
			case "revoke":
				ask(action, d, model.scope);
				break;
		}
	});

	el("list").addEventListener("change", (event) => {
		const box = event.target;
		if (!(box instanceof HTMLInputElement) || box.type !== "checkbox") return;
		const device = getView()?.model.devices.find((d) => d.id === box.value);
		if (!device) return;
		if (location.hash === "#review/select") mark(device, box.checked);
		else {
			pickTarget(device, box.checked);
			render();
		}
	});
	filters.onsubmit = (event) => event.preventDefault();
	filters.oninput = render;
	// Read the defaults after the browser finishes resetting the form.
	filters.onreset = () => requestAnimationFrame(render);
	window.addEventListener("hashchange", () => {
		closeDialog();
		// Review hides the filters. Start with every device when adding from there.
		if (location.hash === "#review/select") filters.reset();
		render();
		const heading = document.querySelector("section:not([hidden]) h1");
		if (heading instanceof HTMLElement) heading.focus();
		// The phone layout scrolls the body above a reserved navigation area.
		document.body.scrollTop = 0;
		window.scrollTo(0, 0);
	});
}
