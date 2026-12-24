import { it, expect, vi } from "vite-plus/test";
import {
	admin,
	signed,
	config,
	confirmation,
	support,
	other,
	call,
	devices,
	enroll,
	runtime,
	present,
} from "./fixtures.ts";
import { sameTarget } from "../dashboard/batch.js";
import { canRun } from "../dashboard/state.js";
import { historyLimit, validCatalog } from "../src/operator.ts";

const revision = "A".repeat(26);
const items = [{ id: "inspect", label: "Check panel", type: "menu" }];
const actions = { revision, items };
const choiceInput = { action: "inspect", revision };
const report = { ...present, capabilities: [...present.capabilities, "actions-v1"], actions };

async function setup() {
	const { beat, path } = await enroll();
	expect((await call(beat, report, runtime)).status).toBe(200);
	return {
		beat,
		path,
		run: path + "/run",
		selection: await confirmation(support, choiceInput.action),
	};
}

it("registers only bounded choices, never code, paths, or ambiguous IDs", async () => {
	const { beat } = await setup();
	expect((await devices(support))[0].actions).toEqual(actions);
	for (const bad of [
		null,
		{ ...actions, script: "x" },
		{ revision, items: [...items, ...items] },
		{ revision, items: [{ id: "../shell", label: "X", type: "menu" }] },
		{ revision, items: [{ ...items[0], path: "/bin/true" }] },
		{ revision, items: [] },
		{ revision, items: [{ id: "one", label: "One", type: "unknown" }] },
		{
			revision,
			items: [
				{ id: "one", label: "One", type: "quick" },
				{ id: "two", label: "Two", type: "quick" },
			],
		},
		{ revision, items: [{ id: "one", label: "One" }] },
	]) {
		expect(validCatalog(bad)).toBe(false);
	}
	await call(
		beat,
		{ ...report, actions: { revision, items: [{ ...items[0], path: "/bin/true" }] } },
		runtime,
	);
	expect((await devices(support))[0].actions).toBeNull();
});

it("binds the write to the reviewed operator and device, independent of heartbeat and sign-in times", async () => {
	const { beat, path, run, selection } = await setup();
	expect((await call(run, choiceInput, support)).status).toBe(400);
	for (const jwt of [
		await signed(support, undefined, "another-subject"),
		await signed(admin, undefined, "sub-" + support),
	]) {
		expect((await call(run, selection, undefined, { "Cf-Access-Jwt-Assertion": jwt })).status).toBe(
			409,
		);
	}
	expect((await call(run, { ...selection, mac: "other" }, support)).status).toBe(409);
	await call(beat, { ...report, host: "new.local" }, runtime);
	expect((await call(run, selection, support)).status).toBe(409);
	const updated = { ...selection, host: "new.local" };
	expect((await call(path + "/rename", { name: "West panel", previous: "" }, admin)).status).toBe(
		200,
	);
	expect((await call(run, updated, support)).status).toBe(409);
	expect(await config.DB.prepare("SELECT count(*) AS n FROM action_runs").first("n")).toBe(0);
	expect(
		await config.DB.prepare("SELECT count(*) AS n FROM audit WHERE action LIKE 'action:%'").first(
			"n",
		),
	).toBe(0);
	const reviewed = await confirmation(support, choiceInput.action);
	await call(beat, { ...report, host: "new.local" }, runtime);
	const renewed = await signed(support, undefined, undefined, {
		iat: Math.floor(Date.now() / 1000),
	});
	expect(
		(await call(run, reviewed, undefined, { "Cf-Access-Jwt-Assertion": renewed })).status,
	).toBe(200);
});

it("requires a scoped operator, a current selection and an online approved device", async () => {
	const { run, selection } = await setup();
	expect((await call(run, selection, other)).status).toBe(409);
	expect((await call(run, { ...selection, args: [] }, support)).status).toBe(400);
	expect((await call(run, { ...selection, revision: "B".repeat(26) }, support)).status).toBe(409);
	expect((await call(run, { ...selection, action: "missing" }, support)).status).toBe(409);
	await config.DB.prepare("UPDATE devices SET last_seen=0").run();
	expect((await call(run, selection, support)).status).toBe(409);
	expect(
		await config.DB.prepare("SELECT count(*) AS n FROM audit WHERE action LIKE 'action:%'").first(
			"n",
		),
	).toBe(0);
});

