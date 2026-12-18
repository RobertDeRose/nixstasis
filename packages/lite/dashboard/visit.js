/** @fileoverview Tab-local visit storage scoped to the operator and scope. */

/** @import {Snapshot} from "../src/operator.ts" */
/** @import {View} from "./state.js" */
/** @typedef {Pick<View,"found"|"visitKey"|"cleared">} Visit */
/** @typedef {"clear"|"undo"|{id:string, add:boolean}} VisitEdit */

/**
 * Reuse the current visit or restore selections from this tab's storage.
 * @param {Snapshot} data New operator snapshot.
 * @param {Visit|undefined} previous Last visit in this tab.
 * @return {Visit} In-memory selections scoped to this operator and scope.
 */
export function loadVisit(data, previous) {
	const key = "lite.visit." + JSON.stringify([data.scope, data.email]);
	if (key === previous?.visitKey) return previous;
	let found = new Set();
	try {
		const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
		if (Array.isArray(saved)) found = new Set(saved.filter((id) => typeof id === "string"));
	} catch {
		// Storage can be unavailable in private browsing. Keep this visit in memory.
	}
	return { found, visitKey: key };
}

/**
 * Keep one undo in memory for this operator until the next selection or reload.
 * @param {Visit} visit Current tab's visit.
 * @param {VisitEdit} edit Edit one device, clear the list or undo the clear.
 * @return {void}
 */
export function editVisit(visit, edit) {
	if (edit === "clear") {
		if (!visit.found.size) return;
		visit.cleared = visit.found;
		visit.found = new Set();
		return;
	}
	if (edit === "undo") {
		if (visit.cleared) visit.found = visit.cleared;
	} else if (edit.add) visit.found.add(edit.id);
	else visit.found.delete(edit.id);
	delete visit.cleared;
}

/**
 * Persist explicit selections when tab storage is available.
 * @param {Visit} visit Current in-memory visit.
 * @return {boolean} Whether selections will survive a reload.
 */
export function saveVisit({ visitKey, found }) {
	try {
		sessionStorage.setItem(visitKey, JSON.stringify([...found]));
		return true;
	} catch {
		return false;
	}
}
