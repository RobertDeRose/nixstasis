import { exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	admin,
	api,
	call,
	config,
	confirmation,
	devices,
	edKey,
	enroll,
	ephemeral,
	identifying,
	quick,
	runtime,
	sshFixture,
	sshOperator,
	sshReport,
	support,
} from "./fixtures.ts";
// Loads the Worker, so it must follow the mocks in the fixtures.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { provision, retire } from "../src/broker.ts";
import { reportLimit } from "../src/checkin.ts";
import { lock, sweep } from "../src/leases.ts";

const address = { "CF-Connecting-IP": "203.0.113.25" };
const upgrade = { ...address, Upgrade: "websocket" };
const report = {
	...identifying,
	capabilities: [...identifying.capabilities, "display-name-v1"],
	uplink: { ip: "172.20.30.15", interface: "eth0" },
};
const wake = { wake: true };

/** Applies this test's settings to the object, which the runtime starts with the plain bindings. */
const configure = (id: string) =>
	runInDurableObject(exports.DeviceSocket.getByName(id), (device) => {
		Object.assign((device as unknown as { env: Env }).env, config);
	});

/** Opens an approved device's socket and collects what the Worker sends. */
async function connect(id: string, headers: Record<string, string> = {}) {
	await configure(id);
	const res = await call(`/api/v1/devices/${id}/socket`, undefined, runtime, {
		...upgrade,
		...headers,
	});
	expect(res.status).toBe(101);
	const ws = res.webSocket!;
	const messages: unknown[] = [];
	ws.addEventListener("message", ({ data }) => {
		messages.push(JSON.parse(data as string));
	});
	const closed = new Promise<{ code: number; reason: string }>((resolve) =>
		ws.addEventListener("close", ({ code, reason }) => resolve({ code, reason })),
	);
	ws.accept();
	const next = () => vi.waitUntil(() => messages.shift(), { timeout: 2000, interval: 5 });
	const send = async (data: unknown) => {
		ws.send(typeof data === "string" || data instanceof ArrayBuffer ? data : JSON.stringify(data));
		return next();
	};
	return { ws, closed, messages, next, send };
}

afterEach(() => vi.restoreAllMocks());

it("upgrades only an approved device with its runtime credential", async () => {
	const { id, path } = await enroll();
	const at = `/api/v1/devices/${id}/socket`;
	const status = async (as?: string, headers: Record<string, string> = upgrade) =>
		(await call(at, undefined, as, headers)).status;
	expect(await status(runtime, address)).toBe(426);
	expect(await status(undefined)).toBe(401);
	expect(await status("Bearer " + "z".repeat(43))).toBe(403);
	expect(await status(admin)).toBe(401);
	expect((await call(at, {}, runtime, upgrade)).status).toBe(404);
	expect(await status(runtime)).toBe(101);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect(await status(runtime)).toBe(403);
});

it("ignores an identity that the client claims in a header", async () => {
	const { id } = await enroll();
	const claimed = JSON.stringify({ id: crypto.randomUUID(), token: "claimed", ip: null });
	const { send } = await connect(id, { "X-Lite-Reporter": claimed });
	expect(await send(report)).toEqual({ data: { commands: [] } });
});

it("answers a report over the socket exactly as over HTTP", async () => {
	const { id, path, beat } = await enroll();
	const { send, next } = await connect(id);
	expect(await send(report)).toEqual({ data: { commands: [] } });
	expect((await devices(support))[0]).toMatchObject({ online: true, uplink: report.uplink });
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	expect(await next()).toEqual(wake);
	const overSocket = await send(report);
	const overHTTP = await (await call(beat, report, runtime, address)).json();
	expect(overSocket).toMatchObject({ data: { remote_access_provider: "cloudflare" } });
	expect(overSocket).toEqual(overHTTP);
});

it("writes nothing for an unchanged report over the socket", async () => {
	const { id } = await enroll();
	const { send } = await connect(id);
	const row = () => config.DB.prepare("SELECT * FROM devices").first();
	await send(report);
	const before = await row();
	for (let i = 0; i < 3; i++) await send(report);
	expect(await row()).toEqual(before);
});

it("keeps a device online whatever restarts its idle interval", async () => {
	const { id } = await enroll();
	const { send } = await connect(id);
	const start = Date.now() + 10_000;
	const at = async (seconds: number, run: () => Promise<unknown>) => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(start + seconds * 1000);
		await run();
		clock.mockRestore();
	};
	const seen = () => config.DB.prepare("SELECT last_seen FROM devices").first("last_seen");
	await at(0, () => send(report));
	await at(29, () => send(report));
	expect(await seen()).toBe(start);
	// The next idle report can follow five minutes after the one that was not recorded.
	await at(29 + 300, async () => expect((await devices(support))[0].online).toBe(true));
	await at(30, () => send(report));
	expect(await seen()).toBe(start + 30_000);
});

