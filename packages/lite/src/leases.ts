import { accessReady, webPath, type Route } from "./access.ts";
import { provision, retire, type BrokerLease } from "./broker.ts";
import type { Session } from "./operator.ts";
import { publicKey } from "./keys.ts";
import { wake } from "./push.ts";
import { parseOperators, roleFor, type Role } from "./auth.ts";
import {
	audit,
	check,
	hmacSha256,
	Problem,
	type Device,
	type Lease,
	type Operator,
} from "./common.ts";
import { fqdn, minute, onlineWindow, readyWindow, uuid } from "./constants.ts";

// Leave a full hour after use while coalescing D1 writes on busy tunnels.
const idleWindow = 60 * minute;
const leaseWindow = idleWindow + 5 * minute;
const lock = 2 * minute;

/** SQL predicate used for both disclosure and closure. Bind subject then email. */
export const ownerMatch = "(l.subject=? AND l.email=?)";

/**
 * Checks current scope membership and the separate SSH permission.
 *
 * @param role Current permissions of the reserving operator, if still configured.
 * @param scope Scope assigned to the approved device.
 * @param kind Route requested by the lease.
 * @return Whether this operator may use the route.
 */
function authorizes(role: Role | null, scope: string | null, kind: Lease["kind"]) {
	return role?.scope === scope && (kind === "web" || role.ssh);
}

type LeaseFields = Pick<Lease, "phase" | "hostname" | "expires" | "kind" | "ssh_key">;
/** Nullable projection from the device list's LEFT JOIN, including its owner match. */
export type LeaseViewRow = Pick<
	Device,
	"id" | "scope" | "active_id" | "ssh_host" | "ssh_pin" | "last_seen"
> & {
	owned: number | null;
	access_path: string | null;
} & (({ lease: string } & LeaseFields) | ({ lease: null } & Record<keyof LeaseFields, null>));

/**
 * Discloses connection details only to the current owner of a ready session.
 *
 * @param d Device report and optional lease from the scoped query.
 * @param user Viewer whose current role governs access.
 * @param now Current time in milliseconds.
 * @param paths Configured web destinations by device UUID.
 * @return The viewer's reservation state, or null without a reservation.
 */
export function leaseView(
	d: LeaseViewRow,
	user: Operator,
	now: number,
	paths: Env["WEB_PATHS"],
): Session | null {
	if (d.lease === null) return null;
	const owner = d.owned === 1;
	const ssh = d.kind === "ssh";
	const terminal = ssh && d.hostname.startsWith("term-");

	const closing =
		d.phase === "closing" || d.expires <= now || (owner && !authorizes(user, d.scope, d.kind));
	const path = ssh ? "/" : webPath(paths, d.id);
	const connected =
		!closing && d.phase === "waiting" && d.active_id === d.lease && now - d.last_seen < readyWindow;
	let state: Session["state"] = d.phase;
	if (closing) state = "closing";
	else if (!owner) state = "busy";
	else if (connected) state = path !== null && d.access_path === path ? "ready" : "checking";
	const hostKey =
		state === "ready" && ssh && d.ssh_key && d.ssh_host === d.ssh_pin ? d.ssh_pin : null;
	return {
		id: owner || user.admin ? d.lease : null,
		expires: d.expires,
		state,
		kind: d.kind,
		...(hostKey && terminal ? { terminalUrl: "https://" + d.hostname + "/" } : {}),
		sshConnection: hostKey && !terminal ? { hostname: d.hostname, hostKey } : null,
		url: state === "ready" && !ssh ? "https://" + d.hostname + path : null,
	};
}

