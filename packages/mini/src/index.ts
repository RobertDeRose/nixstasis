import { operator } from "./auth";
import { apiHeaders, body, check, json, Problem } from "./common";
import { uuid } from "./constants";
import { register, heartbeat, decide, listDevices } from "./devices";
import { button, prunePresses, startLight, stopLight } from "./identify";
import { pinHost } from "./ssh";
import { open, close, sweep } from "./leases";

/** Separates device bearer endpoints from same-origin operator actions. */
async function handle(req: Request, env: Env) {
	const { pathname: path, origin } = new URL(req.url);
	if (req.method === "POST") {
		if (path === "/api/v1/devices/register") return register(req, env);
		const press = path.match(/^\/api\/v1\/devices\/([^/]+)\/button$/);
		if (press && uuid.test(press[1])) return button(req, env, press[1]);
		const beat = path.match(/^\/api\/v1\/devices\/([^/]+)\/heartbeat$/);
		if (beat && uuid.test(beat[1])) return heartbeat(req, env, beat[1]);
	}
	check(path.startsWith("/api/operator/"), 404, "Not found");
	const user = await operator(req, env);
	if (path === "/api/operator/devices" && req.method === "GET") return listDevices(env, user, req);
	const action = path.match(
		/^\/api\/operator\/devices\/([^/]+)\/(approve|reject|open|close|flash|stop|pin-ssh|ssh)$/,
	);
	check(req.method === "POST" && action && uuid.test(action[1]), 404, "Not found");
	check(
		req.headers.get("origin") === origin && req.headers.get("X-Mini-Action") === "1",
		403,
		"Use the dashboard to change access",
	);
	const [, id, op] = action;
	const input = await body(req);
	switch (op) {
		case "approve":
		case "reject":
			await decide(env, user, id, op === "approve", input.code);
			break;
		case "flash":
			await startLight(env, user, id);
			break;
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
			check(typeof input.lease === "string" && uuid.test(input.lease), 400, "Session required");
			await close(env, user, id, input.lease);
			break;
	}
	return json({ ok: true });
}

/** Mini Worker entry point for HTTP and scheduled maintenance. */
export default {
	async fetch(request: Request, env: Env) {
		try {
			return await handle(request, env);
		} catch (error) {
			const expected = error instanceof Problem;
			if (!expected) console.error("Mini request failed");
			return Response.json(
				{ error: expected ? error.message : "Service unavailable" },
				{ status: expected ? error.status : 503, headers: apiHeaders },
			);
		}
	},
	async scheduled(_event, env) {
		await Promise.all([sweep(env), prunePresses(env)]);
	},
} satisfies ExportedHandler<Env>;
