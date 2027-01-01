/** @fileoverview Authenticates device check-ins and returns the work each device may do now. */
import { actionGrant, catalogJSON } from "./actions.ts";
import { credentialHash } from "./auth.ts";
import { body, check, json, type Device } from "./common.ts";
import { minute, uuid } from "./constants.ts";
import { iconChange } from "./icons.ts";
import { publicKey } from "./keys.ts";
import { grantFor } from "./leases.ts";
import { sameNetwork, sealNetwork } from "./network.ts";

/** Two base64-encoded 16 KiB images plus the action catalog and connection status. */
export const reportLimit = 64 * 1024;

/**
 * Age at which an unchanged report refreshes last_seen. Any check-in can restart the device's idle interval, so this
 * age plus the longest interval must stay within onlineWindow: three minutes for HTTP polling, five over a socket.
 */
export const refreshAge = { poll: 2 * minute, socket: minute / 2 };

/** Origin of a check-in. The credential digest is checked against D1 every time. */
export type Reporter = { id: string; token: string; ip: string | null };

/** Validates each reported field on its own. A malformed optional value becomes null. */
function parseReport(data: Record<string, unknown>) {
	const features = Array.isArray(data.capabilities) ? data.capabilities : [];
	const sshHost = features.includes("cloudflare-ssh-v1") ? publicKey(data.ssh_host_key) : null;
	const terminal =
		sshHost && features.includes("browser-ssh-v1") ? publicKey(data.terminal_key) : null;
	const result = data.name_result;
	const ack =
		result &&
		typeof result === "object" &&
		"revision" in result &&
		typeof result.revision === "string" &&
		uuid.test(result.revision) &&
		"success" in result &&
		typeof result.success === "boolean"
			? { revision: result.revision, success: result.success }
			: null;
	const supportsActions = features.includes("actions-v1");
	const connection = data.connection_status as
		| { active?: boolean; in_use?: boolean; error?: unknown }
		| undefined;
	const lease = data.remote_access_lease_id;
	return {
		web: Number(features.includes("cloudflare-web-v1")),
		sshHost,
		terminal: terminal === sshHost ? null : terminal,
		authorizedKey: publicKey(data.ssh_authorized_key),
		supportsName: features.includes("display-name-v1"),
		ack,
		supportsActions,
		catalog: supportsActions ? catalogJSON(data.actions) : null,
		label:
			typeof data.label === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,47}$/.test(data.label)
				? data.label
				: null,
		host:
			typeof data.host === "string" && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,126}$/.test(data.host)
				? data.host
				: null,
		fault: connection?.error ? 1 : 0,
		inUse: connection?.in_use === true,
		lease: typeof lease === "string" && lease ? lease : null,
		active:
			connection?.active === true && typeof lease === "string" && uuid.test(lease) ? lease : null,
		uplink: data.uplink,
		icon: data.icon_png,
		darkIcon: data.dark_icon_png,
	};
}

type Report = ReturnType<typeof parseReport>;
type StoredDevice = Device & { leased: number };

/**
 * Decides whether the stored row can answer this check-in without a write. A device with a lease
 * always writes, because readiness depends on a fresh last_seen.
 */
async function unchanged(
	env: Env,
	row: StoredDevice,
	report: Report,
	ip: string | null,
	refresh: number,
) {
	return (
		Date.now() - row.last_seen < refresh &&
		!row.leased &&
		row.active_id === null &&
		!report.lease &&
		!report.ack &&
		report.icon === undefined &&
		row.web === report.web &&
		row.ssh_host === report.sshHost &&
		(row.ssh_pin !== null || report.sshHost === null) &&
		row.terminal_key === report.terminal &&
		row.fault === report.fault &&
		row.label === report.label &&
		row.host === report.host &&
		row.action_catalog === report.catalog &&
		(row.name_sync !== null) === report.supportsName &&
		(await sameNetwork(env, row, ip, report.uplink))
	);
}

type Recorded = Pick<
	Device,
	"scope" | "active_id" | "name_sync" | "name_revision" | "display_name"
>;

