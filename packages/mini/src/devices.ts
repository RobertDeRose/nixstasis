import {
	audit,
	body,
	check,
	encode,
	hash,
	json,
	type Device,
	type Operator,
	type Lease,
} from "./common";
import { credentialHash } from "./auth";
import { lightGrant, rejectLight, networkHint, type Light } from "./identify";
import { publicKey } from "./keys";
import { fingerprint } from "./ssh";
import { grantFor, cleanup, rejectLease } from "./leases";
import { credential, minute, onlineWindow, readyWindow, uuid } from "./constants";

/** Binds the exact proposed runtime token to a paired enrollment, allowing retries. */
export async function register(req: Request, env: Env) {
	const source = req.headers.get("CF-Connecting-IP") ?? "unknown";
	check((await env.ENROLL.limit({ key: source })).success, 429, "Slow down");
	const { mac_address, product_name, registration_token, replacement_token } = await body(req);
	check(
		typeof mac_address === "string" && /^([a-f\d]{2}:){5}[a-f\d]{2}$/i.test(mac_address),
		400,
		"Invalid MAC",
	);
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
	const db = env.DB;
	// Lock the initial proof and proposed credential together before the operator approves.
	const device = await db
		.prepare(`INSERT INTO devices(id,mac,name,status,proof_hash,proposed_hash,last_seen)
    SELECT ?,?,?,'pending',?,?,? WHERE NOT EXISTS (
      SELECT 1 FROM devices WHERE mac=? AND status='rejected' AND
      (proof_hash IN (?,?) OR proposed_hash IN (?,?) OR runtime_hash IN (?,?)))
    ON CONFLICT(mac) WHERE status!='rejected' DO UPDATE SET last_seen=excluded.last_seen
      WHERE status='pending' AND proof_hash=excluded.proof_hash AND proposed_hash=excluded.proposed_hash
    RETURNING id`)
		.bind(
			crypto.randomUUID(),
			mac,
			name,
			proof,
			proposed,
			Date.now(),
			mac,
			proof,
			proposed,
			proof,
			proposed,
			proof,
			proposed,
		)
		.first<{ id: string }>();
	if (device) return json({ id: device.id, registration_token, approval_status: "pending" }, 201);
	// Repeating the proposed token after a lost response is safe. A prior proof alone
	// cannot rotate or recover the committed runtime credential.
	const approved = await db
		.prepare(`UPDATE devices SET runtime_hash=?,proof_hash=NULL,proposed_hash=NULL
    WHERE mac=? AND status='approved' AND
    ((runtime_hash IS NULL AND proof_hash=? AND proposed_hash=?) OR runtime_hash=?)
    RETURNING id`)
		.bind(proposed, mac, proof, proposed, proposed)
		.first<{ id: string }>();
	check(approved, 403, "Registration unavailable");
	return json({ id: approved.id, api_token: replacement_token, approval_status: "approved" }, 201);
}

/** Updates the authenticated device report and returns any still-authorized work. */
export async function heartbeat(req: Request, env: Env, id: string) {
	const token = await credentialHash(req);
	const data = await body(req);
	const features = Array.isArray(data.capabilities) ? data.capabilities : [];
	const web = features.includes("cloudflare-web-v1");
	const sshHost = features.includes("cloudflare-ssh-v1") ? publicKey(data.ssh_host_key) : null;
	const identify = features.includes("identify-v1");
	const label =
		typeof data.label === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,47}$/.test(data.label)
			? data.label
			: null;
	const host =
		typeof data.host === "string" && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,126}$/.test(data.host)
			? data.host
			: null;
	const connection = data.connection_status as { active?: boolean; error?: unknown } | undefined;
	const lease = data.remote_access_lease_id;
	const active =
		connection?.active === true && typeof lease === "string" && uuid.test(lease) ? lease : null;
	const device = await env.DB.prepare(`UPDATE devices SET last_seen=?,web=?,ssh_host=?,
    active_id=(SELECT l.id FROM leases l WHERE l.id=? AND l.device_id=devices.id AND l.phase='waiting'
      AND ((l.kind='web' AND ?=1) OR (l.kind='ssh' AND l.ssh_key=? AND devices.ssh_pin=?))),
    fault=?,identify=?,label=?,host=?,network=?
    WHERE id=? AND status='approved' AND runtime_hash=? RETURNING scope`)
		.bind(
			Date.now(),
			Number(web),
			sshHost,
			active,
			Number(web),
			publicKey(data.ssh_authorized_key),
			sshHost,
			connection?.error ? 1 : 0,
			Number(identify),
			label,
			host,
			await networkHint(req, env),
			id,
			token,
		)
		.first<{ scope: string }>();
	check(device, 403, "Device is not approved");
	const grant = await grantFor(env, id, device.scope);
	const action = identify ? await lightGrant(env, device.scope, id, data.identify) : {};
	return json({ commands: [], ...grant, ...action });
}

/** Applies a scoped enrollment decision, withdrawing local access before remote cleanup.
 * @param code Physical pairing code required while the device is pending.
 */
