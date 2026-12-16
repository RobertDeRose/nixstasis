import { audit, check, type Operator } from "./common";

// RFC 4253 wire format, length-prefixed "ssh-ed25519" and a 32-byte key.
// No options, additional lines or trailing comments reach the SSH authority.
export function publicKey(input: unknown): string | null {
	if (
		typeof input !== "string" ||
		input.length !== 80 ||
		!/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(input)
	)
		return null;
	const bytes = atob(input.slice(12));
	return bytes.charCodeAt(18) === 32 ? input : null;
}

export async function fingerprint(key: string) {
	const bytes = Uint8Array.from(atob(key.slice(12)), (c) => c.charCodeAt(0));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return "SHA256:" + btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/=+$/, "");
}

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
			.bind(key, id, user.scope, key, key, Date.now() - 360000, id),
		audit(db, id, user.subject, "ssh-host-pinned"),
	]);
	check(result.meta.changes === 1, 409, "Device changed or in use");
}
