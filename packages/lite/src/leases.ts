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
import { fqdn, minute, onlineWindow, readyWindow, uuid, validLeasePrefix } from "./constants.ts";

// Leave a full hour after use while coalescing D1 writes on busy tunnels.
const idleWindow = 60 * minute;
const leaseWindow = idleWindow + 5 * minute;
/** Time after which another request may take over an unfinished creation or cleanup. */
export const lock = 2 * minute;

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
 * Chooses the ID, hostname and tunnel credential of a new session.
 * @throws Problem for invalid settings. Call this before reserving, because cleanup needs the same settings.
 */
export async function draft(env: Env, route: "web" | "ssh" | "term", email: string) {
	const id = crypto.randomUUID();
	const hostname = route + "-" + id + "." + env.TUNNEL_ZONE;
	check(fqdn.test(env.TUNNEL_ZONE) && hostname.length <= 253, 503, "Invalid tunnel zone");
	check(validLeasePrefix(env.LEASE_PREFIX), 503, "Invalid LEASE_PREFIX");
	return { id, email, hostname, secret: await tunnelSecret(env, id) };
}

/**
 * Publishes a reserved session and checkpoints each remote resource. Revoking its device cancels it.
 *
 * @param busy Lock written with the reservation.
 * @param record Prepares an audit entry. A spare has no device to record.
 * @throws Problem if provisioning fails. The session then holds its reservation until cleanup.
 */
export async function publish(
	env: Env,
	{ secret, ...lease }: Awaited<ReturnType<typeof draft>>,
	busy: number,
	record?: (action: "provisioned" | "failed") => D1PreparedStatement,
) {
	const db = env.DB;
	const current = `phase='creating' AND busy_until>? AND (device_id IS NULL
      OR EXISTS(SELECT 1 FROM devices WHERE id=device_id AND status='approved'))`;
	try {
		const grant = await provision(env, { ...lease, resources: {} }, secret, async (resources) => {
			const updated = await db
				.prepare(`UPDATE leases SET resources=? WHERE id=? AND ${current}`)
				.bind(JSON.stringify(resources), lease.id, Date.now())
				.run();
			check(updated.meta.changes === 1, 409, "Session cancelled");
		});
		const now = Date.now();
		const [updated] = await db.batch([
			db
				.prepare(`UPDATE leases SET phase='waiting',busy_until=0,recheck=0,tunnel_id=?,aud=?,
      resources=json_set(resources,'$.provisioned',?) WHERE id=? AND ${current}`)
				.bind(grant.tunnel_id, grant.aud, now, lease.id, now),
			...(record ? [record("provisioned")] : []),
		]);
		check(updated.meta.changes === 1, 409, "Session cancelled");
	} catch {
		await db.batch([
			db
				.prepare(
					"UPDATE leases SET phase='closing',busy_until=0 WHERE id=? AND busy_until=? AND phase IN ('creating','closing')",
				)
				.bind(lease.id, busy),
			...(record ? [record("failed")] : []),
		]);
		await cleanup(env, lease.id);
		throw new Problem(502, "Unable to open the session");
	}
}

