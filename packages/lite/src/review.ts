import { visibleDevice, visibilityArgs } from "./visibility.ts";
import { check, hash, type Operator } from "./common.ts";
import { deviceListLimit, uuid } from "./constants.ts";
import type { Review } from "./operator.ts";

/** Bind edits from an open tab to the verified identity that loaded it. */
function reviewKey(user: Operator) {
	return hash(JSON.stringify([user.subject, user.scope]));
}

/**
 * Read the operator's own selections, including rows beyond the device list cutoff.
 * @return An opaque identity guard and the currently accessible device IDs.
 */
export async function readReview(db: D1Database, user: Operator): Promise<Review> {
	const { results } = await db
		.prepare(`SELECT d.id FROM review_devices v
    JOIN devices d ON d.id=v.device_id
    WHERE v.subject=? AND v.scope=? AND ${visibleDevice}`)
		.bind(user.subject, user.scope, ...visibilityArgs(user))
		.all<{ id: string }>();
	return { key: await reviewKey(user), ids: results.map((row) => row.id) };
}

/**
 * Reconcile visibility and apply the edit atomically. Clear and Undo only touch the IDs in the
 * original selection, so a concurrent addition on another device survives.
 * @param input An identity guard, direction and distinct device IDs.
 * @throws Problem for a stale identity, malformed selection, changed visibility or full list.
 */
export async function editReview(db: D1Database, user: Operator, input: Record<string, unknown>) {
	const { key, ids, add } = input;
	check(key === (await reviewKey(user)), 409, "Your account or group changed. Refresh the list.");
	check(
		typeof add === "boolean" &&
			Array.isArray(ids) &&
			ids.length > 0 &&
			ids.length <= deviceListLimit &&
			ids.every((id) => typeof id === "string" && uuid.test(id)) &&
			new Set(ids).size === ids.length,
		400,
		"Invalid review selection.",
	);
	const values = JSON.stringify(ids);
	// A role change can hide pending selections without firing the device trigger.
	// Prune them in the same transaction so restored permissions cannot exceed the cap.
	const prune = db
		.prepare(`DELETE FROM review_devices WHERE subject=? AND scope=?
    AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.id=review_devices.device_id AND ${visibleDevice})`)
		.bind(user.subject, user.scope, ...visibilityArgs(user));
	if (!add) {
		const remove = db
			.prepare(`DELETE FROM review_devices WHERE subject=? AND scope=?
    AND device_id IN (SELECT value FROM json_each(?)) RETURNING device_id`)
			.bind(user.subject, user.scope, values);
		const [, { results }] = await db.batch<{ device_id: string }>([prune, remove]);
		return { ids: results.map((row) => row.device_id) };
	}
	// Check eligibility and the size of the union before inserting any part of an Undo.
	const insert = db
		.prepare(`WITH eligible AS (
      SELECT d.id FROM json_each(?) j JOIN devices d ON d.id=j.value WHERE ${visibleDevice}
    ), combined AS (
      SELECT device_id FROM review_devices WHERE subject=? AND scope=? UNION SELECT id FROM eligible
    )
    INSERT OR REPLACE INTO review_devices(subject,scope,device_id)
    SELECT ?,?,id FROM eligible WHERE (SELECT COUNT(*) FROM eligible)=?
    AND (SELECT COUNT(*) FROM combined)<=?`)
		.bind(
			values,
			...visibilityArgs(user),
			user.subject,
			user.scope,
			user.subject,
			user.scope,
			ids.length,
			deviceListLimit,
		);
	const [, result] = await db.batch([prune, insert]);
	check(
		result.meta.changes === ids.length,
		409,
		`A device is unavailable or your review list exceeds ${deviceListLimit} devices. Refresh and try again.`,
	);
	return { ids };
}
