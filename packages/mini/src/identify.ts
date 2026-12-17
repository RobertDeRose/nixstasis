import { credentialHash, roleFor } from "./auth.ts";
import { audit, body, check, hmacSha256, json, limit, type Operator } from "./common.ts";
import { day, flashWindow, onlineWindow, uuid } from "./constants.ts";

import type { Flash } from "./operator.ts";

// Leave enough time for an idle client to poll again after a dropped response.
const pickupWindow = 90_000;

/** Current indicator reservation for one operator scope. */
type Light = {
	id: string;
	device_id: string;
	email: string;
	state: Flash["state"] | "offered" | "off";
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

/**
 * Records a device-authenticated physical event once, preserving its original time.
 *
 * @param id Device reporting the event.
 * @return An acknowledgment for the first delivery or a retry.
 * @throws Problem for unauthenticated, malformed or rate-limited events.
 */
export async function button(req: Request, env: Env, id: string) {
	const token = await credentialHash(req);
	const { event_id: event } = await body(req);
	check(
		typeof event === "string" && uuid.test(event) && event[14] === "4" && /[89ab]/.test(event[19]),
		400,
		"Invalid button event",
	);
	await limit(env, "press:" + token);
	const result = await env.DB.prepare(`INSERT INTO presses(event_id,device_id,at)
  SELECT ?,id,? FROM devices WHERE id=? AND runtime_hash=? AND status='approved'
  ON CONFLICT(event_id) DO UPDATE SET at=presses.at WHERE device_id=excluded.device_id RETURNING device_id`)
		.bind(event, Date.now(), id, token)
		.first();
	check(result, 403, "Device is not approved");
	return json({ ok: true });
}

/**
 * Releases a rejected device's slot in the decision batch.
 * The next device can queue immediately. A delivered light can still be running
 * offline, so preserve its original hardware cutoff across queued replacements.
 *
 * @return The update to execute in the same transaction as rejection.
 */
export function rejectLight(db: D1Database, device: string, scope: string) {
	return db
		.prepare(`UPDATE lights SET state='off',
   not_before=CASE WHEN state='queued' THEN not_before ELSE expires END
   WHERE device_id=?1 AND scope=?2 AND state!='off'
   AND EXISTS (SELECT 1 FROM devices WHERE id=?1 AND status='rejected' AND scope=?2)`)
		.bind(device, scope);
}

/**
 * Atomically reserves the scope's only light slot for pickup.
 *
 * @param device Approved device that should receive the next flash.
 * @return The request ID for stopping this specific reservation.
 * @throws Problem when the scope is busy or the light is unavailable.
 */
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
			now + pickupWindow,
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
	return id;
}

/**
 * Releases a queued request or asks the device to acknowledge a stop.
 *
 * @param id The exact request being stopped, to avoid canceling a replacement.
 * @throws Problem for an invalid or inactive request.
 */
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

/**
 * Reads the scope's active light for the operator list.
 *
 * @return The linked device and public state. The UI shows delivery as queued
 * until the agent explicitly acknowledges that the light is flashing.
 */
export async function lightView(
	env: Env,
	scope: string,
	now: number,
): Promise<{ device: string; flash: Flash } | null> {
	const row = await env.DB.prepare(
		"SELECT id,device_id,state,expires FROM lights WHERE scope=? AND expires>? AND state!='off'",
	)
		.bind(scope, now)
		.first<Pick<Light, "id" | "device_id" | "state" | "expires">>();
	if (!row || row.state === "off") return null;
	return {
		device: row.device_id,
		flash: {
			id: row.id,
			state: row.state === "offered" ? "queued" : row.state,
			expires: row.expires,
		},
	};
}

/**
 * Determines the next light state for a device heartbeat.
 *
 * @param row Current reservation in the device's scope.
 * @param ack Acknowledgment for this light ID only.
 * @param authorized Whether the requesting operator still has access.
 * @param now Worker time in milliseconds.
 * @return The next state. An offered light keeps its first delivery deadline.
 */
function nextLightState(
	row: Light,
	ack: unknown,
	authorized: boolean,
	now: number,
): Light["state"] {
	if (row.state === "queued") {
		if (!authorized) return "off";
		return row.not_before > now ? "queued" : "offered";
	}
	if (ack === "failed") return "failed";
	if (ack === "stopped") return "off";
	if (!authorized) return "stopping";
	if (row.state === "offered" && ack === "flashing") return "flashing";
	return row.state;
}

/**
 * Applies a heartbeat acknowledgment without overwriting a concurrent stop.
 * Holds a delivered slot through stop acknowledgment or the local cutoff.
 *
 * @param scope Device's approved operator scope.
 * @param device Device reporting its current light state.
 * @param ack Last action and state reported by the device.
 * @return The identify grant for the heartbeat, or an empty object.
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
	const authorized = roleFor(env, row.email)?.scope === scope;
	const now = Date.now();
	if (row.expires <= now) return {};
	const state = nextLightState(row, report?.id === row.id ? report.state : null, authorized, now);
	if (state === "queued") return {};
	const expires = row.state === "queued" && state === "offered" ? now + flashWindow : row.expires;
	if (state !== row.state) {
		const result = await db
			.prepare(`UPDATE lights SET state=?, expires=?
    WHERE id=? AND state=? AND expires>?
    AND EXISTS (SELECT 1 FROM devices WHERE id=device_id AND status='approved' AND identify=1)`)
			.bind(state, expires, row.id, row.state, now)
			.run();
		if (result.meta.changes !== 1) return {};
	}
	if (state === "off" || state === "failed") return {};
	return { identify: { id: row.id, expires_at_ms: expires, stop: state === "stopping" } };
}
