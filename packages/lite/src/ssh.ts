import { audit, check, type Operator } from "./common.ts";
import { publicKey } from "./keys.ts";
import { onlineWindow } from "./constants.ts";

/**
 * Formats a validated public key as an OpenSSH SHA-256 fingerprint.
 *
 * @param key A canonical Ed25519 public key.
 * @return The unpadded SHA256 fingerprint shown by OpenSSH.
 */
export async function fingerprint(key: string) {
	const bytes = Uint8Array.fromBase64(key.slice(12));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return "SHA256:" + new Uint8Array(digest).toBase64({ omitPadding: true });
}

/**
 * Replaces the pin after a host key change, only with the observed key the approver verified out of band.
 *
 * @param expected Fingerprint obtained independently from the device.
 * @throws Problem if the key differs or the device is unavailable, busy or outside the administrator's scope.
 */
export async function pinHost(env: Env, user: Operator, id: string, expected: unknown) {
	check(user.admin, 403, "Approver required");
	const db = env.DB;
	const key = await db
		.prepare("SELECT ssh_host FROM devices WHERE id=? AND status='approved' AND scope=?")
		.bind(id, user.scope)
		.first<string>("ssh_host");
	check(key && publicKey(key), 409, "SSH is unavailable");
	check(expected === (await fingerprint(key)), 409, "Check the SSH fingerprint on the device");
	const [result] = await db.batch([
		db
			.prepare(`UPDATE devices SET ssh_pin=?1 WHERE id=?2 AND status='approved' AND scope=?3
			AND ssh_host=?1 AND ssh_pin IS NOT ?1 AND last_seen>=?4
			AND NOT EXISTS (SELECT 1 FROM leases WHERE device_id=?2)`)
			.bind(key, id, user.scope, Date.now() - onlineWindow),
		audit(db, id, user.subject, "ssh-host-pinned"),
	]);
	check(result.meta.changes === 1, 409, "Device changed or in use");
}
