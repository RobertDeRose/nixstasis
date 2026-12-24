import { it, expect } from "vite-plus/test";
import { call, devices, enroll, admin, support, other, runtime, present } from "./fixtures.ts";

type Update = { revision: string; name: string };
async function setup() {
	const { path, beat } = await enroll();
	const rename = async (name: string, previous = "", actor = admin) =>
		call(
			path + "/rename",
			{ name, previous, nameRevision: (await devices(admin))[0].nameRevision },
			actor,
		);
	const poll = async (name_result?: unknown, capable = true) => {
		const res = await call(
			beat,
			{
				...present,
				capabilities: [...present.capabilities, ...(capable ? ["display-name-v1"] : [])],
				name_result,
			},
			runtime,
		);
		expect(res.status).toBe(200);
		return (await res.json<{ data: { rename?: Update } }>()).data;
	};
	const status = async () => (await devices(support))[0].nameSync;
	return { rename, poll, status, beat, path };
}
it("never backfills existing aliases or sends extra fields to strict legacy clients", async () => {
	const { rename, poll, status } = await setup();
	expect(await status()).toBeNull();
	expect((await rename("Bench")).status).toBe(200);
	expect(await poll(undefined, false)).not.toHaveProperty("rename");
	expect(await poll()).not.toHaveProperty("rename");
	expect(await status()).toBe("ready");
	expect((await rename("Bench", "Bench")).status).toBe(200);
	expect((await poll()).rename?.name).toBe("Bench");
	expect(await poll(undefined, false)).not.toHaveProperty("rename");
	expect(await status()).toBeNull();
	expect(await poll()).not.toHaveProperty("rename");
});
it("sends only the newest authorized change and binds acknowledgements to that revision", async () => {
	const { rename, poll, status, beat } = await setup();
	await poll();
	expect((await rename("Denied", "", other)).status).toBe(409);
	expect(await poll()).not.toHaveProperty("rename");
	expect((await rename("West", "", support)).status).toBe(200);
	expect(await status()).toBe("pending");
	const first = (await poll()).rename!;
	expect(first.name).toBe("West");
	expect((await poll()).rename).toEqual(first);
	const last = "R&D – North";
	await rename(last, "West");
	const latest = (await poll({ revision: first.revision, success: true })).rename!;
	expect(latest.name).toBe(last);
	expect(latest.revision).not.toBe(first.revision);
	expect((await poll({ revision: latest.revision, success: "yes" })).rename).toEqual(latest);
	const result = { revision: latest.revision, success: true };
	expect(
		(
			await call(
				beat,
				{ ...present, capabilities: ["display-name-v1"], name_result: result },
				"Bearer " + "z".repeat(43),
			)
		).status,
	).toBe(403);
	expect(await status()).toBe("pending");
	expect(await poll(result)).not.toHaveProperty("rename");
	expect(await status()).toBe("applied");
	expect(await poll({ ...result, success: false })).not.toHaveProperty("rename");
	expect(await status()).toBe("applied");
});
it("allows explicit retry after failure and distinguishes reset from no change", async () => {
	const { rename, poll, status } = await setup();
	await poll();
	await rename("East");
	const first = (await poll()).rename!;
	expect(await poll({ revision: first.revision, success: false })).not.toHaveProperty("rename");
	expect(await status()).toBe("failed");
	expect(await poll()).not.toHaveProperty("rename");
	await rename("East", "East");
	const retry = (await poll()).rename!;
	expect(retry.revision).not.toBe(first.revision);
	await rename("", "East");
	const reset = (await poll()).rename!;
	expect(reset.name).toBe("");
	expect(await poll({ revision: reset.revision, success: true })).not.toHaveProperty("rename");
	expect(await status()).toBe("applied");
});

it("rejects saves across opt-in changes and concurrent retries of the same name", async () => {
	const { path, poll, rename, status } = await setup();
	const save = (nameRevision?: unknown, previous = "") =>
		call(path + "/rename", { name: "East", previous, nameRevision }, admin);
	await poll();
	expect((await save()).status).toBe(409);
	expect((await save(null)).status).toBe(409);
	expect((await save("bogus")).status).toBe(400);
	expect(await status()).toBe("ready");
	expect((await rename("East")).status).toBe(200);
	const stale = (await devices(admin))[0].nameRevision;
	expect((await rename("East", "East")).status).toBe(200);
	expect((await save(stale, "East")).status).toBe(409);
	const latest = (await devices(admin))[0].nameRevision;
	await poll(undefined, false);
	expect((await save(latest, "East")).status).toBe(409);
	await poll();
	expect((await save(latest, "East")).status).toBe(409);
	expect(await status()).toBe("ready");
});
it("allows a fresh explicit reset after losing and restoring the handler", async () => {
	const { poll, rename } = await setup();
	await poll();
	await rename("West");
	await rename("", "West");
	await poll(undefined, false);
	expect(await poll()).not.toHaveProperty("rename");
	expect((await rename("")).status).toBe(200);
	expect((await poll()).rename?.name).toBe("");
});
