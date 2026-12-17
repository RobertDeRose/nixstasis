import { credentialHash, scopeFor } from "./auth";
import { audit, body, check, hmacSha256, json, type Operator } from "./common";
import { day, onlineWindow, uuid } from "./constants";

const lifetime = 10000;
const pickup = 90000;
/** Current indicator reservation for one operator scope. */
export type Light = {
	id: string;
	device_id: string;
	email: string;
	state: "queued" | "offered" | "flashing" | "stopping" | "failed" | "off";
	expires: number;
	not_before: number;
};

/** Computes a daily egress hint for display only. It never grants access. */
export async function networkHint(req: Request, env: Env) {
	const ip = req.headers.get("CF-Connecting-IP");
	if (!ip || !env.TUNNEL_SEED) return null;
	return (
		await hmacSha256(env.TUNNEL_SEED, "mini:network:" + Math.floor(Date.now() / day) + ":" + ip)
	).toHex();
}

/** Removes old physical events after the retry deduplication interval. */
export async function prunePresses(env: Env) {
	await env.DB.prepare("DELETE FROM presses WHERE at<?")
		.bind(Date.now() - day)
		.run();
}

/** Records a device-authenticated physical event once, preserving its original time. */
export async function button(req: Request, env: Env, id: string) {
	const token = await credentialHash(req);
	const { event_id: event } = await body(req);
	check(
		typeof event === "string" && uuid.test(event) && event[14] === "4" && /[89ab]/.test(event[19]),
		400,
		"Invalid button event",
	);
	check((await env.ENROLL.limit({ key: "press:" + token })).success, 429, "Slow down");
	const result = await env.DB.prepare(`INSERT INTO presses(event_id,device_id,at)
  SELECT ?,id,? FROM devices WHERE id=? AND runtime_hash=? AND status='approved'
  ON CONFLICT(event_id) DO UPDATE SET at=presses.at WHERE device_id=excluded.device_id RETURNING device_id`)
		.bind(event, Date.now(), id, token)
		.first();
	check(result, 403, "Device is not approved");
	return json({ ok: true });
}

/** Releases a rejected device's slot in the decision batch.
 * The next device can queue immediately. A delivered light can still be running
 * offline, so preserve its original hardware cutoff across queued replacements.
 */
export function rejectLight(db: D1Database, device: string, scope: string) {
	return db
		.prepare(`UPDATE lights SET state='off',
   not_before=CASE WHEN state='queued' THEN not_before ELSE expires END
   WHERE device_id=? AND scope=? AND state!='off'
   AND EXISTS (SELECT 1 FROM devices WHERE id=? AND status='rejected' AND scope=?)`)
		.bind(device, scope, device, scope);
}

/** Atomically reserves the scope's only light slot for pickup. */
export async function startLight(env: Env, user: Operator, device: string) {
	const now = Date.now(),
		id = crypto.randomUUID();
	// A failed stop can leave the light on until the independent hardware cutoff.
	const [result] = await env.DB.batch([
		env.DB.prepare(`INSERT INTO lights(scope,id,device_id,email,state,expires)
   SELECT scope,?,id,?,'queued',? FROM devices WHERE id=? AND scope=? AND status='approved' AND identify=1 AND last_seen>=?
   ON CONFLICT(scope) DO UPDATE SET id=excluded.id,device_id=excluded.device_id,
   email=excluded.email,state='queued',expires=excluded.expires
   WHERE state='off' OR expires<=?`).bind(
			id,
			user.email,
			now + pickup,
			device,
			user.scope,
			now - onlineWindow,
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

/** Releases a queued request or asks the device to acknowledge a stop. */
export async function stopLight(env: Env, user: Operator, device: string, id: unknown) {
	check(typeof id === "string" && uuid.test(id), 400, "Missing flash ID");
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

/** Starts the ten-second deadline at delivery and preserves it on retries.
 * Holds the slot through stop acknowledgement or the independent local cutoff.
 * @param ack Last action and state reported by the device.
 */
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
	if (authorized && row.state === "queued" && row.not_before > Date.now()) return {};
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
