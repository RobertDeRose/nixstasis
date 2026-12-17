import { provision, retire, type BrokerLease } from "./broker";
import { publicKey } from "./keys";
import { parseOperators, scopeFor } from "./auth";
import { audit, check, hmacSha256, Problem, type Lease, type Operator } from "./common";
import { fqdn, minute, onlineWindow } from "./constants";

const lifetime = 10 * minute;
const lock = 2 * minute;

/** Derives the same per-lease tunnel secret on retry without storing it in D1. */
async function tunnelSecret(env: Env, id: string) {
	const signature = await hmacSha256(env.TUNNEL_SEED, "mini:tunnel:v1:" + id);
	return btoa(String.fromCharCode(...signature));
}

/** Selects only the identity and provider checkpoints required for teardown. */
function resourceLease(row: Lease): BrokerLease {
	return {
		id: row.id,
		email: row.email,
		hostname: row.hostname,
		resources: JSON.parse(row.resources),
	};
}

/** Returns the active device grant only while its owner retains permission. */
export async function grantFor(env: Env, device: string, scope: string) {
	const row =
		await env.DB.prepare(`SELECT l.*,d.ssh_pin FROM leases l JOIN devices d ON l.device_id=d.id
    WHERE d.id=? AND d.status='approved' AND l.phase='waiting' AND l.expires>?`)
			.bind(device, Date.now())
			.first<Lease & { ssh_pin: string | null }>();
	if (!row) return null;
	const role = scopeFor(env, row.email);
	if (
		role?.scope !== scope ||
		(row.kind === "ssh" && (!role.ssh || !row.ssh_pin || !row.ssh_key))
	) {
		await withdraw(env, row);
		return null;
	}
	return {
		remote_access_provider: "cloudflare",
		remote_access_lease_id: row.id,
		remote_access_expires_at_ms: row.expires,
		remote_access_profile: { name: row.kind, version: 1 },
		ssh_authorize:
			row.kind === "ssh"
				? {
						session_ref: row.id,
						target_user: "nixstasis-support",
						public_key: row.ssh_key,
						host_public_key: row.ssh_pin,
					}
				: undefined,
		cloudflare: {
			account_id: env.CF_ACCOUNT_ID,
			tunnel_id: row.tunnel_id,
			tunnel_secret: await tunnelSecret(env, row.id),
			hostname: row.hostname,
			team_name: env.ACCESS_TEAM,
			aud: row.aud,
		},
	};
}

/** Reserves a device and checkpoints each remote resource before publishing access.
 * @param input Temporary operator public key for SSH sessions.
 */
export async function open(
	env: Env,
	user: Operator,
	device: string,
	kind: Lease["kind"],
	input?: unknown,
) {
	const key = kind === "ssh" ? publicKey(input) : null;
	if (kind === "ssh") {
		check(user.ssh, 403, "SSH permission required");
		check(key, 400, "Use the temporary Ed25519 public key from nixstasis-mini-ssh");
	}
	const db = env.DB;
	const now = Date.now();
	const id = crypto.randomUUID();
	check(
		fqdn.test(env.TUNNEL_ZONE) && env.TUNNEL_ZONE.length + kind.length + id.length + 2 <= 253,
		503,
		"Tunnel zone missing",
	);
	const secret = await tunnelSecret(env, id);
	const hostname = kind + "-" + id + "." + env.TUNNEL_ZONE;
	const [result] = await db.batch([
		db
			.prepare(`INSERT INTO leases(id,device_id,email,subject,hostname,phase,expires,busy_until,recheck,kind,ssh_key)
      SELECT ?,id,?,?,?,'creating',?,?,1,?,? FROM devices WHERE id=? AND scope=? AND status='approved'
      AND last_seen>=? AND ((?='web' AND web=1) OR (?='ssh' AND ssh_host=ssh_pin AND ssh_host!=?))
      ON CONFLICT(device_id) DO NOTHING`)
			.bind(
				id,
				user.email,
				user.subject,
				hostname,
				now + lifetime,
				now + lock,
				kind,
				key,
				device,
				user.scope,
				now - onlineWindow,
				kind,
				kind,
				key,
			),
		audit(db, device, user.subject, kind === "ssh" ? "ssh-requested" : "requested", id),
	]);
	check(result.meta.changes === 1, 409, "Device unavailable or already in use");
	try {
		const lease = { id, email: user.email, hostname, resources: {} };
		const grant = await provision(env, lease, secret, async (resources) => {
			const updated = await db
				.prepare(`UPDATE leases SET resources=? WHERE id=? AND phase='creating'
        AND busy_until>? AND EXISTS(SELECT 1 FROM devices WHERE id=device_id AND status='approved')`)
				.bind(JSON.stringify(resources), id, Date.now())
				.run();
			check(updated.meta.changes === 1, 409, "Session cancelled");
		});
		const [updated] = await db.batch([
			db
				.prepare(`UPDATE leases SET phase='waiting',busy_until=0,recheck=0,tunnel_id=?,aud=?
      WHERE id=? AND phase='creating' AND busy_until>? AND EXISTS(SELECT 1 FROM devices WHERE id=device_id AND status='approved')`)
				.bind(grant.tunnel_id, grant.aud, id, Date.now()),
			audit(db, device, user.subject, "provisioned", id),
		]);
		check(updated.meta.changes === 1, 409, "Session cancelled");
	} catch {
		await db.batch([
			db
				.prepare(
					"UPDATE leases SET phase='closing',busy_until=0 WHERE id=? AND busy_until=? AND phase IN ('creating','closing')",
				)
				.bind(id, now + lock),
			audit(db, device, user.subject, "failed", id),
		]);
		await cleanup(env, id);
		throw new Problem(502, "Unable to open the session");
	}
}

