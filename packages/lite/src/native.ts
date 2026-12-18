/** @fileoverview Single-use handoff from an authenticated dashboard to local OpenSSH. */
import { check, type Operator } from "./common.ts";
import { minute, onlineWindow } from "./constants.ts";
import { publicKey } from "./keys.ts";
import { open } from "./leases.ts";

/**
 * Prepare a two-minute link without provisioning, reserving the board or accepting a key.
 * @param device Approved device selected by the technician.
 * @return Opaque identifier and validity interval for the dashboard.
 * @throws Problem if the device or operator cannot start SSH.
 */
export async function prepareNative(env: Env, user: Operator, device: string) {
	check(user.ssh, 403, "SSH permission required");
	const id = crypto.randomUUID();
	const now = Date.now();
	const lifetime = 2 * minute;
	const result =
		await env.DB.prepare(`INSERT INTO native_launches(id,device_id,subject,email,scope,pin,expires)
 SELECT ?1,id,?2,?3,scope,ssh_pin,?4 FROM devices
 WHERE id=?5 AND scope=?6 AND status='approved' AND ssh_host=ssh_pin AND last_seen>=?7
 AND NOT EXISTS(SELECT 1 FROM leases WHERE device_id=?5)
 ON CONFLICT(device_id,subject) DO UPDATE SET id=excluded.id,email=excluded.email,scope=excluded.scope,
 pin=excluded.pin,expires=excluded.expires`)
			.bind(id, user.subject, user.email, now + lifetime, device, user.scope, now - onlineWindow)
			.run();
	check(result.meta.changes === 1, 409, "Check the device connection and host pin.");
	return { id, lifetime };
}

/**
 * Consume the matching launch before reserving a normal SSH lease. A copied link alone
 * cannot identify the operator, select the SSH account or change the pinned key.
 * @param id Launch ID from the local SSH alias.
 * @param key Newly generated Ed25519 public key.
 * @return Device and lease IDs for polling and scoped cleanup.
 * @throws Problem on replay, expiry, identity mismatch or a changed device.
 */
export async function connectNative(env: Env, user: Operator, id: string, key: unknown) {
	check(user.ssh, 403, "SSH permission required");
	check(publicKey(key), 400, "Expected a temporary Ed25519 key.");
	const row = await env.DB.prepare(`DELETE FROM native_launches
 WHERE id=? AND subject=? AND email=? AND scope=? AND expires>?
 RETURNING device_id,pin`)
		.bind(id, user.subject, user.email, user.scope, Date.now())
		.first<{ device_id: string; pin: string }>();
	check(row, 403, "Open a new native link in Lite with the same account.");
	const lease = await open(env, user, row.device_id, "ssh", { publicKey: key, pin: row.pin });
	return { device: row.device_id, lease };
}

/** Remove unclaimed links without retaining a history of unused device selections. */
export function pruneNative(env: Env) {
	return env.DB.prepare("DELETE FROM native_launches WHERE expires<=?").bind(Date.now()).run();
}
