/** @fileoverview Dispatch an explicitly advertised local action at most once. */
import { roleFor } from "./auth.ts";
import { audit, check, type Operator } from "./common.ts";
import { onlineWindow, uuid } from "./constants.ts";
import { validCatalog, type ActionRun, type Catalog } from "./operator.ts";

const pickupWindow = 90_000;

/**
 * Validate a selection against the current catalog in the same write that reserves it.
 * @param input Only the local ID and advertised revision are accepted.
 * @throws Problem for malformed input or unavailable devices and actions.
 */
export async function queueAction(
	env: Env,
	user: Operator,
	device: string,
	input: Record<string, unknown>,
) {
	const { action, revision } = input;
	check(
		Object.keys(input).length === 2 && typeof action === "string" && typeof revision === "string",
		400,
		"Select a registered action",
	);
	const id = crypto.randomUUID();
	const now = Date.now();
	const [queued] = await env.DB.batch([
		env.DB.prepare(`INSERT INTO action_runs(device_id,id,scope,email,revision,action,label,state,expires)
 SELECT d.id,?1,d.scope,?2,?3,?4,json_extract(choice.value,'$.label'),'queued',?5
 FROM devices d,json_each(d.action_catalog,'$.items') AS choice
 WHERE d.id=?6 AND d.status='approved' AND d.scope=?7 AND d.last_seen>=?8
 AND json_extract(d.action_catalog,'$.revision')=?3 AND json_extract(choice.value,'$.id')=?4
 ON CONFLICT(device_id) DO UPDATE SET id=excluded.id,scope=excluded.scope,email=excluded.email,
 revision=excluded.revision,action=excluded.action,label=excluded.label,state='queued',expires=excluded.expires
 WHERE (action_runs.state NOT IN ('queued','sent') OR action_runs.expires<=?9)
 AND (action_runs.state NOT IN ('succeeded','failed') OR action_runs.revision!=excluded.revision)`).bind(
			id,
			user.email,
			revision,
			action,
			now + pickupWindow,
			device,
			user.scope,
			now - onlineWindow,
			now,
		),
		audit(env.DB, device, user.subject, "action:" + action, id),
	]);
	check(
		queued.meta.changes === 1,
		409,
		"Action unavailable or already requested. Refresh the device.",
	);
}

/** @return A validated catalog, or null to withdraw all choices on a missing or malformed report. */
export function catalogJSON(input: unknown): string | null {
	return validCatalog(input) ? JSON.stringify(input) : null;
}

/**
 * Record a matching acknowledgement and claim at most one pending job. A lost
 * response leaves the outcome unconfirmed. Never retry an uncertain side effect.
 * @param result Client acknowledgement. No script output enters the database.
 * @return A named selection for the matching client generation, or no work.
 */
export async function actionGrant(
	env: Env,
	device: string,
	scope: string,
	catalog: string,
	result: unknown,
) {
	const db = env.DB;
	const now = Date.now();
	if (
		result &&
		typeof result === "object" &&
		"id" in result &&
		typeof result.id === "string" &&
		uuid.test(result.id) &&
		"success" in result &&
		typeof result.success === "boolean"
	) {
		const state = result.success ? "succeeded" : "failed";
		await db.batch([
			db
				.prepare(
					"UPDATE action_runs SET state=? WHERE device_id=? AND scope=? AND id=? AND state='sent' AND expires>?",
				)
				.bind(state, device, scope, result.id, now),
			audit(db, device, "system", "action-" + state, result.id),
		]);
	}
	const job = await db
		.prepare(
			"SELECT id,email FROM action_runs WHERE device_id=? AND scope=? AND state='queued' AND expires>?",
		)
		.bind(device, scope, now)
		.first<{ id: string; email: string }>();
	if (!job) return;
	const allowed = roleFor(env, job.email)?.scope === scope;
	const [claim] = await db.batch<{ id: string; action: string; revision: string }>([
		db
			.prepare(`UPDATE action_runs SET state=?1,expires=?2
    WHERE id=?3 AND device_id=?4 AND scope=?5 AND state='queued' AND expires>?6
    AND EXISTS (SELECT 1 FROM devices WHERE id=?4 AND scope=?5 AND status='approved'
     AND action_catalog=?7 AND json_extract(action_catalog,'$.revision')=action_runs.revision)
    RETURNING id,action,revision`)
			.bind(
				allowed ? "sent" : "cancelled",
				now + pickupWindow,
				job.id,
				device,
				scope,
				now,
				catalog,
			),
		audit(db, device, "system", allowed ? "action-sent" : "action-cancelled", job.id),
	]);
	const sent = claim.results[0];
	if (allowed && sent) return { ...sent, expires_at_ms: now + 30_000 };
}

/** Joined projection for the last request. */
export type ActionRow = {
	action_catalog: string | null;
	run_label: string | null;
	run_state: "queued" | "sent" | "failed" | "cancelled" | "succeeded" | null;
	run_expires: number | null;
};

/** @return Only public choices and the latest bounded outcome, including a lost delivery. */
export function actionView(
	row: ActionRow,
	now: number,
): { actions: Catalog | null; run: ActionRun | null } {
	const actions: Catalog | null = row.action_catalog ? JSON.parse(row.action_catalog) : null;
	const { run_label: label, run_state: state, run_expires: expires } = row;
	if (!label || !state || expires === null) return { actions, run: null };
	if (expires <= now && state === "sent") return { actions, run: { label, state: "unconfirmed" } };
	if (expires <= now && state === "queued") return { actions, run: { label, state: "expired" } };
	return { actions, run: { label, state } };
}
