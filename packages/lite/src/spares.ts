/** @fileoverview Publishes sessions before an operator needs them. Cloudflare can take a minute to do so. */
import type { Lease, Operator } from "./common.ts";
import { maxTerminalZone, minute } from "./constants.ts";
import { draft, lock, publish } from "./leases.ts";

const spareWindow = 720 * minute;
// Leaves room in the Access application limit, which the whole account shares.
const spareLimit = 20;

/**
 * Keeps one unused session per route for an operator who is using the dashboard. No device serves it and
 * only this operator can sign in. `open` checks their permissions again before a device takes it.
 *
 * @param user Verified operator. Browser terminals need the SSH permission.
 */
export async function prepare(env: Env, user: Operator) {
	const { results } = await env.DB.prepare(
		"SELECT kind FROM leases WHERE device_id IS NULL AND subject=? AND email=?",
	)
		.bind(user.subject, user.email)
		.all<Pick<Lease, "kind">>();
	const terminal = user.ssh && env.TUNNEL_ZONE.length <= maxTerminalZone;
	const kinds: Lease["kind"][] = terminal ? ["web", "ssh"] : ["web"];
	await Promise.all(
		kinds
			.filter((kind) => !results.some((spare) => spare.kind === kind))
			.map((kind) =>
				add(env, user, kind).catch(() => console.error("Lite spare session unavailable", kind)),
			),
	);
}

/** Reserves the spare first, so that parallel requests cannot publish two. */
async function add(env: Env, user: Operator, kind: Lease["kind"]) {
	const now = Date.now();
	const session = await draft(env, kind === "ssh" ? "term" : kind, user.email);
	const { meta } = await env.DB.prepare(`INSERT INTO leases
      (id,email,subject,hostname,kind,phase,expires,busy_until,recheck,access_group)
      SELECT ?1,?2,?3,?4,?5,'creating',?6,?7,1,?8
      WHERE (SELECT count(*) FROM leases WHERE device_id IS NULL)<?9
      ON CONFLICT DO NOTHING`)
		.bind(
			session.id,
			user.email,
			user.subject,
			session.hostname,
			kind,
			now + spareWindow,
			now + lock,
			user.group?.id ?? null,
			spareLimit,
		)
		.run();
	if (meta.changes === 1) await publish(env, session, now + lock);
}
