/** @fileoverview Read-only action history across the operator's approved devices. */
import { activityLimit, historyLimit } from "../src/operator.ts";
import { fetchActivity } from "./api.js";
import { child, el, text, message } from "./dom.js";
import { duration, feedback, matchesActivity, outcomeLabel } from "./outcome.js";
import { deviceHash } from "./state.js";

/** @import {ActivityEntry,Snapshot} from "../src/operator.ts" */
/** @import {View} from "./state.js" */
const filters = el("activity-filters", HTMLFormElement);
const query = el("activity-search", HTMLInputElement);
const filter = el("activity-filter", HTMLSelectElement);
const list = el("activity-list");
const stamp = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	year: "numeric",
	hour: "numeric",
	minute: "2-digit",
	second: "2-digit",
});
/** @type {Snapshot|undefined} */
let snapshot;
/** @type {ActivityEntry[]|undefined} */
let entries;
/** @type {AbortController|undefined} */
let pending;
let owner = "";

/**
 * @param {ActivityEntry} run Retained request.
 * @param {Map<string,import("../src/operator.ts").Device>} devices Available device destinations.
 * @return {HTMLElement} One request with outcome, origin and timing.
 */
function row(run, devices) {
	const item = /** @type {HTMLElement} */ (
		child(el("activity-row", HTMLTemplateElement).content, "li").cloneNode(true)
	);
	const link = child(item, "a", HTMLAnchorElement);
	const device = devices.get(run.deviceId);
	if (device && !device.pending) link.href = deviceHash(device);
	text(link, run.deviceName);
	text(child(item, ".activity-action"), run.label);
	const status = child(item, ".activity-state");
	status.dataset.outcome = run.state;
	text(status, run.state === "unconfirmed" ? "Unknown" : outcomeLabel(run));
	const note = child(item, ".activity-note");
	text(note, run.state === "unconfirmed" ? outcomeLabel(run) : feedback(run));
	note.hidden = !note.textContent;
	const time = child(item, "time", HTMLTimeElement);
	time.dateTime = new Date(run.queued).toISOString();
	text(time, [stamp.format(run.queued), duration(run)].filter(Boolean).join(" · "));
	text(child(item, ".activity-actor"), run.actor);
	return item;
}

/** Reconciles changed results without disturbing focused links on an unchanged poll. */
function display() {
	el("activity-clear").hidden = !query.value && !filter.value;
	if (!entries || !snapshot) return;
	const visible = entries.filter((run) => matchesActivity(run, query.value, filter.value));
	const devices = new Map(snapshot.devices.map((d) => [d.id, d]));
	const failed = visible.filter((run) => run.state === "failed").length;
	text(el("activity-total"), visible.length + (visible.length === 1 ? " request" : " requests"));
	message("activity-failed", failed ? failed + " failed" : "");
	message(
		"activity-message",
		!entries.length
			? "No actions recorded yet."
			: !visible.length
				? "No matching actions. Clear the filters to see all activity."
				: "",
	);
	const focus = document.activeElement;
	const selected =
		focus instanceof HTMLAnchorElement && list.contains(focus)
			? focus.closest("li")?.dataset.run
			: undefined;
	const rows = visible.map((run) => {
		const item = row(run, devices);
		item.dataset.run = run.id;
		return item;
	});
	list.replaceChildren(...rows);
	if (selected)
		rows
			.find((item) => item.dataset.run === selected)
			?.querySelector("a")
			?.focus({ preventScroll: true });
}

/**
 * Clears old results before an identity change or failed request.
 * @param {string} reason Current loading or error message.
 */
function clearResults(reason) {
	entries = undefined;
	list.replaceChildren();
	text(el("activity-total"), "Recent requests");
	message("activity-failed");
	message("activity-message", reason);
}

filters.onsubmit = (event) => event.preventDefault();
filters.oninput = display;
// Native reset applies control defaults after the reset event finishes.
filters.onreset = () => requestAnimationFrame(display);

/**
 * Fetches only on Activity, once per successful device refresh.
 * @param {View|null} view Active authenticated view, or null when leaving.
 */
export function updateActivity(view) {
	const key = view?.fresh ? view.visitKey : "";
	if (owner !== key) {
		pending?.abort();
		pending = undefined;
		snapshot = undefined;
		owner = key;
		filters.reset();
		clearResults("Loading activity…");
	}
	if (!key || !view || snapshot === view.model || pending) return;
	const model = view.model;
	const changed =
		snapshot?.devices.length !== model.devices.length ||
		model.devices.some(
			(d, i) => snapshot?.devices[i]?.id !== d.id || snapshot?.devices[i]?.pending !== d.pending,
		);
	snapshot = model;
	pending = new AbortController();
	const { signal } = pending;
	void fetchActivity(signal)
		.then((data) => {
			if (signal.aborted) return;
			if (data.email !== model.email || data.scope !== model.scope)
				throw new Error("Operator changed");
			if (!changed && JSON.stringify(entries) === JSON.stringify(data.entries)) return;
			entries = data.entries;
			text(
				el("activity-description"),
				entries.length === activityLimit
					? `Latest ${activityLimit} requests across your devices. Up to ${historyLimit} per device.`
					: `Up to ${historyLimit} recent actions per device.`,
			);
			display();
		})
		.catch(() => {
			if (!signal.aborted) clearResults("Activity unavailable. Refresh to try again.");
		})
		.finally(() => {
			if (!signal.aborted) pending = undefined;
		});
}
