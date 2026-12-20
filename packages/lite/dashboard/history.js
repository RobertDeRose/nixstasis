/** @fileoverview Load the current device's history only while expanded. */
import { fetchHistory } from "./api.js";
import { el, text } from "./dom.js";
import { describeRun } from "./outcome.js";

/** @import {View} from "./state.js" */
/** @import {HistoryEntry} from "../src/operator.ts" */
const panel = el("action-history", HTMLDetailsElement);
const list = el("history-list");
const status = el("history-status");
let owner = "",
	signature = "";
/** @type {AbortController|undefined} */
let pending;
/** @type {View|null} */
let latest = null;

/** @param {HistoryEntry} run Scoped action record. */
function line(run) {
	const item = document.createElement("li");
	const description = document.createElement("strong");
	const meta = document.createElement("small");
	const duration =
		run.finished && run.started
			? Math.max(0, Math.round((run.finished - run.started) / 1000)) + " sec"
			: "";
	description.dataset.outcome = run.state;
	text(description, describeRun(run));
	text(
		meta,
		[new Date(run.queued).toLocaleString(), run.actor, duration].filter(Boolean).join(" · "),
	);
	item.append(description, meta);
	return item;
}

/** @param {View|null} view Current scope, identity and selection. */
export function updateHistory(view) {
	latest = view;
	const device = view?.selected;
	const key =
		view?.fresh && device && !device.pending ? JSON.stringify([view.visitKey, device.id]) : "";
	if (owner !== key) {
		owner = key;
		panel.open = false;
		list.replaceChildren();
		text(status, "");
	}
	panel.hidden = !key;
	if (!key || !device || !panel.open) {
		pending?.abort();
		signature = "";
		return;
	}
	const next = JSON.stringify(device.run);
	if (next === signature) return;
	signature = next;
	pending?.abort();
	pending = new AbortController();
	const { signal } = pending;
	text(status, "Loading history…");
	void fetchHistory(device.id, signal)
		.then((rows) => {
			if (signal.aborted) return;
			list.replaceChildren(...rows.map(line));
			text(status, rows.length ? "" : "No recent actions.");
		})
		.catch(() => {
			if (signal.aborted) return;
			list.replaceChildren();
			text(status, "History unavailable. Reopen to retry.");
		});
}
panel.ontoggle = () => updateHistory(latest);
