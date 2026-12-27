import {
	audit,
	body,
	check,
	encode,
	hash,
	json,
	type Device,
	type Operator,
	limit,
} from "./common.ts";
import { actionGrant, actionView, catalogJSON, runColumns, type ActionRow } from "./actions.ts";
import { credential, credentialHash } from "./auth.ts";
import {
	consumeEntry,
	enrollmentKeyHash,
	entryArgs,
	findGrant,
	unchangedEntry,
	type Grant,
} from "./expected.ts";
import { readReview } from "./review.ts";
import { visibleDevice, visibilityArgs } from "./visibility.ts";
import { iconChange } from "./icons.ts";
import { networkKey, networkView, sealNetwork, networkHint } from "./network.ts";
import { publicKey } from "./keys.ts";
import { fingerprint } from "./ssh.ts";
import {
	grantFor,
	cleanup,
	rejectLease,
	leaseView,
	ownerMatch,
	type LeaseViewRow,
} from "./leases.ts";
import { validDisplayName, type Snapshot } from "./operator.ts";
import {
	deviceListLimit,
	enrollmentKey,
	macAddress,
	minute,
	onlineWindow,
	pairingCode,
	uuid,
} from "./constants.ts";

/**
 * Binds the exact proposed runtime token to an approved enrollment, allowing retries.
 * A listed MAC with the matching enrollment key is approved without an administrator.
 *
 * @param req Device MAC, proposed credential, enrollment proof and optional enrollment key.
 * @return The pending proof, or the runtime token once approved, which this request itself can do.
 * @throws Problem when the credentials are invalid, disallowed or rate limited.
 */
export async function register(req: Request, env: Env) {
	const source = req.headers.get("CF-Connecting-IP") ?? "unknown";
	await limit(env, source);
	const { mac_address, product_name, registration_token, replacement_token, enrollment_key } =
		await body(req);
	check(typeof mac_address === "string" && macAddress.test(mac_address), 400, "Invalid MAC");
	check(
		credential(registration_token) &&
			credential(replacement_token) &&
			registration_token !== replacement_token,
		400,
		"Expected two distinct credentials",
	);
	const mac = mac_address.toLowerCase();
	const name =
		typeof product_name === "string" && /^[\w.-]{1,64}$/.test(product_name) ? product_name : mac;
	const proof = await hash(registration_token);
	const proposed = await hash(replacement_token);
	const keyHash =
		enrollment_key === undefined ? null : await enrollmentKeyHash(env, enrollment_key);
	const db = env.DB;
	const grant = keyHash && (await findGrant(db, mac, keyHash));
	const retire = grant ? await retireRival(db, mac, proof, proposed, grant) : [];
	// Lock the initial proof and proposed credential together before the operator approves.
	const insert = db
		.prepare(`INSERT INTO devices(id,mac,name,status,proof_hash,proposed_hash,last_seen,key_hash)
    SELECT ?4,?1,?5,'pending',?2,?3,?6,?7
    WHERE NOT EXISTS (SELECT 1 FROM devices WHERE mac=?1 AND status='rejected' AND ${reused})
    ON CONFLICT(mac) WHERE status!='rejected' DO UPDATE SET last_seen=excluded.last_seen,key_hash=excluded.key_hash
      WHERE status='pending' AND proof_hash=excluded.proof_hash AND proposed_hash=excluded.proposed_hash
    RETURNING id`)
		.bind(mac, proof, proposed, crypto.randomUUID(), name, Date.now(), keyHash);
	const batch = await db.batch<{ id: string }>([
		...retire,
		insert,
		...(grant ? admit(db, mac, proof, proposed, grant) : []),
	]);
	const [inserted, admitted] = batch.slice(retire.length);
	const device = inserted.results[0];
	if (device && !admitted?.results.length)
		return json({ id: device.id, registration_token, approval_status: "pending" }, 201);
	// Repeating the proposed token after a lost response is safe. A prior proof alone
	// cannot rotate or recover the committed runtime credential.
	const approved = await db
		.prepare(`UPDATE devices SET runtime_hash=?1,proof_hash=NULL,proposed_hash=NULL
    WHERE mac=?2 AND status='approved' AND
    ((runtime_hash IS NULL AND proof_hash=?3 AND proposed_hash=?1) OR runtime_hash=?1)
    RETURNING id`)
		.bind(proposed, mac, proof)
		.first<{ id: string }>();
	check(approved, 403, "Registration unavailable");
	return json({ id: approved.id, api_token: replacement_token, approval_status: "approved" }, 201);
}