it.each([true, false])("delivers once and records a bounded result (%s)", async (success) => {
	const { run, beat, selection } = await setup();
	expect((await call(run, selection, support)).status).toBe(200);
	expect((await call(run, await confirmation(admin, choiceInput.action), admin)).status).toBe(409);
	expect((await devices(support))[0].run?.state).toBe("queued");
	const [one, two] = await Promise.all([call(beat, report, runtime), call(beat, report, runtime)]);
	const replies = await Promise.all(
		[one, two].map((res) => res.json<{ data: { action?: { id: string } } }>()),
	);
	const deliveries = replies.flatMap((r) => (r.data.action ? [r.data.action] : []));
	expect(deliveries).toHaveLength(1);
	const id = deliveries[0].id;
	expect(deliveries[0]).toEqual({ ...choiceInput, id, expires_at_ms: expect.any(Number) });
	expect((await devices(admin))[0].run?.state).toBe("sent");
	await call(beat, { ...report, action_result: { id: crypto.randomUUID(), success } }, runtime);
	expect((await devices(support))[0].run?.state).toBe("sent");
	const updated = {
		...report,
		actions: { revision: "B".repeat(26), items },
		action_result: { id, success },
	};
	await call(beat, updated, runtime);
	await call(beat, updated, runtime);
	expect((await devices(support))[0].run).toMatchObject({
		label: "Check panel",
		state: success ? "succeeded" : "failed",
	});
	expect((await call(run, selection, support)).status).toBe(409);
	expect(
		(await call(run, { ...selection, revision: updated.actions.revision }, support)).status,
	).toBe(200);
	expect(
		await config.DB.prepare("SELECT count(*) AS n FROM audit WHERE lease_id=?").bind(id).first("n"),
	).toBe(3);
});

it("cancels queued actions after scope loss, catalog withdrawal or rejection", async () => {
	const { run, beat, path, selection } = await setup();
	const { data } = await (await call(run, selection, support)).json<{ data: { runId: string } }>();
	const checkCancellation = async () => {
		const cancelled = { id: data.runId, state: "cancelled", started: null, finished: null };
		expect(await (await call(path + "/history", undefined, admin)).json()).toMatchObject({
			data: expect.arrayContaining([expect.objectContaining(cancelled)]),
		});
		expect(await (await call("/api/operator/activity", undefined, admin)).json()).toMatchObject({
			data: { entries: expect.arrayContaining([expect.objectContaining(cancelled)]) },
		});
	};
	config.OPERATORS = JSON.stringify({ [admin]: { scope: "lab", admin: true } });
	expect(await (await call(beat, report, runtime)).json()).not.toHaveProperty("data.action");
	await checkCancellation();
	expect((await call(run, await confirmation(admin, choiceInput.action), admin)).status).toBe(200);
	await checkCancellation();
	await call(beat, present, runtime);
	expect((await devices(admin))[0].run?.state).toBe("cancelled");
	await call(beat, report, runtime);
	expect((await call(run, await confirmation(admin, choiceInput.action), admin)).status).toBe(200);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect(await config.DB.prepare("SELECT state FROM action_runs").first("state")).toBe("cancelled");
});

it("refuses pickup when the heartbeat starts before expiry but D1 claims too late", async () => {
	const { run, beat, selection } = await setup();
	expect((await call(run, selection, support)).status).toBe(200);
	const expired = Date.now() - 100;
	await config.DB.prepare("UPDATE action_runs SET expires=?").bind(expired).run();
	const clock = vi.spyOn(Date, "now").mockReturnValue(expired - 100);
	try {
		const response = await call(beat, report, runtime);
		expect(response.status).toBe(200);
		expect((await response.json<{ data: object }>()).data).not.toHaveProperty("action");
	} finally {
		clock.mockRestore();
	}
	expect((await devices(support))[0].run?.state).toBe("expired");
	expect(
		await config.DB.prepare("SELECT 1 FROM audit WHERE action='action-sent'").first(),
	).toBeNull();
});