/** Derives the same per-lease tunnel secret on retry without storing it in D1. */
async function tunnelSecret(env: Env, id: string) {
	const signature = await hmacSha256(env.TUNNEL_SEED, "lite:tunnel:v1:" + id);
	return signature.toBase64();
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

/**
 * Returns the active device grant only while its owner retains permission.
 *
 * @param scope Current scope of the device, compared with the lease owner's role.
 * @param ctx Schedules an unsigned Access check after the device connects.
 * @param used Lease with traffic on this authenticated, capability-checked heartbeat.
 * @return Grant fields for the heartbeat or null. A lost authorization marks the lease for cleanup.
 */
export async function grantFor(
	env: Env,
	device: string,
	scope: string,
	ctx: Pick<ExecutionContext, "waitUntil">,
	used: string | null,
) {
	const row = await env.DB.prepare(`SELECT l.*,d.ssh_pin,d.active_id,
    json_extract(l.resources,'$.access_path') AS access_path,
    json_extract(l.resources,'$.provisioned') AS provisioned
    FROM leases l JOIN devices d ON l.device_id=d.id
    WHERE d.id=? AND d.status='approved' AND l.phase='waiting' AND l.expires>?`)
		.bind(device, Date.now())
		.first<
			Lease & Route & Pick<Device, "active_id" | "ssh_pin"> & { access_path: string | null }
		>();
	if (!row) return null;
	const role = roleFor(env, row.email, row.access_group);
	if (
		!authorizes(role, scope, row.kind) ||
		(row.kind === "ssh" && (!row.ssh_pin || !row.ssh_key))
	) {
		await withdraw(env, row);
		return null;
	}
	// Public propagation must never block heartbeat delivery or the loss watchdog.
	const path = row.kind === "ssh" ? "/" : webPath(env.WEB_PATHS, device);
	if (row.active_id === row.id && path && path !== row.access_path) {
		ctx.waitUntil(confirmAccess(env, row, path));
	}
	const now = Date.now();
	if (
		used === row.id &&
		row.active_id === used &&
		path &&
		row.access_path === path &&
		row.expires <= now + idleWindow &&
		(row.group_expires === null || row.expires < row.group_expires)
	) {
		// A late heartbeat must never revive a stopped, expired or replaced session.
		const renewed = await env.DB.prepare(`UPDATE leases SET expires=max(expires,?1)
			WHERE id=?2 AND phase='waiting' AND expires>max(?3,CAST(unixepoch('subsec')*1000 AS INTEGER))
			AND EXISTS (SELECT 1 FROM devices WHERE id=leases.device_id
				AND status='approved' AND scope=?4 AND active_id=leases.id)
			RETURNING expires`)
			.bind(Math.min(now + leaseWindow, row.group_expires ?? Infinity), row.id, now, scope)
			.first<number>("expires");
		if (!renewed) return null;
		row.expires = renewed;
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
						...(row.hostname.startsWith("term-")
							? { terminal_secret: await terminalSecret(env, row.id) }
							: {}),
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

/** Checkpoint only the current lease. A late probe cannot restore a withdrawn grant. */
async function confirmAccess(env: Env, row: Lease & Route, path: string) {
	if (!(await accessReady(env, row, path))) return;
	await env.DB.prepare(`UPDATE leases SET resources=json_set(resources,'$.access_path',?)
		WHERE id=? AND phase='waiting' AND expires>? AND aud=?
		AND EXISTS (SELECT 1 FROM devices WHERE id=leases.device_id AND status='approved' AND active_id=leases.id)`)
		.bind(path, row.id, Date.now(), row.aud)
		.run();
}

/**
 * Reserves a device and checkpoints each remote resource before publishing access.
 *
 * @param options Temporary public key, or a browser terminal request.
 * @return Reservation ID after successful provisioning.
 * @throws Problem if access is unavailable or provisioning fails. After reservation, provisioning failure holds the route until cleanup.
 */
export async function open(
	env: Env,
	user: Operator,
	device: string,
	kind: Lease["kind"],
	options: { publicKey?: unknown; browser?: boolean } = {},
) {
	if (kind === "web") check(webPath(env.WEB_PATHS, device), 503, "Invalid device web path");
	const { browser = false } = options;
	check(!browser || kind === "ssh", 400, "Invalid browser session");
	const key = kind === "ssh" && !browser ? publicKey(options.publicKey) : null;
	if (kind === "ssh") {
		check(authorizes(user, user.scope, kind), 403, "SSH permission required");
		check(browser || key, 400, "Enter a temporary Ed25519 public key");
	}
	const db = env.DB;
	const now = Date.now();
	const id = crypto.randomUUID();
	const hostname = (browser ? "term" : kind) + "-" + id + "." + env.TUNNEL_ZONE;
	check(fqdn.test(env.TUNNEL_ZONE) && hostname.length <= 253, 503, "Invalid tunnel zone");
	const secret = await tunnelSecret(env, id);
	// An operator key must differ from the pinned host key. Recheck the
	// device capabilities inside the reservation to cover concurrent heartbeats.
	const [result] = await db.batch([
		db
			.prepare(`INSERT INTO leases(id,device_id,email,subject,hostname,phase,expires,busy_until,recheck,kind,ssh_key,access_group,group_expires)
      SELECT ?1,id,?2,?3,?4,'creating',?5,?6,1,?7,CASE WHEN ?12=1 THEN terminal_key ELSE ?8 END,?13,?14 FROM devices WHERE id=?9 AND scope=?10 AND status='approved'
      AND last_seen>=?11 AND ((?7='web' AND web=1) OR (?7='ssh' AND ssh_host=ssh_pin AND ((?12=1 AND terminal_key IS NOT NULL AND terminal_key!=ssh_host) OR (?12=0 AND ssh_host!=?8 AND ?8 IS NOT terminal_key))))
      ON CONFLICT(device_id) DO NOTHING`)
			.bind(
				id,
				user.email,
				user.subject,
				hostname,
				Math.min(now + leaseWindow, user.group?.expires ?? Infinity),
				now + lock,
				kind,
				key,
				device,
				user.scope,
				now - onlineWindow,
				Number(browser),
				user.group?.id ?? null,
				user.group?.expires ?? null,
			),
		audit(
			db,
			device,
			user.subject,
			browser ? "terminal-requested" : kind === "ssh" ? "ssh-requested" : "requested",
			id,
		),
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
				.prepare(`UPDATE leases SET phase='waiting',busy_until=0,recheck=0,tunnel_id=?1,aud=?2,
      resources=json_set(resources,'$.provisioned',?4)
      WHERE id=?3 AND phase='creating' AND busy_until>?4 AND EXISTS(SELECT 1 FROM devices WHERE id=device_id AND status='approved')`)
				.bind(grant.tunnel_id, grant.aud, id, Date.now()),
			audit(db, device, user.subject, "provisioned", id),
		]);
		check(updated.meta.changes === 1, 409, "Session cancelled");
		await wake(device);
		return id;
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

/**
 * Marks the rejected device's reservation for cleanup in the decision batch.
 * The approval state guards concurrent decisions. A closing lease keeps its lock.
 *
 * @return A prepared update that returns the lease ID for cleanup after the decision commits.
 */
export function rejectLease(db: D1Database, device: string, scope: string) {
	return db
		.prepare(`UPDATE leases SET phase='closing' WHERE device_id=?1
 AND EXISTS (SELECT 1 FROM devices WHERE id=?1 AND status='rejected' AND scope=?2)
 RETURNING id`)
		.bind(device, scope);
}

/**
 * Claims a closing lease once. Already swept or busy leases need no action.
 * Failed cleanup retains the reservation for a scheduled retry.
 *
 * @param id Lease to retire. The reservation is released only after provider cleanup.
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
		const release = [
			env.DB.prepare("DELETE FROM leases WHERE id=? AND phase='closing' AND busy_until=?").bind(
				id,
				now + lock,
			),
			audit(env.DB, row.device_id, "system", "closed", id),
		];
		// Do not reserve the previous shell's key while the poller is still stopping.
		if (row.hostname.startsWith("term-"))
			release.push(
				env.DB.prepare(`UPDATE devices SET terminal_key=NULL
					WHERE id=?1 AND terminal_key=?2 AND NOT EXISTS (SELECT 1 FROM leases WHERE device_id=?1)`).bind(
					row.device_id,
					row.ssh_key,
				),
			);
		await env.DB.batch(release);
	} catch {
		console.error("Lite session cleanup scheduled for retry", id);
	}
}

/**
 * Closes an explicit operator request only for its owner or scoped approver.
 *
 * @param id Client-supplied reservation ID.
 * @throws Problem for an invalid ID or a lease that cannot be stopped by this viewer.
 */
export async function close(env: Env, user: Operator, device: string, id: unknown) {
	check(typeof id === "string" && uuid.test(id), 400, "Session required");
	const db = env.DB;
	const [result] = await db.batch([
		db
			.prepare(`UPDATE leases AS l SET phase='closing' WHERE id=? AND device_id=?
      AND (${ownerMatch} OR ?=1) AND phase!='closing'
      AND EXISTS(SELECT 1 FROM devices WHERE id=l.device_id AND scope=?)`)
			.bind(id, device, user.subject, user.email, Number(user.admin), user.scope),
		audit(db, device, user.subject, "stopped", id),
	]);
	check(result.meta.changes === 1, 409, "No matching session");
	// Withdraw on the device without waiting for the provider.
	await Promise.all([wake(device), cleanup(env, id)]);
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

/**
 * Retires a bounded set of expired, unauthorized or interrupted leases.
 *
 * @param env Worker bindings used to recheck permissions and clean up at most two leases.
 */
export async function sweep(env: Env) {
	const now = Date.now();
	const db = env.DB;

	// Mirror authorizes() in SQL so valid leases never consume the cleanup
	// limit. Sort retries behind leases awaiting a first pass.
	const { results } = await db
		.prepare(`SELECT l.* FROM leases l JOIN devices d ON d.id=l.device_id
  WHERE l.busy_until<=? AND (l.phase!='waiting' OR l.expires<=? OR d.status!='approved' OR
    NOT EXISTS (SELECT 1 FROM json_each(?3) AS allowed
    WHERE allowed.key=coalesce('group:'||l.access_group,l.email)
      AND (l.access_group IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(?3) AS individual WHERE individual.key=l.email))
      AND json_extract(allowed.value,'$.scope')=d.scope
      AND (l.kind='web' OR json_type(allowed.value,'$.ssh')='true')))
  ORDER BY l.busy_until,l.expires LIMIT 2`)
		.bind(now, now, JSON.stringify(parseOperators(env) ?? {}))
		.all<Lease>();
	for (const row of results) {
		if (row.phase !== "closing") {
			await withdraw(env, row);
			await wake(row.device_id);
		}
		await cleanup(env, row.id);
	}
}

/** Distinct from the tunnel secret. Only the authenticated poller gets this key. */
async function terminalSecret(env: Env, id: string) {
	return (await hmacSha256(env.TUNNEL_SEED, "terminal:" + id)).toHex();
}

/**
 * Authorizes a WebSocket handshake after the browser has signed into the tunnel.
 * The short-lived ticket is never in a URL, a log or the polling snapshot.
 * @param id Lease ID, not a device ID.
 * @throws Problem if the operator no longer owns this live terminal.
 */
export async function terminalTicket(env: Env, user: Operator, id: string) {
	check(user.ssh, 403, "SSH permission required");
	const now = Date.now();
	const hostname = "term-" + id + "." + env.TUNNEL_ZONE;
	const row =
		await env.DB.prepare(`SELECT d.id,coalesce(d.display_name,d.label,d.name) AS name,d.host,l.expires FROM leases l
 JOIN devices d ON d.id=l.device_id
 WHERE ${ownerMatch} AND l.id=? AND l.hostname=? AND l.kind='ssh' AND l.phase='waiting'
 AND l.expires>? AND d.status='approved' AND d.scope=? AND d.active_id=l.id
 AND d.last_seen>=? AND d.ssh_pin=d.ssh_host AND l.ssh_key=d.terminal_key
 AND json_extract(l.resources,'$.access_path')='/'`)
			.bind(user.subject, user.email, id, hostname, now, user.scope, now - readyWindow)
			.first<Pick<Device, "id" | "name" | "host"> & { expires: number }>();
	check(
		row && fqdn.test(hostname),
		403,
		"Terminal unavailable. Check your session on the device page.",
	);
	const mac = await hmacSha256(await terminalSecret(env, id), "join:" + now);
	return {
		device: row.id,
		name: row.name,
		host: row.host,
		expires: row.expires,
		hostname,
		ticket: now + "." + mac.toHex(),
	};
}