/** Holds if a row used either presented credential, ?2 or ?3. */
const reused = "(proof_hash IN (?2,?3) OR proposed_hash IN (?2,?3) OR runtime_hash IN (?2,?3))";

/**
 * Rejects another pending enrollment that holds the MAC of an expected device. It could be a
 * device without the key, or this device before it lost its saved credentials. Credentials that
 * any enrollment for this MAC has used cannot enroll as a replacement, so they retire nothing.
 *
 * @return Statements to run in the batch that enrolls the expected device, so neither happens alone.
 */
async function retireRival(
	db: D1Database,
	mac: string,
	proof: string,
	proposed: string,
	grant: Grant,
) {
	// The answer holds until the batch: no other enrollment can use this MAC while the rival is pending.
	const rival = await db
		.prepare(`SELECT id FROM devices WHERE mac=?1 AND status='pending'
    AND NOT EXISTS (SELECT 1 FROM devices WHERE mac=?1 AND ${reused})`)
		.bind(mac, proof, proposed)
		.first<{ id: string }>();
	if (!rival) return [];
	return [
		db
			.prepare(`UPDATE devices SET status='rejected',scope=?,key_hash=NULL
      WHERE id=? AND status='pending' AND ${unchangedEntry}`)
			.bind(grant.scope, rival.id, ...entryArgs(mac, grant)),
		audit(db, rival.id, grant.actor, "rejected"),
	];
}

/**
 * Approves the pending enrollment from the same batch and uses up its entry. Each statement
 * requires a change by the one before it, so a repeated registration keeps other entries.
 * Registration is not a check-in, so approval clears last_seen until the first heartbeat.
 */
function admit(db: D1Database, mac: string, proof: string, proposed: string, grant: Grant) {
	return [
		db
			.prepare(`UPDATE devices SET status='approved',scope=?,last_seen=0,key_hash=NULL WHERE mac=?
      AND status='pending' AND proof_hash=? AND proposed_hash=? AND ${unchangedEntry} RETURNING id`)
			.bind(grant.scope, mac, proof, proposed, ...entryArgs(mac, grant)),
		consumeEntry(db, mac, grant.scope),
		db
			.prepare(`INSERT INTO audit(at,device_id,actor,action)
      SELECT ?,id,?,'preapproved' FROM devices
      WHERE mac=? AND status='approved' AND proof_hash=? AND changes()=1`)
			.bind(Date.now(), grant.actor, mac, proof),
	];
}

/**
 * Updates the authenticated device report and returns any still-authorized work.
 *
 * @param id Device whose capabilities and readiness are refreshed.
 * @param ctx Extends the Worker lifetime for a pending Access check.
 * @return Device response containing only currently approved grants.
 * @throws Problem if the bearer credential does not belong to an approved device.
 */
