import { expect, it, vi } from "vite-plus/test";
import {
	api,
	call,
	config,
	signed,
	admin,
	other,
	enroll,
	identifying,
	quick,
	present,
	runtime,
} from "./fixtures.ts";
import { provision } from "../src/broker.ts";
import { sweep } from "../src/leases.ts";
import { prepare } from "../src/spares.ts";
import type { Snapshot } from "../src/operator.ts";
import { runInput } from "../dashboard/state.js";

const member = "member@example.com";
const group = "a6bb6f1d-7f27-42c0-b8cb-1450b59e7e53";
const unrelated = "c37d8964-5d90-4999-8099-f341b6369053";

async function headers(custom: unknown, email = member, audience?: string) {
	return { "Cf-Access-Jwt-Assertion": await signed(email, audience, undefined, { custom }) };
}

it("allows a single signed group match without elevating existing operator permissions", async () => {
	config.OPERATOR_GROUPS = { [group]: "lab" };
	for (const custom of [
		{ groups: [group, unrelated] },
		{ oidc_fields: { groups: [group] } },
		{ groups: group },
	]) {
		const result = await call(api, undefined, undefined, await headers(custom));
		expect(result.status).toBe(200);
		expect(await result.json()).toMatchObject({
			data: { scope: "lab", admin: false, ssh: false, email: member },
		});
	}
	for (const [email, scope, isAdmin] of [
		[admin, "lab", true],
		[other, "store", false],
	] as const) {
		const result = await call(api, undefined, undefined, await headers({ groups: [group] }, email));
		expect(await result.json()).toMatchObject({ data: { scope, admin: isAdmin } });
	}
});

it("rejects missing, unrelated, partial, ambiguous, unverified and disabled group access", async () => {
	config.OPERATOR_GROUPS = { [group]: "lab", [unrelated]: "store" };
	for (const custom of [
		undefined,
		{},
		{ groups: ["lab"] },
		{ groups: [group + "extra"] },
		{ groups: [{ id: group }] },
		{ groups: [group, unrelated] },
	]) {
		expect((await call(api, undefined, undefined, await headers(custom))).status).toBe(403);
	}
	const valid = await headers({ groups: [group] });
	expect(
		(await call(api, undefined, undefined, await headers({ groups: [group] }, member, "other")))
			.status,
	).toBe(401);
	expect((await call(api, undefined, member, { "X-Groups": group })).status).toBe(403);
	config.OPERATOR_GROUPS = {};
	expect((await call(api, undefined, undefined, valid)).status).toBe(403);
	config.OPERATOR_GROUPS = { [group]: "lab" };
	config.OPERATORS = "invalid";
	expect((await call(api, undefined, undefined, valid)).status).toBe(503);
});

it("lets group operators rename approved devices only in their current scope", async () => {
	config.OPERATOR_GROUPS = { [group]: "lab" };
	const { path, beat } = await enroll();
	const h = await headers({ groups: [group] });
	const heartbeat = { ...present, capabilities: [...present.capabilities, "display-name-v1"] };
	await call(beat, heartbeat, runtime);
	const { data } = await (await call(api, undefined, undefined, h)).json<{ data: Snapshot }>();
	const { nameRevision } = data.devices[0];
	expect(nameRevision).toBeTruthy();
	const submit = () =>
		call(path + "/rename", { name: "East door", previous: "", nameRevision }, undefined, h);
	config.OPERATOR_GROUPS = { [group]: "store" };
	expect((await submit()).status).toBe(409);
	expect(await (await call(beat, heartbeat, runtime)).json()).not.toHaveProperty("data.rename");
	config.OPERATOR_GROUPS = { [group]: "lab" };
	expect((await submit()).status).toBe(200);
	expect(await (await call(beat, heartbeat, runtime)).json()).toMatchObject({
		data: { rename: { name: "East door" } },
	});
});

it("keeps enrollment, key pinning and SSH unavailable to group operators", async () => {
	config.OPERATOR_GROUPS = { [group]: "lab" };
	const { path } = await enroll();
	const h = await headers({ groups: [group] });
	for (const action of ["approve", "reject", "pin-ssh", "terminal", "ssh"]) {
		expect((await call(path + "/" + action, {}, undefined, h)).status, action).toBe(403);
	}
});

it.each([false, true])(
	"keeps group web access until the signed deadline and cleans up after a scope change, prepared: %s",
	async (prepared) => {
		config.OPERATOR_GROUPS = { [group]: "lab" };
		const { beat, path } = await enroll();
		const h = await headers({ groups: [group] });
		if (prepared) {
			const actual = await vi.importActual<typeof import("../src/spares.ts")>("../src/spares.ts");
			vi.mocked(prepare).mockImplementationOnce(actual.prepare);
			await call(api, undefined, undefined, h);
			await sweep(config);
		}
		expect((await call(path + "/open", {}, undefined, h)).status).toBe(200);
		expect(provision).toHaveBeenCalledOnce();
		await sweep(config);
		const row = await config.DB.prepare(
			"SELECT id,access_group,group_expires,expires FROM leases",
		).first();
		expect(row?.access_group).toBe(group);
		expect(row?.expires).toBe(row?.group_expires);
		expect(await (await call(beat, present, runtime)).json()).toMatchObject({
			data: { remote_access_lease_id: row?.id },
		});
		config.OPERATOR_GROUPS = { [group]: "store" };
		await sweep(config);
		expect(await config.DB.prepare("SELECT id FROM leases").first()).toBeNull();
	},
);

async function queueGroupAction(h: Record<string, string>) {
	config.OPERATOR_GROUPS = { [group]: "lab" };
	const { beat, path } = await enroll();
	await call(beat, identifying, runtime);
	const { data } = await (await call(api, undefined, undefined, h)).json<{ data: Snapshot }>();
	const input = runInput(data, data.devices[0], quick.action);
	expect((await call(path + "/run", input, undefined, h)).status).toBe(200);
	return { beat, path };
}

it("delivers a group action to the intended device while authorized", async () => {
	const { beat } = await queueGroupAction(await headers({ groups: [group] }));
	expect(await (await call(beat, identifying, runtime)).json()).toHaveProperty("data.action");
});

it("ends action pickup when a group assertion expires before the 90-second window", async () => {
	const exp = Math.floor(Date.now() / 1000) + 30;
	const assertion = await signed(member, undefined, undefined, {
		custom: { groups: [group] },
		exp,
	});
	const { beat } = await queueGroupAction({ "Cf-Access-Jwt-Assertion": assertion });
	const expires = await config.DB.prepare("SELECT expires FROM action_runs").first("expires");
	expect(expires).toBe(exp * 1000);

	const clock = vi.spyOn(Date, "now").mockReturnValue(exp * 1000 + 1);
	try {
		const response = await call(beat, identifying, runtime);
		expect(response.status).toBe(200);
		expect(await response.json()).not.toHaveProperty("data.action");
		expect(
			await config.DB.prepare("SELECT 1 FROM audit WHERE action='action-sent'").first(),
		).toBeNull();
	} finally {
		clock.mockRestore();
	}
});

it("withdraws group grants and cancels queued actions after the mapping is removed", async () => {
	const h = await headers({ groups: [group] });
	const { beat, path } = await queueGroupAction(h);
	expect((await call(path + "/open", {}, undefined, h)).status).toBe(200);
	config.OPERATOR_GROUPS = {};
	expect(await (await call(beat, identifying, runtime)).json()).toEqual({ data: { commands: [] } });
	expect(await config.DB.prepare("SELECT state FROM action_runs").first("state")).toBe("cancelled");
});