it("keeps the dispatched job available for late feedback until the device offers actions again", async () => {
	const { run, beat, selection } = await setup();
	const timed = { ...report, actions: { revision, items: [{ ...items[0], timeout: 90 }] } };
	await call(beat, timed, runtime);
	const {
		data: { runId },
	} = await (await call(run, selection, support)).json<{ data: { runId: string } }>();
	expect(await (await call(beat, timed, runtime)).json()).toMatchObject({
		data: { action: { id: runId } },
	});
	// The 90-second job and reporting grace have elapsed, but the device still appears online.
	await config.DB.batch([
		config.DB.prepare("UPDATE devices SET last_seen=last_seen-181000"),
		config.DB.prepare(
			"UPDATE action_runs SET started=started-181000,queued_at=queued_at-181000,expires=expires-181000",
		),
	]);
	const [device] = await devices(support);
	expect(device).toMatchObject({
		online: true,
		actions: null,
		run: { id: runId, state: "unconfirmed" },
	});
	expect(canRun(device)).toBe(false);
	expect((await call(run, selection, support)).status).toBe(409);
	await call(
		beat,
		{
			...timed,
			actions: undefined,
			action_progress: { id: runId, state: "succeeded", exit_code: 0 },
		},
		runtime,
	);
	expect((await devices(support))[0]).toMatchObject({
		actions: null,
		run: { id: runId, state: "succeeded", exitCode: 0 },
	});
	expect((await call(run, selection, support)).status).toBe(409);
	const next = { ...timed.actions, revision: "B".repeat(26) };
	await call(beat, { ...timed, actions: next }, runtime);
	expect((await call(run, { ...selection, revision: next.revision }, support)).status).toBe(200);
});

it("preserves equivalent catalogs across list refresh, confirmation and pickup", async () => {
	const { run, beat, selection } = await setup();
	const item = { ...items[0], timeout: 90 };
	const timed = { ...report, actions: { revision, items: [item] } };
	const reordered = {
		...report,
		actions: {
			items: [{ timeout: 90, type: item.type, label: item.label, id: item.id }],
			revision,
		},
	};
	await call(beat, timed, runtime);
	const [before] = await devices(support);
	await call(beat, reordered, runtime);
	expect(sameTarget(before, (await devices(support))[0])).toBe(true);
	expect((await call(run, selection, support)).status).toBe(200);
	expect(await (await call(beat, timed, runtime)).json()).toHaveProperty("data.action");
});

it.each([
	{ revision: "B".repeat(26), items },
	{ revision, items: [{ ...items[0], label: "Other label" }] },
	{ revision, items: [{ ...items[0], timeout: 90 }] },
])("cancels a queued choice when the catalog changes (%j)", async (changed) => {
	const { run, beat, selection } = await setup();
	expect((await call(run, selection, support)).status).toBe(200);
	expect(
		await (await call(beat, { ...report, actions: changed }, runtime)).json(),
	).not.toHaveProperty("data.action");
	expect((await devices(support))[0].run?.state).toBe("cancelled");
});

it("never silently retries a dropped response", async () => {
	const { run, beat, selection } = await setup();
	await call(run, selection, support);
	await call(beat, report, runtime);
	await config.DB.prepare("UPDATE action_runs SET expires=0").run();
	expect((await devices(support))[0].run?.state).toBe("unconfirmed");
	expect((await call(run, selection, support)).status).toBe(409);
	expect(
		(await (await call(beat, report, runtime)).json<{ data: object }>()).data,
	).not.toHaveProperty("action");
	expect((await call(run, selection, support)).status).toBe(200);
});