export async function heartbeat(req: Request, env: Env, id: string, ctx: ExecutionContext) {
	const token = await credentialHash(req);
	// Two base64-encoded 16 KiB images plus the action catalog and connection status.
	const data = await body(req, 64 * 1024);
	const features = Array.isArray(data.capabilities) ? data.capabilities : [];
	const web = features.includes("cloudflare-web-v1");
	const sshHost = features.includes("cloudflare-ssh-v1") ? publicKey(data.ssh_host_key) : null;

	const terminal =
		sshHost && features.includes("browser-ssh-v1") ? publicKey(data.terminal_key) : null;
	const supportsName = features.includes("display-name-v1");
	const result = data.name_result;
	const ack =
		result &&
		typeof result === "object" &&
		"revision" in result &&
		typeof result.revision === "string" &&
		uuid.test(result.revision) &&
		"success" in result &&
		typeof result.success === "boolean"
			? result
			: null;
	const supportsActions = features.includes("actions-v1");
	const catalog = supportsActions ? catalogJSON(data.actions) : null;
	const label =
		typeof data.label === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,47}$/.test(data.label)
			? data.label
			: null;
	const host =
		typeof data.host === "string" && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,126}$/.test(data.host)
			? data.host
			: null;
	const connection = data.connection_status as
		| { active?: boolean; in_use?: boolean; error?: unknown }
		| undefined;
	const lease = data.remote_access_lease_id;
	const active =
		connection?.active === true && typeof lease === "string" && uuid.test(lease) ? lease : null;
	// A ready report must identify the waiting lease and prove the capability.
	// SSH also requires the exact operator key and the pinned host key.
	// An idle poll can offer a new key. A delayed lease report must never
	// replace the next terminal's key and trigger its withdrawal.
	const seen = Date.now();
	const report = env.DB.prepare(`UPDATE devices SET last_seen=?1,web=?2,ssh_host=?3,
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
		Number(web),
		sshHost,
		active,
		publicKey(data.ssh_authorized_key),
		connection?.error ? 1 : 0,

		label,
		host,
		await sealNetwork(req, env, id, seen, data.uplink),
		id,
		token,
		catalog,
		terminal === sshHost ? null : terminal,
		typeof lease === "string" && lease ? lease : null,
		Number(supportsName),
		ack?.revision ?? null,
		ack?.success ? "applied" : "failed",
		supportsName ? crypto.randomUUID() : null,
	);
	const icon = await iconChange(env.DB, id, data.icon_png, data.dark_icon_png);
	type HeartbeatRow = {
		scope: string;
		active_id: string | null;
		name_sync: string | null;
		name_revision: string | null;
		display_name: string | null;
	};
	// Keep these statements adjacent. The icon mutation checks changes() from the authenticated update.
	const device = icon
		? (await env.DB.batch<HeartbeatRow>([report, icon]))[0].results[0]
		: await report.first<HeartbeatRow>();
	check(device, 403, "Device is not approved");
	const used = connection?.in_use === true ? device.active_id : null;
	const grant = await grantFor(env, id, device.scope, ctx, used);

	const selected = supportsActions
		? await actionGrant(env, id, device.scope, catalog, data.action_result, data.action_progress)
		: undefined;
	// Legacy clients strictly reject unexpected fields. An empty name is an explicit reset.
	const rename =
		supportsName && device.name_sync === "pending" && device.name_revision
			? { revision: device.name_revision, name: device.display_name ?? "" }
			: undefined;
	return json({ commands: [], ...grant, action: selected, rename });
}

/** Checks a decision against the device's pairing code or the enrollment key it presented. */
async function provesDevice(env: Env, proof: string, keyHash: string | null, code: unknown) {
	if (typeof code !== "string") return false;
	const equal = (a: string, b: string) => crypto.subtle.timingSafeEqual(encode(a), encode(b));
	if (pairingCode.test(code)) return equal(code.toLowerCase(), proof.slice(0, 12));
	return (
		!!keyHash && enrollmentKey.test(code) && equal(await enrollmentKeyHash(env, code), keyHash)
	);
}

/**
 * Applies a scoped enrollment decision, withdrawing local access before remote cleanup.
 *
 * @param scope Scope displayed when the operator opened the pairing dialog.
 * @param code Pairing code or matching enrollment key, required while the device is pending.
 * @param approve True to pair a pending device. Rejection also schedules remote teardown.
 * @throws Problem for missing permission, invalid pairing or a lost decision race.
 */
export async function decide(
	env: Env,
	user: Operator,
	id: string,
	approve: boolean,
	code: unknown,
	scope: unknown,
) {
	check(user.admin, 403, "Approver required");
	const db = env.DB;
	const device = await db.prepare("SELECT * FROM devices WHERE id=?").bind(id).first<Device>();
	check(
		device && (device.status === "pending" || device.scope === user.scope),
		404,
		"Unknown device",
	);
	// A rejection carrying pairing fields must never become an approved-device revocation.
	if (approve || code !== undefined || scope !== undefined || device.status === "pending") {
		await limit(env, "pair:" + user.subject);
		check(device.status === "pending" && device.proof_hash, 409, "Device already processed");
		check(
			await provesDevice(env, device.proof_hash, device.key_hash, code),
			403,
			device.key_hash
				? "The enrollment key or pairing code does not match this device"
				: "Check the pairing code on the device",
		);
		check(scope === user.scope, 409, "Pairing scope changed. Check the device again.");
	} else {
		check(device.status === "approved", 409, "Device already processed");
	}
	// Registration is not a check-in, so approval clears last_seen until the first heartbeat.
	const change = approve
		? db
				.prepare(
					"UPDATE devices SET status='approved',scope=?,last_seen=0,key_hash=NULL WHERE id=? AND status='pending' AND proof_hash=? RETURNING id",
				)
				.bind(user.scope, id, device.proof_hash)
		: db
				.prepare(`UPDATE devices SET status='rejected',scope=?1,key_hash=NULL,web=0,network=NULL,action_catalog=NULL,
      ssh_host=NULL,ssh_pin=NULL,terminal_key=NULL,active_id=NULL WHERE id=?2 AND status=?3 AND (status='pending' OR scope=?1) RETURNING id`)
				.bind(user.scope, id, device.status);
	const [updated, , closing] = await db.batch<{ id: string }>([
		change,
		audit(db, id, user.subject, approve ? "approved" : "rejected"),
		approve
			? // This approval fulfills any entry, which must not admit the device again after a revocation.
				consumeEntry(db, device.mac, user.scope)
			: rejectLease(db, id, user.scope),
	]);
	check(updated.results.length === 1, 409, "Device state changed");
	const lease = closing.results[0];
	if (lease) await cleanup(env, lease.id);
}

/**
 * Lets any operator set or clear the name of an approved device in their scope.
 * @param nameRevision Opt-in revision at edit time. A missing value permits only a Lite-only edit.
 * @param previous Override shown when editing began, empty if the device supplied the name.
 * @throws Problem for unauthorized requests, invalid input or a conflicting change.
 */
export async function rename(
	env: Env,
	user: Operator,
	id: string,
	name: unknown,
	previous: unknown,
	nameRevision: unknown,
) {
	check(name === "" || validDisplayName(name), 400, "Enter a display name of up to 64 characters.");
	check(previous === "" || validDisplayName(previous), 400, "Missing or invalid previous name.");
	check(
		nameRevision == null || (typeof nameRevision === "string" && uuid.test(nameRevision)),
		400,
		"Invalid name revision.",
	);
	const db = env.DB;
	const [result] = await db.batch([
		db
			.prepare(`UPDATE devices SET display_name = NULLIF(?, ''),
    name_revision=CASE WHEN name_sync IS NOT NULL THEN ? END,
    name_sync=CASE WHEN name_sync IS NOT NULL THEN 'pending' END
			WHERE id = ? AND scope = ? AND status = 'approved' AND display_name IS NULLIF(?, '') AND name_revision IS ?`)
			.bind(name.trim(), crypto.randomUUID(), id, user.scope, previous, nameRevision ?? null),
		audit(db, id, user.subject, "renamed"),
	]);
	check(result.meta.changes === 1, 409, "The device changed. Cancel and check the current name.");
}

type DeviceRow = Omit<Device, "proof_hash" | "proposed_hash" | "runtime_hash" | "key_hash"> & {
	keyed: number;
	pressed_at: number | null;
	icon_digest: string | null;
	dark_digest: string | null;
} & LeaseViewRow &
	ActionRow;

/**
 * Lists scoped devices and a bounded set of approval candidates for administrators.
 *
 * @param req Source of the operator's egress address for the shared IP badge.
 * @return A snapshot with no runtime credentials or provider secrets.
 */
export async function listDevices(env: Env, user: Operator, req: Request) {
	const operatorHint = await networkHint(req, env);
	const key = await networkKey(env);
	const now = Date.now();
	const mac = new URL(req.url).searchParams.get("pendingMac") ?? "";
	const pendingMac = user.admin && macAddress.test(mac) ? mac.toLowerCase() : "";

	const [{ results }, review] = await Promise.all([
		env.DB.prepare(`SELECT d.id,d.mac,d.name,d.status,d.scope,d.last_seen,d.web,d.fault,d.active_id,d.label,d.display_name,d.name_sync,d.name_revision,d.host,d.network,d.ssh_host,d.ssh_pin,d.terminal_key,
    d.status='pending' AND d.key_hash IS NOT NULL AS keyed,
    d.action_catalog,i.digest AS icon_digest,i.dark_digest,${runColumns},r.percent AS run_percent,
    (SELECT MAX(at) FROM presses WHERE device_id=d.id AND at>?) AS pressed_at,
    l.id AS lease,${ownerMatch} AS owned,l.phase,l.hostname,l.expires,l.kind,l.ssh_key,
    json_extract(l.resources,'$.access_path') AS access_path
    FROM devices d LEFT JOIN leases l ON l.device_id=d.id
    LEFT JOIN device_icons i ON i.device_id=d.id
    LEFT JOIN action_runs r ON r.device_id=d.id AND r.scope=d.scope
    WHERE ${visibleDevice}
    ORDER BY (d.status='pending' AND d.mac=?) DESC, pressed_at DESC,(l.id IS NOT NULL) DESC, (d.last_seen>=?) DESC,
       coalesce(d.display_name,d.label,d.name) COLLATE NOCASE,d.mac LIMIT ?`)
			.bind(
				now - minute,
				user.subject,
				user.email,
				...visibilityArgs(user),
				pendingMac,
				now - onlineWindow,
				deviceListLimit + 1,
			)
			.all<DeviceRow>(),
		readReview(env.DB, user),
	]);
	return json({
		now,
		issuedAt: user.issuedAt,
		review,
		email: user.email,
		scope: user.scope,
		admin: user.admin,
		ssh: user.ssh,
		limited: results.length > deviceListLimit,
		devices: await Promise.all(
			results.slice(0, deviceListLimit).map(async (d) => {
				const age = now - d.last_seen;

				return {
					id: d.id,
					name: d.name,
					label: d.label,
					displayName: d.display_name,
					nameSync: d.name_sync,
					nameRevision: d.name_revision,
					iconHash: d.icon_digest,
					darkIconHash: d.dark_digest,
					host: d.host,
					pressedAt: d.pressed_at,
					...(await networkView(d, key, operatorHint, now)),
					...actionView(d, now),

					mac: d.mac,
					pending: d.status === "pending",
					keyed: !!d.keyed,
					lastSeen: d.last_seen,
					online: age <= onlineWindow,
					web: !!d.web,
					ssh:
						d.ssh_host && (user.ssh || user.admin)
							? {
									fingerprint: await fingerprint(d.ssh_host),
									...(d.terminal_key ? { terminal: true } : {}),
									pinned: d.ssh_host === d.ssh_pin,
									changed: d.ssh_pin !== null && d.ssh_host !== d.ssh_pin,
								}
							: null,
					failed: !!d.fault,
					session: leaseView(d, user, now, env.WEB_PATHS),
				};
			}),
		),
	} satisfies Snapshot);
}
