import { audit, check, type Operator } from "./common";
import { publicKey } from "./keys";
import { onlineWindow } from "./constants";

/** Formats a validated public key as an OpenSSH SHA-256 fingerprint. */
export async function fingerprint(key: string) {
	const bytes = Uint8Array.from(atob(key.slice(12)), (c) => c.charCodeAt(0));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return "SHA256:" + btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/=+$/, "");
}

/** Pins only the observed host key the approver verified out of band. */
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
			.prepare(`UPDATE devices SET ssh_pin=? WHERE id=? AND status='approved' AND scope=?
			AND ssh_host=? AND ssh_pin IS NOT ? AND last_seen>=?
			AND NOT EXISTS (SELECT 1 FROM leases WHERE device_id=?)`)
			.bind(key, id, user.scope, key, key, Date.now() - onlineWindow, id),
		audit(db, id, user.subject, "ssh-host-pinned"),
	]);
	check(result.meta.changes === 1, 409, "Device changed or in use");
}
