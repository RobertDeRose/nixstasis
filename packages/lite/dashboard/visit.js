/** @fileoverview Reconcile saved Review membership with edits in flight in this tab. */

import { postReview } from "./api.js";

/** @import {Snapshot} from "../src/operator.ts" */
/** @import {View} from "./state.js" */
/** @typedef {Pick<View,"found"|"visitKey"|"cleared"> & {savingReview:Set<string>}} Visit */
/** @typedef {"clear"|"undo"|{id:string, add:boolean}} VisitEdit */

/**
 * Keeps a stable owner for callbacks. A poll started before an edit must never
 * undo it. The dashboard requests a fresh snapshot as the last write settles.
 * @param {Snapshot} data New operator snapshot.
 * @param {Visit|undefined} previous Last visit in this tab.
 * @return {Visit} Current selections for the verified operator and group.
 */
export function loadVisit({ review }, previous) {
	if (review.key !== previous?.visitKey)
		return { found: new Set(review.ids), visitKey: review.key, savingReview: new Set() };
	if (!previous.savingReview.size) {
		previous.found = new Set(review.ids);
		// Another browser may have already restored some or all cleared devices.
		if (previous.cleared) {
			for (const id of previous.found) previous.cleared.delete(id);
			if (!previous.cleared.size) delete previous.cleared;
		}
	}
	return previous;
}

/**
 * Updates selection immediately. Independent device edits can save in parallel.
 * Restores only IDs that this tab actually removed, even if another tab edited
 * the list before the clear reached the Worker.
 * @param {Visit} visit Current operator's list.
 * @param {VisitEdit} edit Selection change.
 * @param {typeof postReview=} save Persist a single delta.
 * @return {Promise<void>} Resolves after the Worker confirms the edit.
 * @throws {Error} Reverts the optimistic change if the write fails.
 */
export async function editVisit(visit, edit, save = postReview) {
	const { found, savingReview } = visit;
	const add = typeof edit === "string" ? edit === "undo" : edit.add;
	const ids =
		edit === "clear" ? [...found] : edit === "undo" ? [...(visit.cleared ?? [])] : [edit.id];
	if (!ids.length || ids.some((id) => savingReview.has(id))) return;
	const prior = visit.cleared;
	if (edit === "clear") visit.cleared = new Set(ids);
	else delete visit.cleared;
	const undo = visit.cleared;
	for (const id of ids) {
		savingReview.add(id);
		if (add) found.add(id);
		else found.delete(id);
	}
	try {
		const result = await save(visit.visitKey, add, ids);
		if (undo && visit.cleared === undo) {
			if (result.ids.length) visit.cleared = new Set(result.ids);
			else delete visit.cleared;
		}
	} catch (error) {
		for (const id of ids) {
			if (add) found.delete(id);
			else found.add(id);
		}
		if (visit.cleared === undo) visit.cleared = prior;
		throw error;
	} finally {
		for (const id of ids) savingReview.delete(id);
	}
}
