import { actionHistory, queueAction } from "./actions.ts";
import { deviceIcon } from "./icons.ts";
import { editExpected, listExpected } from "./expected.ts";
import { operatorProfile } from "./profile.ts";
import { editReview } from "./review.ts";
import { operator } from "./auth.ts";
import { body, check, json, problem } from "./common.ts";
import { ACTIONS } from "./operator.ts";
import { uuid } from "./constants.ts";
import { heartbeat } from "./checkin.ts";
import { register, decide, rename, listDevices } from "./devices.ts";
import { button, pruneIdentification } from "./identify.ts";
import { connect } from "./socket.ts";
import { prepare } from "./spares.ts";
import { pinHost } from "./ssh.ts";
import { open, close, sweep, terminalTicket } from "./leases.ts";

/** Separates device bearer endpoints from same-origin operator actions. */
async function handle(req: Request, env: Env, ctx: ExecutionContext) {
	const { pathname: path, origin } = new URL(req.url);
	if (req.method === "POST") {
		if (path === "/api/v1/devices/register") return register(req, env);
		const press = path.match(/^\/api\/v1\/devices\/([^/]+)\/button$/);
		if (press && uuid.test(press[1])) return button(req, env, press[1]);
		const beat = path.match(/^\/api\/v1\/devices\/([^/]+)\/heartbeat$/);
		if (beat && uuid.test(beat[1])) return heartbeat(req, env, beat[1], ctx);
	}
	const socket = path.match(/^\/api\/v1\/devices\/([^/]+)\/socket$/);
	if (socket && uuid.test(socket[1]) && req.method === "GET") return connect(req, env, socket[1]);
	check(path.startsWith("/api/operator/"), 404, "Not found");
	const user = await operator(req, env);
	if (path === "/api/operator/profile" && req.method === "GET")
		return json(await operatorProfile(req, env, user));
	if (path === "/api/operator/devices" && req.method === "GET") {
		ctx.waitUntil(prepare(env, user));
		return listDevices(env, user, req);
	}
	if (path === "/api/operator/expected" && req.method === "GET")
		return json(await listExpected(env.DB, user));
	if (req.method === "GET") {
		if (path === "/api/operator/activity")
			return json({
				email: user.email,
				scope: user.scope,
				entries: await actionHistory(env, user),
			});
		const history = path.match(/^\/api\/operator\/devices\/([^/]+)\/history$/);
		if (history && uuid.test(history[1])) return json(await actionHistory(env, user, history[1]));
		const icon = path.match(/^\/api\/operator\/devices\/([^/]+)\/icon\/([a-f0-9]{64})$/);
		if (icon && uuid.test(icon[1])) return deviceIcon(env, user, icon[1], icon[2]);
	}
	check(req.method === "POST", 404, "Not found");
	check(
		req.headers.get("origin") === origin && req.headers.get("X-Lite-Action") === "1",
		403,
		"Use the dashboard to change access",
	);
	if (path === "/api/operator/review") return json(await editReview(env.DB, user, await body(req)));
	if (path === "/api/operator/expected")
		return json(await editExpected(env, user, await body(req)));
	const action = path.match(/^\/api\/operator\/devices\/([^/]+)\/([^/]+)$/);
	check(action && uuid.test(action[1]), 404, "Not found");
	const [, id, operation] = action;
	if (operation === "ticket") {
		await body(req);
		return json(await terminalTicket(env, user, id));
	}
	const op = ACTIONS.find((actionName) => actionName === operation);
	check(op, 404, "Not found");
	const input = await body(req);
	switch (op) {
		case "rename":
			await rename(env, user, id, input.name, input.previous, input.nameRevision);
			break;
		case "approve":
		case "reject":
			await decide(env, user, id, op === "approve", input.code, input.scope);
			break;
		case "run":
			return json({ ok: true, runId: await queueAction(env, user, id, input) });
		case "open":
			return json({ ok: true, lease: await open(env, user, id, "web") });
		case "pin-ssh":
			await pinHost(env, user, id, input.fingerprint);
			break;
		case "terminal":
			return json({ ok: true, lease: await open(env, user, id, "ssh", { browser: true }) });
		case "ssh":
			await open(env, user, id, "ssh", { publicKey: input.publicKey });
			break;
		case "close":
			await close(env, user, id, input.lease);
			break;
	}
	return json({ ok: true });
}

export { DeviceSocket } from "./socket.ts";

/** Lite Worker entry point for HTTP and scheduled maintenance. */
export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		try {
			return await handle(request, env, ctx);
		} catch (error) {
			return problem(error);
		}
	},
	async scheduled(_event, env) {
		await Promise.all([sweep(env), pruneIdentification(env)]);
	},
} satisfies ExportedHandler<Env>;
