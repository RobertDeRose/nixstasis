import { queueAction } from "./actions.ts";
import { operator } from "./auth.ts";
import { body, check, json, problem } from "./common.ts";
import { ACTIONS } from "./operator.ts";
import { uuid } from "./constants.ts";
import { register, heartbeat, decide, listDevices } from "./devices.ts";
import { button, prunePresses, startLight, stopLight } from "./identify.ts";
import { pinHost } from "./ssh.ts";
import { open, close, sweep } from "./leases.ts";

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
	check(path.startsWith("/api/operator/"), 404, "Not found");
	const user = await operator(req, env);
	if (path === "/api/operator/devices" && req.method === "GET") return listDevices(env, user, req);
	const action = path.match(/^\/api\/operator\/devices\/([^/]+)\/([^/]+)$/);
	check(req.method === "POST" && action && uuid.test(action[1]), 404, "Not found");
	check(
		req.headers.get("origin") === origin && req.headers.get("X-Mini-Action") === "1",
		403,
		"Use the dashboard to change access",
	);
	const [, id, operation] = action;
	const op = ACTIONS.find((actionName) => actionName === operation);
	check(op, 404, "Not found");
	const input = await body(req);
	switch (op) {
		case "approve":
		case "reject":
			await decide(env, user, id, op === "approve", input.code, input.scope);
			break;
		case "run":
			await queueAction(env, user, id, input);
			break;
		case "flash":
			return json({ ok: true, flash: await startLight(env, user, id) });
		case "stop":
			await stopLight(env, user, id, input.flash);
			break;
		case "open":
			await open(env, user, id, "web");
			break;
		case "pin-ssh":
			await pinHost(env, user, id, input.fingerprint);
			break;
		case "ssh":
			await open(env, user, id, "ssh", input.publicKey);
			break;
		case "close":
			await close(env, user, id, input.lease);
			break;
	}
	return json({ ok: true });
}

/** Mini Worker entry point for HTTP and scheduled maintenance. */
export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		try {
			return await handle(request, env, ctx);
		} catch (error) {
			return problem(error);
		}
	},
	async scheduled(_event, env) {
		await Promise.all([sweep(env), prunePresses(env)]);
	},
} satisfies ExportedHandler<Env>;
