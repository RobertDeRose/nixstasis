/** @fileoverview Operator profile and photo lifetime across dashboard refreshes. */
import { fetchProfile } from "./api.js";
import { el } from "./dom.js";
import { loadPhoto } from "./graph.js";
import { showOperator } from "./views.js";

/** @import {Profile, Snapshot} from "../src/operator.ts" */
/** @typedef {{model: Snapshot, profile: Profile|null}} Session */
const connectPhoto = el("connect-photo", HTMLButtonElement);
/** @type {Session|undefined} */
let session;

/**
 * Refreshes the profile once per Access session, keeping the latest device list limits.
 * @param {Snapshot|null} model Verified snapshot, or null after a failed read.
 */
export function updateProfile(model) {
	if (
		!model ||
		!session ||
		session.model.review.key !== model.review.key ||
		session.model.issuedAt !== model.issuedAt
	) {
		connectPhoto.hidden = true;
		connectPhoto.onclick = null;
		session = undefined;
		if (!model) return;
		session = { model, profile: null };
		void load(session);
	}
	session.model = model;
	showOperator(model, session.profile);
}

/**
 * @param {Session} owner Session that requested the profile.
 * @return {Promise<void>} Resolves after profile and optional photo lookup.
 */
async function load(owner) {
	const result = await fetchProfile();
	if (
		session !== owner ||
		result?.email !== owner.model.email ||
		result.scope !== owner.model.scope
	)
		return;
	owner.profile = result;
	showOperator(owner.model, result);
	await loadPhoto(
		result,
		connectPhoto,
		() => session === owner,
		() => showOperator(owner.model, result),
	);
}
