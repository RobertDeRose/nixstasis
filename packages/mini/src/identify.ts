import { scopeFor } from "./auth";
import { audit, body, check, encode, hash, json, type Operator } from "./common";

const lifetime = 10000;
const pickup = 90000;
export type Light = {
	id: string;
	device_id: string;
	email: string;
	state: "queued" | "offered" | "flashing" | "stopping" | "failed" | "off";
	expires: number;
};

// A rotating digest allows a hint for matching egress IPs without recording raw addresses.
// It never participates in authorization or device approval.
export async function networkHint(req: Request, env: Env) {
	const ip = req.headers.get("CF-Connecting-IP");
	if (!ip || !env.TUNNEL_SEED) return null;
	const key = await crypto.subtle.importKey(
		"raw",
		encode(env.TUNNEL_SEED),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return new Uint8Array(
		await crypto.subtle.sign(
			"HMAC",
			key,
			encode("mini:network:" + Math.floor(Date.now() / 86400000) + ":" + ip),
		),
	).toHex();
}

export async function credentialHash(req: Request) {
	const token = req.headers.get("authorization")?.match(/^Bearer ([\w-]{43})$/)?.[1];
	check(token, 401, "Device credential required");
	return hash(token);
}

export async function button(req: Request, env: Env, id: string) {
	const token = await credentialHash(req);
	const { event_id: event } = await body(req);
	check(
		typeof event === "string" &&
			/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(event),
		400,
		"Invalid button event",
	);
	const result = await env.DB.prepare(`INSERT INTO presses(event_id,device_id,at)
  SELECT ?,id,? FROM devices WHERE id=? AND runtime_hash=? AND status='approved'
  ON CONFLICT(event_id) DO UPDATE SET at=presses.at WHERE device_id=excluded.device_id RETURNING device_id`)
		.bind(event.toLowerCase(), Date.now(), id, token)
		.first();
	check(result, 403, "Device is not approved");
	return json({ ok: true });
}

export async function startLight(env: Env, user: Operator, device: string) {
	const now = Date.now(),
		id = crypto.randomUUID();
	// A failed stop can leave the light on until the independent hardware cutoff.
	const [result] = await env.DB.batch([
		env.DB.prepare(`INSERT INTO lights(scope,id,device_id,actor,email,state,expires)
   SELECT scope,?,id,?,?,'queued',? FROM devices WHERE id=? AND scope=? AND status='approved' AND identify=1 AND last_seen>=?
   ON CONFLICT(scope) DO UPDATE SET id=excluded.id,device_id=excluded.device_id,
   actor=excluded.actor,email=excluded.email,state='queued',expires=excluded.expires
   WHERE state='off' OR expires<=?`).bind(
			id,
			user.subject,
			user.email,
			now + pickup,
			device,
			user.scope,
			now - 360000,
			now,
		),
		audit(env.DB, device, user.subject, "identify-requested", id),
	]);
	check(
		result.meta.changes === 1,
		409,
		"Light unavailable. Stop the current light or wait for it to finish.",
	);
}

export async function stopLight(env: Env, user: Operator, device: string, id: unknown) {
	check(typeof id === "string", 400, "Missing flash ID");
	const [result] = await env.DB.batch([
		env.DB.prepare(`UPDATE lights SET state=CASE WHEN state='queued' THEN 'off' ELSE 'stopping' END
   WHERE scope=? AND device_id=? AND id=? AND state IN ('queued','offered','flashing') AND expires>?`).bind(
			user.scope,
			device,
			id,
			Date.now(),
		),
		audit(env.DB, device, user.subject, "identify-stop", id),
	]);
	check(result.meta.changes === 1, 409, "Light already stopped");
}

// Delivery starts the ten seconds. Retries receive the original deadline. Hold
// the scope until the device acknowledges stop or its local cutoff has passed.
export async function lightGrant(env: Env, scope: string, device: string, ack: unknown) {
	const db = env.DB;
	const row = await db
		.prepare(`SELECT * FROM lights WHERE scope=? AND device_id=? AND expires>?
 AND state NOT IN ('off','failed')`)
		.bind(scope, device, Date.now())
		.first<Light>();
	if (!row) return {};
	const report = ack as { id?: unknown; state?: unknown } | undefined;
	const state = report?.id === row.id ? report.state : null;
	const authorized = scopeFor(env, row.email)?.scope === scope;
	let current: Light | null = row;
	if (
		!authorized ||
		row.state === "queued" ||
		state === "failed" ||
		state === "stopped" ||
		(state === "flashing" && row.state === "offered")
	) {
		const now = Date.now();
		current = await db
			.prepare(`UPDATE lights SET state=CASE
    WHEN state='queued' THEN CASE WHEN ? THEN 'offered' ELSE 'off' END
    WHEN ?='failed' THEN 'failed' WHEN ?='stopped' THEN 'off'
    WHEN ?=0 THEN 'stopping' WHEN state='offered' AND ?='flashing' THEN 'flashing' ELSE state END,
    expires=CASE WHEN state='queued' THEN ? ELSE expires END
    WHERE id=? AND expires>? AND state NOT IN ('off','failed')
    AND EXISTS (SELECT 1 FROM devices WHERE id=device_id AND status='approved' AND identify=1) RETURNING *`)
			.bind(
				Number(authorized),
				state === "failed" ? "failed" : null,
				state === "stopped" ? "stopped" : null,
				Number(authorized),
				state === "flashing" ? "flashing" : null,
				now + lifetime,
				row.id,
				now,
			)
			.first<Light>();
	}
	if (!current || current.state === "off" || current.state === "failed") return {};
	return {
		identify: {
			id: current.id,
			expires_at_ms: current.expires,
			stop: current.state === "stopping",
		},
	};
}
