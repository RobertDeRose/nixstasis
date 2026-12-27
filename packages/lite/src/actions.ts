/** @fileoverview Dispatch an explicitly advertised local action at most once. */
import { roleFor } from "./auth.ts";
import { audit, check, operatorKey, type Operator } from "./common.ts";
import { onlineWindow, uuid } from "./constants.ts";
import { wake } from "./push.ts";
import {
	validCatalog,
	validPercent,
	activityLimit,
	historyLimit,
	type ActivityEntry,
	type ActionRun,
	type Catalog,
} from "./operator.ts";

const pickupWindow = 90_000;
const deviceName = "coalesce(nullif(d.display_name,''),nullif(d.label,''),nullif(d.name,''),d.mac)";

/**
 * Checks the reviewed device identity and catalog in the same write that reserves the slot.
 * @param input Operator guard, displayed identity, local action ID and catalog revision.
 * @return The queued request ID. Delivery and execution are still pending.
 * @throws Problem for malformed input or unavailable devices and actions.
 */
export async function queueAction(
	env: Env,
	user: Operator,
	device: string,
	input: Record<string, unknown>,
) {
	const { action, revision, key, mac, host, name } = input;
	check(
		Object.keys(input).length === 6 &&
			[action, revision, key, mac, host, name].every((value) => typeof value === "string"),
		400,
		"Select a registered action",
	);
	check(
		key === (await operatorKey(user)),
		409,
		"Your account or group changed. Review the action again.",
	);
	const id = crypto.randomUUID();
	const now = Date.now();
	const [queued] = await env.DB.batch([
		env.DB.prepare(`INSERT INTO action_runs(device_id,id,scope,email,revision,action,label,state,expires,queued_at,timeout,choice_type,access_group)
 SELECT d.id,?1,d.scope,?2,?3,?4,json_extract(choice.value,'$.label'),'queued',?5,?9,json_extract(choice.value,'$.timeout'),json_extract(choice.value,'$.type'),?13
 FROM devices d,json_each(d.action_catalog,'$.items') AS choice
 WHERE d.id=?6 AND d.status='approved' AND d.scope=?7 AND d.last_seen>=?8
 AND d.mac=?10 AND coalesce(d.host,'')=?11 AND ${deviceName}=?12
 AND json_extract(d.action_catalog,'$.revision')=?3 AND json_extract(choice.value,'$.id')=?4
 ON CONFLICT(device_id) DO UPDATE SET id=excluded.id,scope=excluded.scope,email=excluded.email,access_group=excluded.access_group,
 revision=excluded.revision,action=excluded.action,label=excluded.label,state='queued',expires=excluded.expires,
 queued_at=excluded.queued_at,timeout=excluded.timeout,choice_type=excluded.choice_type,started=NULL,reported=NULL,message=NULL,exit_code=NULL,percent=NULL
 WHERE (action_runs.state NOT IN ('queued','sent') OR action_runs.expires<=?9)
 AND (action_runs.state NOT IN ('succeeded','failed') OR action_runs.revision!=excluded.revision) RETURNING id`).bind(
			id,
			user.email,
			revision,
			action,
			Math.min(now + pickupWindow, user.group?.expires ?? Infinity),
			device,
			user.scope,
			now - onlineWindow,
			now,
			mac,
			host,
			name,
			user.group?.id ?? null,
		),
		audit(env.DB, device, user.subject, "action:" + action, id),
	]);
	check(
		queued.results.length === 1,
		409,
		"Device changed or action unavailable. Refresh and review the action again.",
	);
	await wake(device);
	return id;
}

/** Preserves choice order while making text comparisons independent of JSON member order. */
export function catalogJSON(input: unknown): string | null {
	if (!validCatalog(input)) return null;
	const items = input.items.map(({ id, label, type, timeout }) => ({ id, label, type, timeout }));
	return JSON.stringify({ revision: input.revision, items });
}

/**
 * Records a matching acknowledgement and claims at most one pending job. A lost
 * response leaves the outcome unconfirmed. Never retry an uncertain side effect.
 * @param catalog Current choices, or null while a job occupies the device slot.
 * @param result Client acknowledgement. No script output enters the database.
 * @param progress Optional status from a tracked background job.
 * @return A selection marked sent exactly once, or no work. Only client feedback confirms execution.
 */
