/** @fileoverview A single list popover, bound to the device that opened it. */
import { child, el, message } from "./dom.js";
import { launchChoice, openTab } from "./launch.js";
import { accessLock } from "./state.js";

/** @import {Device} from "../src/operator.ts" */
/** @import {GetView} from "../dashboard.js" */
/** @import {Route} from "./launch.js" */

const menu = el("access-options");
/** @type {HTMLButtonElement|undefined} */
let trigger;

/** Keeps the choices beside the invoking button, including on the last visible row. */
function position() {
	if (!trigger || !menu.matches(":popover-open")) return;
	const rect = trigger.getBoundingClientRect();
	if (!rect.width || rect.bottom < 0 || rect.top > innerHeight) return menu.hidePopover();
	const top =
		rect.bottom + menu.offsetHeight + 6 <= innerHeight
			? rect.bottom + 6
			: rect.top - menu.offsetHeight - 6;
	menu.style.top = Math.max(6, top) + "px";
	menu.style.left = Math.max(6, Math.min(rect.right, innerWidth - 6) - menu.offsetWidth) + "px";
}

/**
 * @param {GetView} getView Read fresh permissions at the actual click.
 * @return {(button:HTMLButtonElement, d:Device)=>void} Handler for list access buttons.
 */
export function bindAccessMenu(getView) {
	/**
	 * @param {HTMLButtonElement} button Row trigger.
	 * @param {Route} action Chosen destination.
	 */
	function launch(button, action) {
		const view = getView();
		const id = button.closest("[data-id]")?.getAttribute("data-id");
		const d = view?.model.devices.find((item) => item.id === id);
		if (
			!view?.fresh ||
			!d ||
			document.hidden ||
			button.hidden ||
			button.disabled ||
			view.pending.has(accessLock(d.id))
		)
			return;
		const choice = launchChoice(view.model, d);
		if (choice !== "choose" && choice !== action) return;
		try {
			openTab(view.model, d, action);
			message("error");
		} catch (error) {
			message("error", error instanceof Error ? error.message : "Could not open a new tab.");
			el("error").scrollIntoView({ block: "nearest" });
		}
	}
	menu.ontoggle = () => {
		if (!menu.matches(":popover-open")) {
			trigger = undefined;
			return;
		}
		position();
		child(menu, "button", HTMLButtonElement).focus({ preventScroll: true });
	};
	menu.onclick = (event) => {
		if (!(event.target instanceof Element) || !trigger) return;
		const action = event.target.closest("button")?.dataset.launch;
		if (action !== "open" && action !== "terminal") return;
		const button = trigger;
		menu.hidePopover();
		button.focus({ preventScroll: true });
		launch(button, action);
	};
	menu.onkeydown = (event) => {
		if (event.key === "ArrowUp" || event.key === "ArrowDown") {
			event.preventDefault();
			child(menu, "button:not(:focus)", HTMLButtonElement).focus();
		}
	};
	window.addEventListener("resize", position);
	window.addEventListener("scroll", position, true);
	document.addEventListener("visibilitychange", () => menu.hidePopover());
	window.addEventListener("hashchange", () => menu.hidePopover());
	return (button, d) => {
		const view = getView();
		if (!view) return;
		const choice = launchChoice(view.model, d);
		if (choice === "choose") trigger = button;
		else if (choice) launch(button, choice);
	};
}

/** Closes a stale popover if the row was removed or lost either route. */
export function checkAccessMenu() {
	if (trigger && (!trigger.isConnected || trigger.hidden || !trigger.hasAttribute("popovertarget")))
		menu.hidePopover();
	else position();
}
