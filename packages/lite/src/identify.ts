import { credentialHash } from "./auth.ts";
import { body, check, hmacSha256, json, limit } from "./common.ts";
import { day, uuid } from "./constants.ts";

/** Computes a daily egress hint for display only. It never grants access. */
export async function networkHint(req: Request, env: Env) {
	const ip = req.headers.get("CF-Connecting-IP");
	if (!ip || !env.TUNNEL_SEED) return null;
	return (
		await hmacSha256(env.TUNNEL_SEED, "lite:network:" + Math.floor(Date.now() / day) + ":" + ip)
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