it("routes quick and menu choices through one scoped registry and request slot", async () => {
	const { beat, path } = await enroll();
	const fast = { id: "pulse", label: "Flash LEDs", type: "quick" };
	const mixed = { ...report, actions: { revision, items: [fast, ...items] } };
	await call(beat, mixed, runtime);
	expect((await devices(support))[0].actions).toEqual(mixed.actions);
	const request = await confirmation(support, fast.id);
	const run = path + "/run";
	expect((await call(run, request, other)).status).toBe(409);
	expect((await call(run, request, support)).status).toBe(200);
	expect((await call(run, await confirmation(admin, choiceInput.action), admin)).status).toBe(409);
	const response = await call(beat, mixed, runtime);
	expect(await response.json()).toMatchObject({ data: { action: { action: fast.id, revision } } });
	expect((await devices(support))[0].run).toMatchObject({ label: fast.label, state: "sent" });
	expect((await call(path + "/flash", {}, admin)).status).toBe(404);
	expect((await call(path + "/stop", {}, admin)).status).toBe(404);
});

it.each(["succeeded", "failed"])(
	"ties asynchronous %s to one delivery and archives it",
	async (state) => {
		const { beat, path, run, selection } = await setup();
		const choice = { ...items[0], timeout: 3600 };
		for (const timeout of [0, 89, 100000, 1.2, "3600"])
			expect(validCatalog({ revision, items: [{ ...choice, timeout }] })).toBe(false);
		const first = { ...report, actions: { revision, items: [choice] } };
		await call(beat, first, runtime);
		const ack = await (await call(run, selection, support)).json<{ data: { runId: string } }>();
		const id = ack.data.runId;
		expect(await (await call(beat, first, runtime)).json()).toMatchObject({
			data: { action: { id } },
		});
		const next = { ...report, actions: { revision: "C".repeat(26), items: [choice] } };
		const progress = { id, state: "running", message: "Updating indexes", percent: 0 };
		for (const bad of [
			{ ...progress, id: crypto.randomUUID() },
			{ ...progress, message: "bad\noutput" },
			{ id, state: "succeeded", exit_code: 2 },
			{ ...progress, state: "succeeded", percent: 100 },
			...[-1, 101, "0", 0.5, null, true].map((percent) => ({ ...progress, percent })),
		]) {
			await call(
				beat,
				{ ...next, action_progress: bad, action_result: { id, success: true } },
				runtime,
			);
			expect((await devices(support))[0].run?.state).toBe("sent");
		}
		await call(beat, { ...next, action_progress: progress }, runtime);
		expect((await devices(support))[0].run).toMatchObject({
			tracked: true,
			busy: true,
			...progress,
		});
		const sample = { ...progress, message: "Installing", percent: 63 };
		for (const update of [sample, progress, { id, state: "running", message: "Installing" }]) {
			await call(beat, { ...next, action_progress: update }, runtime);
			expect((await devices(support))[0].run).toMatchObject(sample);
		}
		expect(await (await call(path + "/history", undefined, admin)).json()).toMatchObject({
			data: [sample],
		});
		expect(await (await call("/api/operator/activity", undefined, support)).json()).toMatchObject({
			data: { entries: [sample] },
		});
		await call(beat, { ...next, action_progress: { ...sample, percent: 100 } }, runtime);
		expect((await devices(support))[0].run).toMatchObject({
			state: "running",
			percent: 100,
			busy: true,
		});
		await config.DB.prepare("UPDATE action_runs SET reported=reported-100000").run();
		expect((await devices(support))[0].run).not.toHaveProperty("percent");
		expect((await devices(support))[0].run).toMatchObject({ busy: true, state: "unconfirmed" });
		const second = { ...selection, revision: next.actions.revision };
		expect((await call(run, second, support)).status).toBe(409);
		const code = state === "failed" ? 100 : 0;
		const final = { id, state, message: "Final result", exit_code: code };
		for (const update of [final, final, progress]) {
			const reply = await call(
				beat,
				{ ...next, actions: undefined, action_progress: update },
				runtime,
			);
			expect(await reply.json()).not.toHaveProperty("data.action");
		}
		expect((await devices(support))[0].actions).toBeNull();
		expect((await call(run, second, support)).status).toBe(409);
		await call(beat, next, runtime);
		expect((await devices(support))[0].run).toMatchObject({ id, state, exitCode: code });
		expect((await devices(support))[0].run).not.toHaveProperty("percent");
		expect((await call(run, second, support)).status).toBe(200);
		expect((await devices(support))[0].run).not.toHaveProperty("percent");
		const history = async (actor: string) =>
			(await (await call(path + "/history", undefined, actor)).json<{ data: unknown[] }>()).data;
		expect(await history(other)).toEqual([]);
		expect(await history(admin)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id,
					state,
					actor: support,
					started: expect.any(Number),
					finished: expect.any(Number),
					exitCode: code,
				}),
			]),
		);
		expect(
			await config.DB.prepare("SELECT count(*) AS n FROM audit WHERE lease_id=?")
				.bind(id)
				.first("n"),
		).toBe(3);
		await call(path + "/reject", {}, admin);
		expect(await history(support)).toEqual([]);
	},
);