export async function actionGrant(
	env: Env,
	device: string,
	scope: string,
	catalog: string | null,
	result: unknown,
	progress?: unknown,
) {
	const db = env.DB;
	const now = Date.now();
	if (progress) await recordProgress(db, device, scope, progress, now);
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
					"UPDATE action_runs SET state=?,reported=? WHERE device_id=? AND scope=? AND id=? AND state='sent' AND timeout IS NULL AND expires>?",
				)
				.bind(state, now, device, scope, result.id, now),
			audit(db, device, "system", "action-" + state, result.id),
		]);
	}
	if (!catalog) return;
	const job = await db
		.prepare(
			"SELECT id,email,access_group FROM action_runs WHERE device_id=? AND scope=? AND state='queued' AND expires>?",
		)
		.bind(device, scope, now)
		.first<{ id: string; email: string; access_group: string | null }>();
	if (!job) return;
	const allowed = roleFor(env, job.email, job.access_group)?.scope === scope;
	// The dispatch trigger consumes the catalog only on a successful claim.
	// Keep the audit next to the claim so changes() still detects a lost race.
	const [claim] = await db.batch<{ id: string; action: string; revision: string }>([
		db
			.prepare(`UPDATE action_runs SET state=?1,
    started=CASE WHEN ?1='sent' THEN ?2 END,expires=?2+coalesce(timeout*1000+?7,?7)
    WHERE id=?3 AND device_id=?4 AND scope=?5 AND state='queued'
    AND expires>max(?2,CAST(unixepoch('subsec')*1000 AS INTEGER))
    AND EXISTS (SELECT 1 FROM devices WHERE id=?4 AND scope=?5 AND status='approved'
     AND action_catalog=?6 AND json_extract(action_catalog,'$.revision')=action_runs.revision)
    RETURNING id,action,revision`)
			.bind(allowed ? "sent" : "cancelled", now, job.id, device, scope, catalog, pickupWindow),
		audit(db, device, "system", allowed ? "action-sent" : "action-cancelled", job.id),
	]);
	const sent = claim.results[0];
	if (allowed && sent) return { ...sent, expires_at_ms: now + 30_000 };
}

/**
 * Accepts only a matching asynchronous delivery. Duplicate final reports are
 * harmless. Keep the original deadline even while the board is reporting.
 */
async function recordProgress(
	db: D1Database,
	device: string,
	scope: string,
	input: unknown,
	now: number,
) {
	if (!input || typeof input !== "object") return;
	const { id, state, message, percent, exit_code: code } = input as Record<string, unknown>;
	if (
		typeof id !== "string" ||
		!uuid.test(id) ||
		(state !== "running" &&
			state !== "failed" &&
			state !== "succeeded" &&
			state !== "unconfirmed") ||
		(percent !== undefined && (state !== "running" || !validPercent(percent))) ||
		(message !== undefined &&
			(typeof message !== "string" || !/^[A-Za-z0-9 .,:()/_+-]{1,96}$/.test(message))) ||
		(code !== undefined &&
			(typeof code !== "number" ||
				!Number.isInteger(code) ||
				code < 0 ||
				code > 255 ||
				(state !== "failed" && !(state === "succeeded" && code === 0))))
	)
		return;
	const running = state === "running";
	const uncertain = state === "unconfirmed";
	// Keep the last measured value through status-only heartbeats. Reject older
	// stages as one update so their message cannot replace the newer one.
	const write = db
		.prepare(`UPDATE action_runs SET
 state=?1, reported=?2, message=?3, exit_code=?4,
 percent=CASE WHEN ?9 THEN coalesce(?10,percent) END, expires=CASE WHEN ?5 THEN 0 ELSE expires END
 WHERE device_id=?6 AND scope=?7 AND id=?8 AND state='sent' AND timeout IS NOT NULL AND expires>0
 AND (?10 IS NULL OR percent IS NULL OR ?10>=percent)
 AND (?9=0 OR (expires>?2 AND (reported IS NULL OR reported<=?2)))`)
		.bind(
			running || uncertain ? "sent" : state,
			now,
			message ?? null,
			code ?? null,
			Number(uncertain),
			device,
			scope,
			id,
			Number(running),
			percent ?? null,
		);
	if (running) await write.run();
	else await db.batch([write, audit(db, device, "system", "action-" + state, id)]);
}