/**
 * Reserves a device with the operator's spare session, or publishes a new session for it.
 *
 * @param options Temporary public key, or a browser terminal request.
 * @return Reservation ID after successful provisioning.
 * @throws Problem if access is unavailable or provisioning fails.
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
	const session = await draft(env, browser ? "term" : kind, user.email);
	const db = env.DB;
	const now = Date.now();
	const record = (id: string, action: string) => audit(db, device, user.subject, action, id);
	const requested = browser ? "terminal-requested" : kind === "ssh" ? "ssh-requested" : "requested";
	// An operator key must differ from the pinned host key. Recheck the
	// device capabilities inside the reservation to cover concurrent heartbeats.
	const available = `d.id=?1 AND d.scope=?2 AND d.status='approved' AND d.last_seen>=?3
      AND ((?4='web' AND d.web=1) OR (?4='ssh' AND d.ssh_host=d.ssh_pin AND (
        (?5=1 AND d.terminal_key IS NOT NULL AND d.terminal_key!=d.ssh_host)
        OR (?5=0 AND d.ssh_host!=?6 AND ?6 IS NOT d.terminal_key))))`;
	const sessionKey = "CASE WHEN ?5=1 THEN d.terminal_key ELSE ?6 END";
	const terms = [
		device,
		user.scope,
		now - onlineWindow,
		kind,
		Number(browser),
		key,
		Math.min(now + leaseWindow, user.group?.expires ?? Infinity),
		user.group?.id ?? null,
		user.group?.expires ?? null,
	];

	// Native SSH uses another hostname, so it has no spare.
	const spare =
		(kind === "web" || browser) &&
		(await db
			.prepare(`SELECT id FROM leases WHERE device_id IS NULL AND subject=? AND email=? AND kind=?
      AND phase='waiting' AND expires>?`)
			.bind(user.subject, user.email, kind, now)
			.first<string>("id"));
	if (spare) {
		const [claimed] = await db.batch([
			db
				.prepare(`UPDATE OR IGNORE leases SET device_id=d.id,ssh_key=${sessionKey},expires=?7,
      access_group=?8,group_expires=?9 FROM devices d
      WHERE leases.id=?10 AND leases.device_id IS NULL AND leases.phase='waiting'
      AND leases.expires>CAST(unixepoch('subsec')*1000 AS INTEGER) AND ${available}`)
				.bind(...terms, spare),
			record(spare, requested),
		]);
		if (claimed.meta.changes === 1) {
			wake(device);
			return spare;
		}
	}

	const [result] = await db.batch([
		db
			.prepare(`INSERT INTO leases(id,device_id,email,subject,hostname,phase,expires,busy_until,recheck,kind,ssh_key,access_group,group_expires)
      SELECT ?10,d.id,?11,?12,?13,'creating',?7,?14,1,?4,${sessionKey},?8,?9 FROM devices d WHERE ${available}
      ON CONFLICT(device_id) DO NOTHING`)
			.bind(...terms, session.id, user.email, user.subject, session.hostname, now + lock),
		record(session.id, requested),
	]);
	check(result.meta.changes === 1, 409, "Device unavailable or already in use");
	await publish(env, session, now + lock, (action) => record(session.id, action));
	wake(device);
	return session.id;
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
		];
		if (row.device_id) release.push(audit(env.DB, row.device_id, "system", "closed", id));
		// Do not reserve the previous shell's key while the poller is still stopping.
		if (row.device_id && row.hostname.startsWith("term-"))
			release.push(
				env.DB.prepare(`UPDATE devices SET terminal_key=NULL
					WHERE id=?1 AND terminal_key=?2 AND NOT EXISTS (SELECT 1 FROM leases WHERE device_id=?1)`).bind(
					row.device_id,
					row.ssh_key,
				),
			);
		const [, , cleared] = await env.DB.batch(release);
		// A device that never took the session still offers this key, but reports it only when asked.
		if (row.device_id && cleared?.meta.changes) wake(row.device_id);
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
	wake(device);
	await cleanup(env, id);
}

/** Invalidates a grant without racing a provision or cleanup lock, or a device that has just taken a spare. */
async function withdraw(env: Env, row: Lease) {
	await env.DB.batch([
		env.DB.prepare(
			"UPDATE leases SET phase='closing' WHERE id=? AND device_id IS ? AND phase=? AND busy_until<=?",
		).bind(row.id, row.device_id, row.phase, Date.now()),
		...(row.device_id ? [audit(env.DB, row.device_id, "system", "withdrawn", row.id)] : []),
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
	// limit. Devices and spares each get a slot while both are waiting, so neither
	// can hold up the other. Every attempt moves a lease to the back of its own queue.
	const { results } = await db
		.prepare(`SELECT l.* FROM leases l LEFT JOIN devices d ON d.id=l.device_id
  WHERE l.busy_until<=? AND (l.phase!='waiting' OR l.expires<=? OR d.status!='approved' OR
    NOT EXISTS (SELECT 1 FROM json_each(?3) AS allowed
    WHERE allowed.key=coalesce('group:'||l.access_group,l.email)
      AND (l.access_group IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(?3) AS individual WHERE individual.key=l.email))
      AND (l.device_id IS NULL OR json_extract(allowed.value,'$.scope')=d.scope)
      AND (l.kind='web' OR json_type(allowed.value,'$.ssh')='true')))
  ORDER BY row_number() OVER (PARTITION BY l.device_id IS NULL ORDER BY l.busy_until,l.expires),
    l.device_id IS NULL LIMIT 2`)
		.bind(now, now, JSON.stringify(parseOperators(env) ?? {}))
		.all<Lease>();
	for (const row of results) {
		if (row.phase !== "closing") {
			await withdraw(env, row);
			if (row.device_id) wake(row.device_id);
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