/** Marks the rejected device's reservation for cleanup in the decision batch.
 * The approval state guards concurrent decisions. A closing lease keeps its lock.
 */
export function rejectLease(db: D1Database, device: string, scope: string) {
	return db
		.prepare(`UPDATE leases SET phase='closing' WHERE device_id=?
 AND EXISTS (SELECT 1 FROM devices WHERE id=? AND status='rejected' AND scope=?)
 RETURNING id`)
		.bind(device, device, scope);
}

/** Claims a closing lease once. Already swept or busy leases need no action.
 * Failed cleanup retains the reservation for a scheduled retry.
 */
export async function cleanup(env: Env, id: string) {
	const now = Date.now();
	const row = await env.DB.prepare(`UPDATE leases SET busy_until=? WHERE id=? AND phase='closing'
    AND busy_until<=? RETURNING *`)
		.bind(now + lock, id, now)
		.first<Lease>();
	if (!row) return;
	try {
		await retire(env, resourceLease(row));
		// After a failed or interrupted creation, a delayed provider write may
		// arrive after the first lookup. Keep the reservation for a second pass.
		if (row.recheck) {
			await env.DB.prepare("UPDATE leases SET recheck=0 WHERE id=? AND busy_until=?")
				.bind(id, now + lock)
				.run();
			return;
		}
		await env.DB.batch([
			env.DB.prepare("DELETE FROM leases WHERE id=? AND phase='closing' AND busy_until=?").bind(
				id,
				now + lock,
			),
			audit(env.DB, row.device_id, "system", "closed", id),
		]);
	} catch {
		console.error("Mini session cleanup scheduled for retry", id);
	}
}

/** Closes an explicit operator request only for its owner or scoped approver. */
export async function close(env: Env, user: Operator, device: string, id: string) {
	const db = env.DB;
	const [result] = await db.batch([
		db
			.prepare(`UPDATE leases SET phase='closing' WHERE id=? AND device_id=?
      AND (subject=? OR ?=1) AND phase!='closing'
      AND EXISTS(SELECT 1 FROM devices WHERE id=? AND scope=?)`)
			.bind(id, device, user.subject, Number(user.admin), device, user.scope),
		audit(db, device, user.subject, "stopped", id),
	]);
	check(result.meta.changes === 1, 409, "No matching session");
	await cleanup(env, id);
}

/** Invalidates a grant without racing a provision or cleanup lock. */
async function withdraw(env: Env, row: Lease) {
	await env.DB.batch([
		env.DB.prepare(
			"UPDATE leases SET phase='closing' WHERE id=? AND phase=? AND busy_until<=?",
		).bind(row.id, row.phase, Date.now()),
		audit(env.DB, row.device_id, "system", "withdrawn", row.id),
	]);
}

/** Retires a bounded set of expired, unauthorized or interrupted leases. */
export async function sweep(env: Env) {
	const now = Date.now();
	const db = env.DB;

	// Filter before limiting. Sort retries behind leases awaiting a first pass.
	const { results } = await db
		.prepare(`SELECT l.* FROM leases l JOIN devices d ON d.id=l.device_id
  WHERE l.busy_until<=? AND (l.phase!='waiting' OR l.expires<=? OR d.status!='approved' OR
    NOT EXISTS (SELECT 1 FROM json_each(?) AS allowed
    WHERE allowed.key=l.email AND json_extract(allowed.value,'$.scope')=d.scope
      AND (l.kind='web' OR json_type(allowed.value,'$.ssh')='true')))
  ORDER BY l.busy_until,l.expires LIMIT 2`)
		.bind(now, now, JSON.stringify(parseOperators(env) ?? {}))
		.all<Lease>();
	for (const row of results) {
		if (row.phase !== "closing") await withdraw(env, row);
		await cleanup(env, row.id);
	}
}
