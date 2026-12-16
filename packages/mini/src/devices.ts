import { audit, body, check, hash, json, type Device, type Operator } from "./common";
import { credentialHash, lightGrant, networkHint } from "./identify";
import { publicKey } from "./ssh";
import { grantFor } from "./leases";

const credential = (v: unknown): v is string =>
	typeof v === "string" && /^[a-zA-Z0-9_-]{43}$/.test(v);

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
    ((proof_hash=? AND proposed_hash=?) OR runtime_hash=? OR runtime_hash=?)
    RETURNING id`)
		.bind(proposed, mac, proof, proposed, proof, proposed)
		.first<{ id: string }>();
	check(approved, 403, "Registration unavailable");
	return json({ id: approved.id, api_token: replacement_token, approval_status: "approved" }, 201);
}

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
		connection?.active === true && typeof lease === "string" && lease.length === 36 ? lease : null;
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
				code.toLowerCase() === device.proof_hash.slice(0, 12),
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
      active_id=NULL WHERE id=? AND status=? AND (status='pending' OR scope=?)`)
				.bind(user.scope, id, device.status, user.scope);
	const [updated] = await db.batch([
		change,
		audit(db, id, user.subject, approve ? "approved" : "rejected"),
	]);
	check(updated.meta.changes === 1, 409, "Device state changed");
}