it("wakes the device for each change that it must apply", async () => {
	const { id, path, beat } = await enroll();
	const { send, next, messages } = await connect(id);
	await send(report);
	const { nameRevision } = (await devices(admin))[0];
	const change = async (operation: string, input: object, as = support) => {
		expect((await call(`${path}/${operation}`, input, as)).status).toBe(200);
		expect(await next()).toEqual(wake);
	};
	await change("rename", { name: "West", previous: "", nameRevision }, admin);
	await change("run", await confirmation(support, quick.action));
	await change("open", {});
	const lease = (await devices(support))[0].session?.id;
	await change("close", { lease });
	await change("open", {});
	await config.DB.prepare("UPDATE leases SET expires=0").run();
	await sweep(config);
	expect(await next()).toEqual(wake);
	expect(await (await call(beat, report, runtime, address)).json()).not.toHaveProperty(
		"data.remote_access_lease_id",
	);
	expect(messages).toEqual([]);
});

/** Connects a pinned device that offers a browser terminal. */
async function connectTerminal() {
	const { id, path, fingerprint } = await sshFixture();
	expect((await call(path + "/pin-ssh", { fingerprint }, admin)).status).toBe(200);
	const offer = {
		...sshReport,
		capabilities: [...sshReport.capabilities, "browser-ssh-v1"],
		terminal_key: ephemeral,
	};
	const socket = await connect(id);
	await socket.send(offer);
	const device = async () => (await devices(sshOperator))[0];
	const stop = async () =>
		call(path + "/close", { lease: (await device()).session?.id }, sshOperator);
	return { ...socket, path, offer, device, stop };
}

it("offers the terminal again after a stop that finishes before the device takes the session", async () => {
	const { path, offer, device, stop, send, next, messages } = await connectTerminal();
	expect((await call(path + "/terminal", {}, sshOperator)).status).toBe(200);
	expect(await next()).toEqual(wake);
	const teardown = Promise.withResolvers<void>();
	vi.mocked(retire).mockReturnValueOnce(teardown.promise);
	const stopped = stop();
	expect(await next()).toEqual(wake);
	expect(await send(offer)).toEqual({ data: { commands: [] } });
	teardown.resolve();
	expect((await stopped).status).toBe(200);
	expect(await next()).toEqual(wake);
	expect((await device()).ssh?.terminal).toBeUndefined();
	await send(offer);
	expect(await device()).toMatchObject({ session: null, ssh: { terminal: true } });
	expect((await call(path + "/terminal", {}, sshOperator)).status).toBe(200);
	expect(await next()).toEqual(wake);
	expect(messages).toEqual([]);
});

it("offers the terminal again after the sweep finishes a stop during setup", async () => {
	const { path, offer, device, stop, send, next } = await connectTerminal();
	const setup = Promise.withResolvers<void>();
	vi.mocked(provision).mockReturnValueOnce(setup.promise as never);
	const opened = call(path + "/terminal", {}, sshOperator);
	await vi.waitUntil(async () => (await device()).session);
	expect((await stop()).status).toBe(200);
	expect(await next()).toEqual(wake);
	await send(offer);
	setup.reject(new Error("Session cancelled"));
	expect((await opened).status).toBe(502);
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + lock + 1000);
	await sweep(config);
	clock.mockRestore();
	expect(await next()).toEqual(wake);
	await send(offer);
	expect(await device()).toMatchObject({ session: null, ssh: { terminal: true } });
});

it("keeps a fresh terminal key that arrives before the cleanup ends", async () => {
	const { path, offer, device, stop, send, next, messages } = await connectTerminal();
	expect((await call(path + "/terminal", {}, sshOperator)).status).toBe(200);
	expect(await next()).toEqual(wake);
	const teardown = Promise.withResolvers<void>();
	vi.mocked(retire).mockReturnValueOnce(teardown.promise);
	const stopped = stop();
	expect(await next()).toEqual(wake);
	await send({ ...offer, terminal_key: edKey(3) });
	teardown.resolve();
	expect((await stopped).status).toBe(200);
	expect((await device()).ssh?.terminal).toBe(true);
	expect(messages).toEqual([]);
});

it("closes a revoked device's socket at once", async () => {
	const { id, path } = await enroll();
	const { closed, messages } = await connect(id);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect(await closed).toEqual({ code: 4403, reason: "Device is not approved" });
	expect(messages).toEqual([]);
});

it("refuses the next report when a revocation did not reach the socket", async () => {
	const { id } = await enroll();
	const { ws, closed, messages } = await connect(id);
	await config.DB.prepare("UPDATE devices SET status='rejected'").run();
	ws.send(JSON.stringify(report));
	expect(await closed).toMatchObject({ code: 4403 });
	expect(messages).toEqual([]);
});

it("rechecks the owner's permission on every report during a lease", async () => {
	const { id, path } = await enroll();
	const { send, next } = await connect(id);
	await send(report);
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	expect(await next()).toEqual(wake);
	expect(await send(report)).toHaveProperty("data.remote_access_lease_id");
	config.OPERATORS = JSON.stringify({ [admin]: { scope: "lab", admin: true } });
	await configure(id);
	expect(await send(report)).toEqual({ data: { commands: [] } });
});