export async function decide(
	env: Env,
	user: Operator,
	id: string,
	approve: boolean,
	code: unknown,
) {
	check(user.admin, 403, "Approver required");
	const db = env.DB;
	const device = await db.prepare("SELECT * FROM devices WHERE id=?").bind(id).first<Device>();
	check(
		device && (device.status === "pending" || device.scope === user.scope),
		404,
		"Unknown device",
	);
	if (approve || device.status === "pending") {
		check((await env.ENROLL.limit({ key: "pair:" + user.subject })).success, 429, "Slow down");
		check(device.status === "pending" && device.proof_hash, 409, "Device already processed");
		check(
			typeof code === "string" &&
				/^[a-f0-9]{12}$/i.test(code) &&
				crypto.subtle.timingSafeEqual(
					encode(code.toLowerCase()),
					encode(device.proof_hash.slice(0, 12)),
				),
			403,
			"Check the pairing code on the device",
		);
	}
	const change = approve
		? db
				.prepare(
					"UPDATE devices SET status='approved',scope=? WHERE id=? AND status='pending' AND proof_hash=?",
				)
				.bind(user.scope, id, device.proof_hash)
		: db
				.prepare(`UPDATE devices SET status='rejected',scope=?,web=0,identify=0,network=NULL,
      ssh_host=NULL,ssh_pin=NULL,active_id=NULL WHERE id=? AND status=? AND (status='pending' OR scope=?)`)
				.bind(user.scope, id, device.status, user.scope);
	const [updated, , closing] = await db.batch<{ id: string }>([
		change,
		audit(db, id, user.subject, approve ? "approved" : "rejected"),
		...(approve ? [] : [rejectLease(db, id, user.scope), rejectLight(db, id, user.scope)]),
	]);
	check(updated.meta.changes === 1, 409, "Device state changed");
	const lease = closing?.results[0];
	if (lease) await cleanup(env, lease.id);
}

type LeaseFields = Pick<
	Lease,
	"subject" | "phase" | "hostname" | "expires" | "kind" | "ssh_key" | "email"
>;
type DeviceRow = Omit<Device, "scope" | "proof_hash" | "proposed_hash" | "runtime_hash"> & {
	pressed_at: number | null;
} & (({ lease: string } & LeaseFields) | ({ lease: null } & Record<keyof LeaseFields, null>));

/** Discloses connection details only to the current owner of a ready session. */
async function sessionView(d: DeviceRow, user: Operator, now: number) {
	if (d.lease === null) return null;
	const owner = d.subject === user.subject && d.email === user.email;
	const ssh = d.kind === "ssh";

	const closing = d.phase === "closing" || d.expires <= now || (owner && ssh && !user.ssh);
	const ready =
		!closing && d.phase === "waiting" && d.active_id === d.lease && now - d.last_seen < readyWindow;
	return {
		id: owner || user.admin ? d.lease : null,
		expires: d.expires,
		state: closing ? "closing" : !owner ? "busy" : ready ? "ready" : d.phase,
		kind: d.kind,
		sshConnection:
			owner && user.ssh && ready && ssh && d.ssh_key && d.ssh_pin && d.ssh_host === d.ssh_pin
				? [d.hostname, d.ssh_pin, await fingerprint(d.ssh_key)].join(" ")
				: null,
		url: owner && ready && !ssh ? "https://" + d.hostname + "/" : null,
	};
}

/** Lists scoped devices and a bounded set of approval candidates for administrators. */
export async function listDevices(env: Env, user: Operator, req: Request) {
	const net = await networkHint(req, env);
	const now = Date.now();
	const light = await env.DB.prepare(
		"SELECT * FROM lights WHERE scope=? AND expires>? AND state!='off'",
	)
		.bind(user.scope, now)
		.first<Light>();
	const { results } =
		await env.DB.prepare(`SELECT d.id,d.mac,d.name,d.status,d.last_seen,d.web,d.fault,d.active_id,d.identify,d.label,d.host,d.network,d.ssh_host,d.ssh_pin,
    (SELECT MAX(at) FROM presses WHERE device_id=d.id AND at>?) AS pressed_at,
    l.id AS lease,l.subject,l.phase,l.hostname,l.expires,l.kind,l.ssh_key,l.email
    FROM devices d LEFT JOIN leases l ON l.device_id=d.id
    WHERE (d.status='pending' AND ?=1) OR (d.status='approved' AND d.scope=?)
    ORDER BY pressed_at DESC,(l.id IS NOT NULL) DESC, (d.last_seen>=?) DESC,
       coalesce(d.label,d.name) COLLATE NOCASE,d.mac LIMIT 251`)
			.bind(now - minute, Number(user.admin), user.scope, now - onlineWindow)
			.all<DeviceRow>();
	return json({
		now,
		email: user.email,
		scope: user.scope,
		admin: user.admin,
		ssh: user.ssh,
		limited: results.length > 250,
		devices: await Promise.all(
			results.slice(0, 250).map(async (d) => {
				const age = now - d.last_seen;
				return {
					id: d.id,
					name: d.name,
					label: d.label,
					host: d.host,
					pressedAt: d.pressed_at,
					sharedIp: !!net && net === d.network,
					identify: !!d.identify,
					flash:
						light?.device_id === d.id
							? {
									id: light.id,
									state: light.state === "offered" ? "queued" : light.state,
									expires: light.expires,
								}
							: null,
					mac: d.mac,
					pending: d.status === "pending",
					lastSeen: d.last_seen,
					online: age <= onlineWindow,
					web: !!d.web,
					ssh:
						d.ssh_host && (user.ssh || user.admin)
							? {
									fingerprint: await fingerprint(d.ssh_host),
									pinned: d.ssh_host === d.ssh_pin,
									changed: d.ssh_pin !== null && d.ssh_host !== d.ssh_pin,
								}
							: null,
					failed: !!d.fault,
					session: await sessionView(d, user, now),
				};
			}),
		),
	});
}
