/** @fileoverview Tab-local visit storage scoped to the operator and scope. */

/** @import {Snapshot} from "../src/operator.ts" */
/** @import {View} from "./state.js" */
/** @typedef {Pick<View,"found"|"tried"|"visitKey">} Visit */

/**
 * Reuse the current visit or restore confirmations from this tab's storage.
 * @param {Snapshot} data New operator snapshot.
 * @param {Visit|undefined} previous Last visit in this tab.
 * @return {Visit} In-memory confirmations scoped to this operator and scope.
 */
export function loadVisit(data, previous) {
	const key = "mini.visit." + JSON.stringify([data.scope, data.email]);
	if (key === previous?.visitKey) return previous;
	let found = new Set();
	try {
		const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
		if (Array.isArray(saved)) found = new Set(saved.filter((id) => typeof id === "string"));
	} catch {
		// Storage can be unavailable in private browsing. Keep this visit in memory.
	}
	return { found, tried: new Set(), visitKey: key };
}

/**
 * Persist explicit confirmations when tab storage is available.
 * @param {Visit} visit Current in-memory visit.
 * @return {boolean} Whether confirmations will survive a reload.
 */
export function saveVisit({ visitKey, found }) {
	try {
		sessionStorage.setItem(visitKey, JSON.stringify([...found]));
		return true;
	} catch {
		return false;
	}
}
