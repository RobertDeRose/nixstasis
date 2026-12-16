import { operator } from "./auth";
import { body, check, json, Problem, type Device, type Operator, type Lease } from "./common";
import { register, heartbeat, decide } from "./devices";
import { button, networkHint, startLight, stopLight, type Light } from "./identify";
import { fingerprint, pinHost } from "./ssh";
import { open, close, sweep } from "./leases";

async function list(env: Env, user: Operator, req: Request) {
	const net = await networkHint(req, env);
	const now = Date.now();
	const light = await env.DB.prepare(
		"SELECT * FROM lights WHERE scope=? AND expires>? AND state!='off'",
	)
		.bind(user.scope, now)
		.first<Light>();
	const { results } =
		await env.DB.prepare(`SELECT d.id,d.mac,d.name,d.status,d.last_seen,d.web,d.fault,d.active_id,d.identify,d.label,d.host,d.network,d.ssh_host,d.ssh_pin,
    (SELECT MAX(at) FROM presses WHERE device_id=d.id AND at>?) AS pressed_at,
    l.id AS lease,l.subject,l.phase,l.hostname,l.expires,l.kind,l.ssh_key,l.email
    FROM devices d LEFT JOIN leases l ON l.device_id=d.id
    WHERE (d.status='pending' AND ?=1) OR (d.status='approved' AND d.scope=?)
    ORDER BY pressed_at DESC,(l.id IS NOT NULL) DESC, (d.last_seen>=?) DESC,
       coalesce(d.label,d.name) COLLATE NOCASE,d.mac LIMIT 251`)
			.bind(now - 60000, Number(user.admin), user.scope, now - 360000)
			.all<
				Device &
					Lease & {
						lease: string | null;
						pressed_at: number | null;
						identify: number;
						label: string | null;
						host: string | null;
						network: string | null;
					}
			>();
	return json({
		now,
		email: user.email,
		scope: user.scope,
		admin: user.admin,
		ssh: user.ssh,
		limited: results.length > 250,
		devices: await Promise.all(
			results.slice(0, 250).map(async (d) => {
				const owner = d.subject === user.subject && d.email === user.email;
				const ssh = d.kind === "ssh";
				const age = now - d.last_seen;
				const closing = d.phase === "closing" || d.expires <= now || (owner && ssh && !user.ssh);
				const ready = !closing && d.phase === "waiting" && d.active_id === d.lease && age < 30000;
				return {
					id: d.id,
					name: d.name,
					label: d.label,
					host: d.host,
					pressedAt: d.pressed_at,
					sharedIp: !!net && net === d.network,
					identify: !!d.identify,
					flash:
						light?.device_id === d.id
							? {
									id: light.id,
									state: light.state === "offered" ? "queued" : light.state,
									expires: light.expires,
								}
							: null,
					mac: d.mac,
					pending: d.status === "pending",
					lastSeen: d.last_seen,
					online: age <= 360000,
					web: !!d.web,
					ssh:
						d.ssh_host && (user.ssh || user.admin)
							? {
									fingerprint: await fingerprint(d.ssh_host),
									pinned: d.ssh_host === d.ssh_pin,
									changed: d.ssh_pin !== null && d.ssh_host !== d.ssh_pin,
								}
							: null,
					failed: !!d.fault,
					session: d.lease
						? {
								id: owner || user.admin ? d.lease : null,
								expires: d.expires,
								state: closing ? "closing" : !owner ? "busy" : ready ? "ready" : d.phase,
								kind: d.kind,
								sshConnection:
									owner &&
									user.ssh &&
									ready &&
									ssh &&
									d.ssh_key &&
									d.ssh_pin &&
									d.ssh_host === d.ssh_pin
										? [d.hostname, d.ssh_pin, await fingerprint(d.ssh_key)].join(" ")
										: null,
								url: owner && ready && !ssh ? "https://" + d.hostname + "/" : null,
							}
						: null,
				};
			}),
		),
	});
}

async function handle(req: Request, env: Env) {
	const { pathname: path, origin } = new URL(req.url);
	if (req.method === "POST") {
		if (path === "/api/v1/devices/register") return register(req, env);
		const press = path.match(/^\/api\/v1\/devices\/([a-f0-9-]{36})\/button$/);
		if (press) return button(req, env, press[1]);
		const beat = path.match(/^\/api\/v1\/devices\/([a-f0-9-]{36})\/heartbeat$/);
		if (beat) return heartbeat(req, env, beat[1]);
	}
	check(path.startsWith("/api/operator/"), 404, "Not found");
	const user = await operator(req, env);
	if (path === "/api/operator/devices" && req.method === "GET") return list(env, user, req);
	const action = path.match(
		/^\/api\/operator\/devices\/([a-f0-9-]{36})\/(approve|reject|open|close|flash|stop|pin-ssh|ssh)$/,
	);
	check(req.method === "POST" && action, 404, "Not found");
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
			if (op === "reject") {
				const live = await env.DB.prepare(
					"SELECT id FROM leases WHERE device_id=? AND phase!='closing'",
				)
					.bind(id)
					.first<{ id: string }>();
				if (live) await close(env, user, id, live.id);
			}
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
			check(typeof input.lease === "string", 400, "Session required");
			await close(env, user, id, input.lease);
			break;
	}
	return json({ ok: true });
}

export default {
	async fetch(request: Request, env: Env) {
		try {
			return await handle(request, env);
		} catch (error) {
			const expected = error instanceof Problem;
			if (!expected) console.error("Mini request failed");
			return Response.json(
				{ error: expected ? error.message : "Service unavailable" },
				{ status: expected ? error.status : 503, headers: { "Cache-Control": "no-store" } },
			);
		}
	},
	async scheduled(_event, env) {
		await sweep(env);
	},
} satisfies ExportedHandler<Env>;