/** Columns common to the current device slot and archived requests. */
export const runColumns = `r.id AS run_id,r.label AS run_label,r.state AS run_state,r.expires AS run_expires,
 r.choice_type AS run_type,r.started AS run_started,r.timeout AS run_timeout,r.reported AS run_reported,r.message AS run_message,r.exit_code AS run_code`;

type RunRow = {
	run_id: string;
	run_label: string;
	run_state: "queued" | "sent" | "failed" | "cancelled" | "succeeded";
	run_expires: number;
	run_timeout: number | null;
	run_started: number | null;
	run_type: "quick" | "menu";
	run_reported: number | null;
	run_message: string | null;
	run_code: number | null;
	run_percent: number | null;
};

/** Only a device with no matching run has a null ID in the left join. */
export type ActionRow = { action_catalog: string | null } & (RunRow | { run_id: null });

/** Stale feedback is unknown. A still-reserved job cannot be queued again. */
function runView(row: RunRow, now: number): ActionRun {
	const { run_id: id, run_label: label, run_state: state, run_expires: expires } = row;
	const run: ActionRun = { id, label, state, type: row.run_type };
	if (row.run_timeout) run.tracked = true;
	if (state === "queued" && expires <= now) run.state = "expired";
	if (state === "sent") {
		if (expires <= now) run.state = "unconfirmed";
		else if (row.run_timeout) {
			run.busy = true;
			if (now - (row.run_reported ?? row.run_started ?? now) > pickupWindow)
				run.state = "unconfirmed";
			else if (row.run_reported !== null) run.state = "running";
		}
	}
	if (run.state === "running" && row.run_percent !== null) run.percent = row.run_percent;
	if (run.state !== "unconfirmed" && run.state !== "cancelled") {
		if (row.run_message) run.message = row.run_message;
		if (row.run_code !== null) run.exitCode = row.run_code;
	}
	return run;
}

/** Returns the current catalog and latest reported outcome. */
export function actionView(
	row: ActionRow,
	now: number,
): { actions: Catalog | null; run: ActionRun | null } {
	return {
		actions: row.action_catalog ? JSON.parse(row.action_catalog) : null,
		run: row.run_id === null ? null : runView(row, now),
	};
}

/**
 * Reads both the live slot and retained history for approved devices in this scope.
 * @param device Restrict the feed to one device when opening its history panel.
 * @return Newest requests first, with a stable order for simultaneous submissions.
 */
export async function actionHistory(
	env: Env,
	user: Operator,
	device?: string,
): Promise<ActivityEntry[]> {
	const select = (
		source: "action_runs" | "action_history",
	) => `SELECT ${runColumns},${source === "action_runs" ? "r.percent" : "NULL"} AS run_percent,
 r.email,r.queued_at,d.id AS device_id,d.mac,
 ${deviceName} AS device_name
 FROM ${source} r
 JOIN devices d ON d.id=r.device_id AND d.status='approved' AND d.scope=r.scope
 WHERE d.scope=?1 AND (?2 IS NULL OR d.id=?2)`;
	const { results } =
		await env.DB.prepare(`${select("action_runs")} UNION ALL ${select("action_history")}
 ORDER BY queued_at DESC, run_id DESC LIMIT ?3`)
			.bind(user.scope, device ?? null, device ? historyLimit : activityLimit)
			.all<
				RunRow & {
					email: string;
					queued_at: number;
					device_id: string;
					device_name: string;
					mac: string;
				}
			>();
	const now = Date.now();
	return results.map((row) => {
		const run = runView(row, now);
		return {
			...run,
			deviceId: row.device_id,
			deviceName: row.device_name,
			mac: row.mac,
			actor: row.email,
			queued: row.queued_at,
			started: row.run_started,
			finished: run.state === "failed" || run.state === "succeeded" ? row.run_reported : null,
		};
	});
}