it("keeps one socket per device", async () => {
	const { id } = await enroll();
	const first = await connect(id);
	const second = await connect(id);
	expect(await first.closed).toMatchObject({ code: 1000 });
	expect(await second.send(report)).toEqual({ data: { commands: [] } });
	expect(first.messages).toEqual([]);
});

it("reaches the current socket when the replaced device never answers", async () => {
	const { id, path } = await enroll();
	const lost = await call(`/api/v1/devices/${id}/socket`, undefined, runtime, upgrade);
	expect(lost.status).toBe(101); // Never accepted, so it cannot complete the close.
	const { next, closed } = await connect(id);
	const log = vi.spyOn(console, "error");
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	expect(await next()).toEqual(wake);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect(await closed).toMatchObject({ code: 4403 });
	expect(log).not.toHaveBeenCalled();
});

it("keeps the connection and its identity through hibernation", async () => {
	const { id, path } = await enroll();
	const { send, next, closed } = await connect(id);
	await evictDurableObject(exports.DeviceSocket.getByName(id));
	await configure(id);
	expect(await send(report)).toEqual({ data: { commands: [] } });
	expect((await devices(support))[0]).toMatchObject({ online: true, uplink: report.uplink });
	await evictDurableObject(exports.DeviceSocket.getByName(id));
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	expect(await next()).toEqual(wake);
	await evictDurableObject(exports.DeviceSocket.getByName(id));
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect(await closed).toMatchObject({ code: 4403 });
});

it("answers a bad message or an outage without dropping the connection", async () => {
	const { id } = await enroll();
	const { send } = await connect(id);
	const failure = (status: number, error: string) => ({ status, error });
	expect(await send("{")).toEqual(failure(400, "Invalid JSON"));
	expect(await send("[]")).toEqual(failure(400, "Expected object"));
	expect(await send(new ArrayBuffer(4))).toEqual(failure(400, "Expected text"));
	expect(await send("x".repeat(reportLimit + 1))).toEqual(failure(413, "Request too large"));
	// The limit counts bytes, as it does over HTTP.
	expect(await send("é".repeat(reportLimit / 2 + 1))).toEqual(failure(413, "Request too large"));
	await runInDurableObject(exports.DeviceSocket.getByName(id), (device) => {
		(device as unknown as { env: { DB: unknown } }).env.DB = {
			prepare: () => {
				throw new Error("D1 is down");
			},
		};
	});
	expect(await send(report)).toEqual(failure(503, "Service unavailable"));
	await configure(id);
	expect(await send(report)).toEqual({ data: { commands: [] } });
});

it("repeats a push after a brief failure", async () => {
	const { id, path } = await enroll();
	const { next, closed } = await connect(id);
	const log = vi.spyOn(console, "error");
	const outage = () => {
		throw new Error("Network connection lost");
	};
	const reach = vi.spyOn(exports.DeviceSocket, "getByName");
	reach.mockImplementationOnce(outage).mockImplementationOnce(outage);
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	expect(await next()).toEqual(wake);
	reach.mockImplementationOnce(outage).mockImplementationOnce(outage);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	expect(await closed).toMatchObject({ code: 4403 });
	expect(reach).toHaveBeenCalledTimes(6);
	expect(log).not.toHaveBeenCalled();
});

it("answers the operator during a stalled push and repeats it", async () => {
	const { id, path } = await enroll();
	const { next } = await connect(id);
	const log = vi.spyOn(console, "error");
	const stalled = { wake: () => new Promise(() => {}) } as never;
	const reach = vi.spyOn(exports.DeviceSocket, "getByName").mockReturnValueOnce(stalled);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		expect((await call(path + "/open", {}, support)).status).toBe(200);
		expect(reach).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(5200);
		expect(reach).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
	expect(await next()).toEqual(wake);
	expect(log).not.toHaveBeenCalled();
});

it("commits an operator's change when the push fails", async () => {
	const { id, path } = await enroll();
	const { closed } = await connect(id);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(exports.DeviceSocket, "getByName").mockImplementation(() => {
		throw new Error("Durable Objects are over the limit");
	});
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	expect((await call(path + "/reject", {}, admin)).status).toBe(200);
	await vi.waitFor(
		() =>
			expect(log.mock.calls).toEqual([
				["Lite push failed", "wake", id],
				["Lite push failed", "refuse", id],
			]),
		{ timeout: 3000 },
	);
	expect(await config.DB.prepare("SELECT status FROM devices").first("status")).toBe("rejected");
	vi.restoreAllMocks();
	await Promise.race([closed, exports.DeviceSocket.getByName(id).refuse()]);
});

it("leaves devices without a socket alone", async () => {
	const { path } = await enroll();
	expect((await call(path + "/open", {}, support)).status).toBe(200);
	expect((await call(api, undefined, support)).status).toBe(200);
});
