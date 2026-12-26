import { check, hmacSha256, type Operator } from "./common.ts";
import { enrollmentKey, expectedLimit, macAddress } from "./constants.ts";
import type { Expected } from "./operator.ts";

/** A listed device whose key matched, with the administrator who listed it. */
export type Grant = { scope: string; actor: string; keyHash: string; added: number };

/**
 * Digests an enrollment key with the deployment seed, so a database copy alone cannot test guesses.
 *
 * @throws Problem with status 400 for a malformed key.
 */
export async function enrollmentKeyHash(env: Env, key: unknown) {
	check(
		typeof key === "string" && enrollmentKey.test(key),
		400,
		"Enter an enrollment key of 16 to 128 characters without spaces.",
	);
	return (await hmacSha256(env.TUNNEL_SEED, "lite:enrollment-key:" + key)).toHex();
}

/** Finds the oldest entry for this MAC and key. Two scopes can expect the same device. */
export function findGrant(db: D1Database, mac: string, keyHash: string) {
	return db
		.prepare(`SELECT scope,actor,key_hash AS keyHash,created_at AS added FROM expected_devices
    WHERE mac=? AND key_hash=? ORDER BY created_at,scope LIMIT 1`)
		.bind(mac, keyHash)
		.first<Grant>();
}

/** Holds while an entry is unchanged. Listing the device again replaces it. Bind {@link entryArgs}. */
export const unchangedEntry = `EXISTS (SELECT 1 FROM expected_devices
    WHERE mac=? AND scope=? AND key_hash=? AND actor=? AND created_at=?)`;

/** Identifies the entry behind a grant for {@link unchangedEntry}. */
export function entryArgs(mac: string, { scope, keyHash, actor, added }: Grant) {
	return [mac, scope, keyHash, actor, added];
}

/** Uses up an entry if the preceding write in the same batch changed one row. */
export function consumeEntry(db: D1Database, mac: string, scope: string) {
	return db
		.prepare("DELETE FROM expected_devices WHERE mac=? AND scope=? AND changes()=1")
		.bind(mac, scope);
}

/** Lists the devices that administrators of this scope expect, without their keys. */
export async function listExpected(db: D1Database, user: Operator): Promise<Expected> {
	check(user.admin, 403, "Approver required");
	const { results } = await db
		.prepare("SELECT mac FROM expected_devices WHERE scope=? ORDER BY mac")
		.bind(user.scope)
		.all<Expected["devices"][number]>();
	return { scope: user.scope, devices: results };
}

/**
 * Adds devices with one shared key, or removes them. Adding a listed device replaces its entry.
 *
 * @param input Displayed scope, direction, MACs (repeats count once) and, when adding, the enrollment key.
 * @return The resulting list.
 * @throws Problem for missing permission, a changed scope, invalid input or a full list.
 */
export async function editExpected(env: Env, user: Operator, input: Record<string, unknown>) {
	check(user.admin, 403, "Approver required");
	const { scope, add, macs, key } = input;
	check(scope === user.scope, 409, "Your group changed. Refresh the list.");
	check(
		typeof add === "boolean" &&
			Array.isArray(macs) &&
			macs.length > 0 &&
			macs.length <= expectedLimit &&
			macs.every((mac) => typeof mac === "string" && macAddress.test(mac)),
		400,
		`Enter 1 to ${expectedLimit} MAC addresses.`,
	);
	const distinct = [...new Set(macs.map((mac: string) => mac.toLowerCase()))];
	const values = JSON.stringify(distinct);
	const db = env.DB;
	if (add) {
		const { meta } = await db
			.prepare(`INSERT INTO expected_devices(mac,scope,key_hash,actor,created_at)
      SELECT value,?2,?3,?4,?5 FROM json_each(?1)
      WHERE (SELECT COUNT(*) FROM (SELECT mac FROM expected_devices WHERE scope=?2
        UNION SELECT value FROM json_each(?1)))<=?6
      ON CONFLICT(mac,scope) DO UPDATE SET
        key_hash=excluded.key_hash,actor=excluded.actor,created_at=excluded.created_at`)
			.bind(
				values,
				user.scope,
				await enrollmentKeyHash(env, key),
				user.subject,
				Date.now(),
				expectedLimit,
			)
			.run();
		check(
			meta.changes === distinct.length,
			409,
			`You can pre-approve up to ${expectedLimit} devices at a time.`,
		);
	} else {
		await db
			.prepare(
				"DELETE FROM expected_devices WHERE scope=? AND mac IN (SELECT value FROM json_each(?))",
			)
			.bind(user.scope, values)
			.run();
	}
	return listExpected(db, user);
}