it("bounds history and keeps newer actions separate after a reporting timeout", async () => {
	const { run, beat, path, selection } = await setup();
	const timed = { ...report, actions: { revision, items: [{ ...items[0], timeout: 600 }] } };
	await call(beat, timed, runtime);
	let previous = "";
	for (let i = 0; i < historyLimit + 2; i++) {
		const response = await call(run, selection, support);
		expect(response.status).toBe(200);
		const {
			data: { runId },
		} = await response.json<{ data: { runId: string } }>();
		await call(beat, timed, runtime);
		await call(
			beat,
			{ ...timed, action_progress: { id: previous, state: "running", percent: 80 } },
			runtime,
		);
		await call(beat, { ...timed, action_progress: { id: previous, state: "succeeded" } }, runtime);
		expect((await devices(admin))[0].run?.state).toBe("sent");
		await call(beat, { ...timed, action_progress: { id: runId, state: "unconfirmed" } }, runtime);
		expect((await devices(admin))[0].run?.state).toBe("unconfirmed");
		previous = runId;
	}
	const history = await (
		await call(path + "/history", undefined, support)
	).json<{ data: { id: string }[] }>();
	expect(history.data).toHaveLength(historyLimit);
	expect(history.data[0].id).toBe(previous);
	expect(await config.DB.prepare("SELECT count(*) AS n FROM action_history").first("n")).toBe(
		historyLimit - 1,
	);
});

it("lists live and archived actions across approved devices only in the sign-in scope", async () => {
	const endpoint = "/api/operator/activity";
	const feed = async (as: string) =>
		(
			await (
				await call(endpoint, undefined, as)
			).json<{ data: import("../src/operator.ts").Activity }>()
		).data;
	const { run, path, selection } = await setup();
	expect((await call(endpoint)).ok).toBe(false);
	expect((await feed(support)).entries).toEqual([]);
	const ack = await (await call(run, selection, support)).json<{ data: { runId: string } }>();
	const second = crypto.randomUUID();
	const archived = crypto.randomUUID();
	await config.DB.prepare(
		"INSERT INTO devices(id,mac,name,display_name,status,scope,last_seen) VALUES (?,?,'unit2','Door 2','approved','lab',?)",
	)
		.bind(second, "12:34:56:78:90:ab", Date.now())
		.run();
	await config.DB.prepare(
		"INSERT INTO action_history(id,device_id,scope,email,label,state,choice_type,timeout,queued_at,started,reported,expires,message,exit_code) VALUES (?,?,'lab',?,'Upgrade','failed','menu',3600,10,12,2012,5000,'Install failed',100)",
	)
		.bind(archived, second, admin)
		.run();
	expect(await feed(support)).toMatchObject({
		scope: "lab",
		email: support,
		entries: [
			{
				id: ack.data.runId,
				deviceId: path.split("/").pop(),
				label: "Check panel",
				state: "queued",
				actor: support,
			},
			{
				id: archived,
				deviceId: second,
				deviceName: "Door 2",
				state: "failed",
				actor: admin,
				exitCode: 100,
				message: "Install failed",
			},
		],
	});
	expect((await feed(other)).entries).toEqual([]);
	await config.DB.prepare("UPDATE devices SET scope='store' WHERE id=?").bind(second).run();
	expect((await feed(other)).entries).toEqual([]);
	expect((await feed(admin)).entries).toHaveLength(1);
	await call(path + "/reject", {}, admin);
	expect((await feed(admin)).entries).toEqual([]);
});
