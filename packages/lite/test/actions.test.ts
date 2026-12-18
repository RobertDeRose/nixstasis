import { it, expect } from "vite-plus/test";
import {
	admin,
	config,
	support,
	other,
	call,
	devices,
	enroll,
	runtime,
	present,
} from "./fixtures.ts";
import { validCatalog } from "../src/operator.ts";

const revision = "A".repeat(26);
const items = [{ id: "inspect", label: "Check panel", type: "menu" }];
const actions = { revision, items };
const selection = { action: "inspect", revision };
const report = { ...present, capabilities: [...present.capabilities, "actions-v1"], actions };

async function setup() {
	const { beat, path } = await enroll();
	expect((await call(beat, report, runtime)).status).toBe(200);
	return { beat, path, run: path + "/run" };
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

it("requires a scoped operator, a current selection and an online approved device", async () => {
	const { run } = await setup();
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
	const { run, beat } = await setup();
	expect((await call(run, selection, support)).status).toBe(200);
	expect((await call(run, selection, admin)).status).toBe(409);
	expect((await devices(support))[0].run?.state).toBe("queued");
	const [one, two] = await Promise.all([call(beat, report, runtime), call(beat, report, runtime)]);
	const replies = await Promise.all(
		[one, two].map((res) => res.json<{ data: { action?: { id: string } } }>()),
	);
	const deliveries = replies.flatMap((r) => (r.data.action ? [r.data.action] : []));
	expect(deliveries).toHaveLength(1);
	const id = deliveries[0].id;
	expect(deliveries[0]).toEqual({ ...selection, id, expires_at_ms: expect.any(Number) });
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
	expect((await devices(support))[0].run).toEqual({
		label: "Check panel",
		state: success ? "succeeded" : "failed",
	});
	expect((await call(run, selection, support)).status).toBe(409);
	expect(
		(await call(run, { action: "inspect", revision: updated.actions.revision }, support)).status,
	).toBe(200);
	expect(
		await config.DB.prepare("SELECT count(*) AS n FROM audit WHERE lease_id=?").bind(id).first("n"),
	).toBe(3);
});

it("cancels queued actions after scope loss, catalog withdrawal or rejection", async () => {
	const { run, beat, path } = await setup();
	await call(run, selection, support);
	config.OPERATORS = JSON.stringify({ [admin]: { scope: "lab", admin: true } });
	await call(beat, report, runtime);
	expect((await devices(admin))[0].run?.state).toBe("cancelled");
	expect((await call(run, selection, admin)).status).toBe(200);
	await call(beat, present, runtime);
	expect((await devices(admin))[0].run?.state).toBe("cancelled");
	await call(beat, report, runtime);
	expect((await call(run, selection, admin)).status).toBe(200);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect(await config.DB.prepare("SELECT state FROM action_runs").first("state")).toBe("cancelled");
});

it("never silently retries a dropped response", async () => {
	const { run, beat } = await setup();
	await call(run, selection, support);
	await call(beat, report, runtime);
	await config.DB.prepare("UPDATE action_runs SET expires=0").run();
	expect((await devices(support))[0].run?.state).toBe("unconfirmed");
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
	const request = { action: fast.id, revision };
	const run = path + "/run";
	expect((await call(run, request, other)).status).toBe(409);
	expect((await call(run, request, support)).status).toBe(200);
	expect((await call(run, selection, admin)).status).toBe(409);
	const response = await call(beat, mixed, runtime);
	expect(await response.json()).toMatchObject({ data: { action: request } });
	expect((await devices(support))[0].run).toEqual({ label: fast.label, state: "sent" });
	expect((await call(path + "/flash", {}, admin)).status).toBe(404);
	expect((await call(path + "/stop", {}, admin)).status).toBe(404);
});