/** Stores the report and any icons. Authenticates again so that a concurrent revocation wins. */
async function record(env: Env, { id, token, ip }: Reporter, report: Report) {
	// A ready report must identify the waiting lease and prove the capability.
	// SSH also requires the exact operator key and the pinned host key.
	// An idle poll can offer a new key. A delayed lease report must never
	// replace the next terminal's key and trigger its withdrawal.
	// Approval vouches for the first host key. Only an administrator can replace the pin.
	const seen = Date.now();
	const update = env.DB.prepare(`UPDATE devices SET last_seen=?1,web=?2,ssh_host=?3,
    ssh_pin=coalesce(ssh_pin,?3),
    active_id=(SELECT l.id FROM leases l WHERE l.id=?4 AND l.device_id=devices.id AND l.phase='waiting'
      AND ((l.kind='web' AND ?2=1) OR (l.kind='ssh' AND l.ssh_key=?5 AND devices.ssh_pin=?3))),
    fault=?6,label=?7,host=?8,network=?9,action_catalog=?12,
    name_revision=CASE WHEN ?15 THEN coalesce(name_revision,?18) END,
    name_sync=CASE WHEN ?15 THEN
      CASE WHEN name_sync='pending' AND name_revision=?16 THEN ?17
           ELSE coalesce(name_sync,'ready') END
    END,
    terminal_key=CASE WHEN ?14 IS NULL OR EXISTS (
      SELECT 1 FROM leases WHERE id=?14 AND device_id=devices.id AND kind='ssh'
        AND hostname LIKE 'term-%' AND phase='waiting'
    ) THEN ?13 ELSE terminal_key END
    WHERE id=?10 AND status='approved' AND runtime_hash=?11 RETURNING scope,active_id,name_sync,name_revision,display_name`).bind(
		seen,
		report.web,
		report.sshHost,
		report.active,
		report.authorizedKey,
		report.fault,
		report.label,
		report.host,
		await sealNetwork(env, id, seen, ip, report.uplink),
		id,
		token,
		report.catalog,
		report.terminal,
		report.lease,
		Number(report.supportsName),
		report.ack?.revision ?? null,
		report.ack?.success ? "applied" : "failed",
		report.supportsName ? crypto.randomUUID() : null,
	);
	const icon = await iconChange(env.DB, id, report.icon, report.darkIcon);
	// Keep these statements adjacent. The icon mutation checks changes() from the authenticated update.
	return icon
		? (await env.DB.batch<Recorded>([update, icon]))[0].results[0]
		: await update.first<Recorded>();
}

/**
 * Authenticates a report, stores what changed and returns any still-authorized work.
 *
 * @param ctx Extends the invocation for a pending Access check.
 * @param from Device, credential digest and public address of the connection.
 * @param refresh Entry of refreshAge for the way the report arrived.
 * @return Device response containing only currently approved grants.
 * @throws Problem with status 403 if the credential does not belong to an approved device.
 */
export async function checkIn(
	env: Env,
	ctx: Pick<ExecutionContext, "waitUntil">,
	from: Reporter,
	data: Record<string, unknown>,
	refresh: number,
) {
	const { id, token, ip } = from;
	const report = parseReport(data);
	const row = await env.DB.prepare(`SELECT *,
    EXISTS (SELECT 1 FROM leases WHERE device_id=devices.id) AS leased
    FROM devices WHERE id=? AND status='approved' AND runtime_hash=?`)
		.bind(id, token)
		.first<StoredDevice>();
	check(row, 403, "Device is not approved");
	const device = (await unchanged(env, row, report, ip, refresh))
		? row
		: await record(env, from, report);
	check(device?.scope, 403, "Device is not approved");
	const { scope } = device;
	const grant = await grantFor(env, id, scope, ctx, report.inUse ? device.active_id : null);

	const action = report.supportsActions
		? await actionGrant(env, id, scope, report.catalog, data.action_result, data.action_progress)
		: undefined;
	// Only a device that applies names receives one. An empty name is an explicit reset.
	const rename =
		report.supportsName && device.name_sync === "pending" && device.name_revision
			? { revision: device.name_revision, name: device.display_name ?? "" }
			: undefined;
	return { commands: [], ...grant, action, rename };
}

/**
 * Accepts one check-in over HTTP.
 *
 * @throws Problem for a missing credential, an invalid body or a device that is not approved.
 */
export async function heartbeat(req: Request, env: Env, id: string, ctx: ExecutionContext) {
	const token = await credentialHash(req);
	const data = await body(req, reportLimit);
	const ip = req.headers.get("CF-Connecting-IP");
	return json(await checkIn(env, ctx, { id, token, ip }, data, refreshAge.poll));
}
