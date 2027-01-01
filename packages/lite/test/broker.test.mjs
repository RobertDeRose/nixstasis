import assert from "node:assert/strict";
import test from "node:test";
import { provision, retire } from "../src/broker.ts";

const env = {
	CF_ACCOUNT_ID: "a".repeat(32),
	CF_ZONE_ID: "b".repeat(32),
	CF_API_TOKEN: "stub-management-token",
	CF_IDP_ID: "c".repeat(32),
	LEASE_PREFIX: "nixstasis-lite-",
};
const secret = Buffer.alloc(32, 255).toString("base64");
const aud = "d".repeat(64);
const tunnelId = "a04ad8f2-89ec-47b3-afdc-8c43101d0342";
const appId = "f174e90a-fafe-4643-bbbc-4a0ed4fc8415";
const dnsId = "e".repeat(32);
const tunnels = `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel`;
const apps = `/accounts/${env.CF_ACCOUNT_ID}/access/apps`;
const records = `/zones/${env.CF_ZONE_ID}/dns_records`;
const tunnel = `${tunnels}/${tunnelId}`;
const app = `${apps}/${appId}`;
const record = `${records}/${dnsId}`;
const connections = `${tunnel}/connections`;
const ids = new Map([
	[tunnels, tunnelId],
	[apps, appId],
	[records, dnsId],
]);

function fixture(t) {
	const lease = {
		id: "c171d524-12cd-486e-a166-29fbd6bf675a",
		hostname: "web-c171d524.example.org",
		email: "technician@example.org",
		resources: {},
	};
	const state = new Map();
	const calls = [];
	const snapshots = [];
	const save = async (resources) => {
		await Promise.resolve();
		snapshots.push(resources);
		lease.resources = resources;
		calls.push({ method: "SAVE" });
	};
	const run = () => provision(env, lease, secret, save);
	const close = () => retire(env, lease);
	const mock = { lease, state, calls, snapshots, run, close };

	// Apply writes before dropping a response so retries see real partial state.
	t.mock.method(globalThis, "fetch", async (url, options) => {
		const { origin, pathname, searchParams } = new URL(url);
		const path = pathname.replace(/^\/client\/v4/, "");
		const { method, headers, redirect } = options;
		const body = options.body && JSON.parse(options.body);
		const call = { method, path, body, searchParams, origin, headers, redirect };
		calls.push(call);
		const override = mock.intercept?.(call);
		if (override) return override;
		let result;
		if (method === "GET" && ids.has(path)) {
			result = [...state.entries()]
				.filter(([key]) => key.startsWith(path + "/"))
				.map(([, value]) => value)
				.filter((value) => value.name === searchParams.get("name") && !value.deleted_at);
		} else if (method === "GET") {
			if (!state.has(path)) return Response.json({ success: false }, { status: 404 });
			result = state.get(path);
		} else if (method === "POST" && ids.has(path)) {
			result = { ...body, id: ids.get(path) };
			delete result.tunnel_secret;
			if (path === tunnels) result.account_tag = env.CF_ACCOUNT_ID;
			if (path === apps) result.aud = aud;
			state.set(`${path}/${result.id}`, result);
		} else if (method === "DELETE" && path === connections) {
			result = null;
		} else if (method === "DELETE" && state.has(path)) {
			result = { id: state.get(path).id };
			state.delete(path);
		} else {
			return Response.json({ success: false }, { status: 400 });
		}
		if (mock.lose === `${method} ${path}`) throw new Error(secret);
		if (method === "DELETE" && path === record) return Response.json({ result });
		if (Array.isArray(result))
			return Response.json({
				success: true,
				result,
				result_info: { count: result.length, total_count: 24, total_pages: 1 },
			});
		return Response.json({ success: true, result });
	});
	return mock;
}

void test("provision checkpoints a local tunnel and exact Entra app before publishing DNS", async (t) => {
	const { lease, calls, snapshots, run, close } = fixture(t);
	const { hostname, email } = lease;
	const grant = await run();
	assert.deepEqual(grant, { tunnel_id: tunnelId, aud });
	assert.deepEqual(snapshots, [
		{ tunnel_id: tunnelId },
		{ tunnel_id: tunnelId, app_id: appId },
		{ tunnel_id: tunnelId, app_id: appId, dns_id: dnsId },
	]);
	const mutations = calls.filter((c) => c.method !== "GET");
	assert.deepEqual(
		mutations.map((c) => c.path),
		[tunnels, undefined, apps, undefined, records, undefined],
	);
	const [createTunnel, , createApp, , createRecord] = mutations;
	const { name } = createTunnel.body;
	assert.ok(name.includes(lease.id));
	assert.deepEqual(createTunnel.body, { name, config_src: "local", tunnel_secret: secret });
	assert.equal(createApp.body.type, "self_hosted");
	assert.equal(createApp.body.domain, hostname);
	assert.deepEqual(createApp.body.destinations, [{ type: "public", uri: hostname }]);
	assert.deepEqual(createApp.body.allowed_idps, [env.CF_IDP_ID]);
	assert.equal(createApp.body.allow_authenticate_via_warp, false);
	assert.equal(createApp.body.options_preflight_bypass, false);
	assert.deepEqual(createApp.body.policies, [
		{
			name,
			precedence: 1,
			decision: "allow",
			include: [{ email: { email } }],
			require: [{ login_method: { id: env.CF_IDP_ID } }],
		},
	]);
	assert.ok(
		calls.slice(0, calls.indexOf(createRecord)).some((c) => c.path === app && c.method === "GET"),
	);
	assert.deepEqual(createRecord.body, {
		type: "CNAME",
		name: hostname,
		content: `${tunnelId}.cfargotunnel.com`,
		proxied: true,
		ttl: 1,
		comment: name,
	});
	assert.equal(calls.find((c) => c.path === tunnels).searchParams.get("is_deleted"), "false");
	assert.equal(calls.find((c) => c.path === apps).searchParams.get("exact"), "true");
	assert.equal(calls.find((c) => c.path === apps).searchParams.get("per_page"), "5");
	assert.deepEqual(await run(), grant);
	assert.equal(calls.filter((c) => c.method === "POST").length, 3);
	await close();
	await close();
	assert.deepEqual(
		calls.filter((c) => c.method === "DELETE").map((c) => c.path),
		[record, connections, tunnel, app],
	);
	for (const c of calls.filter((c) => c.method !== "SAVE")) {
		assert.equal(c.origin, "https://api.cloudflare.com");
		assert.equal(c.redirect, "manual");
		assert.equal(c.headers.Authorization, `Bearer ${env.CF_API_TOKEN}`);
		if (c !== createTunnel) assert.ok(!JSON.stringify(c).includes(secret));
	}
	const output = JSON.stringify({ grant, snapshots });
	assert.ok(!output.includes(secret) && !output.includes(env.CF_API_TOKEN));
});

for (const [index, path] of [tunnels, apps, records].entries()) {
	void test(`lost POST ${path} can be retired without a saved ID`, async (t) => {
		const mock = fixture(t);
		mock.lose = `POST ${path}`;
		await assert.rejects(mock.run(), { message: "Cloudflare POST failed" });
		assert.equal(mock.snapshots.length, index);
		await mock.close();
		assert.equal(mock.state.size, 0);
	});

	void test(`failed checkpoint for ${path} stops progress and resumes without duplicate writes`, async (t) => {
		const mock = fixture(t);
		await assert.rejects(
			provision(env, mock.lease, secret, async (resources) => {
				await Promise.resolve();
				if (Object.keys(resources).length === index + 1) throw new Error("save failed");
				mock.lease.resources = resources;
			}),
			/save failed/,
		);
		assert.equal(mock.state.size, index + 1);
		assert.deepEqual(await mock.run(), { tunnel_id: tunnelId, aud });
		assert.equal(mock.calls.filter((c) => c.method === "POST").length, 3);
	});
}

for (const path of [record, connections, tunnel, app]) {
	void test(`lost DELETE ${path} is retryable`, async (t) => {
		const mock = fixture(t);
		await mock.run();
		mock.lose = `DELETE ${path}`;
		await assert.rejects(mock.close(), /Cloudflare DELETE failed/);
		if (path !== app) assert.ok(mock.state.has(app));
		mock.lose = null;
		await mock.close();
		assert.equal(mock.state.size, 0);
	});
}

void test("refuses broad, bypassed, incomplete or misdirected Access configurations before DNS", async (t) => {
	const mock = fixture(t);
	for (const change of [
		(a) => a.policies.push({ decision: "bypass" }),
		(a) => a.policies[0].include.push({ everyone: {} }),
		(a) => (a.policies[0].include[0].email.email = "someone@example.org"),
		(a) => (a.policies[0].require = []),
		(a) => (a.policies[0].require[0].login_method.id = "another"),
		(a) => a.allowed_idps.push("another"),
		(a) => (a.options_preflight_bypass = true),
		(a) => (a.allow_authenticate_via_warp = true),
		(a) => (a.destinations[0].overrides = [{ behavior: "public", path_pattern: "/*" }]),
		(a) => a.destinations.push({ type: "public", uri: "*.example.org" }),
		(a) => (a.aud = "bad"),
	]) {
		mock.intercept = (call) => {
			if (call.path !== app) return;
			const result = structuredClone(mock.state.get(app));
			change(result);
			if (Array.isArray(result))
				return Response.json({
					success: true,
					result,
					result_info: { count: result.length, total_count: 24, total_pages: 1 },
				});
			return Response.json({ success: true, result });
		};
		await assert.rejects(mock.run(), /Unexpected Cloudflare/);
	}
	assert.ok(!mock.calls.some((c) => c.path === records));
});

void test("expands a policy summary and verifies the returned policy ID before publishing", async (t) => {
	const mock = fixture(t);
	const id = "d7cd19a0-106f-4b99-acaf-62a58123bb88";
	let returnedId = appId;
	mock.intercept = (c) => {
		const access = mock.state.get(app);
		if (c.path === app) {
			return Response.json({ success: true, result: { ...access, policies: [{ id }] } });
		}
		if (c.path === `${app}/policies/${id}`) {
			return Response.json({ success: true, result: { ...access.policies[0], id: returnedId } });
		}
	};
	await assert.rejects(mock.run(), /policy ID/);
	assert.ok(!mock.state.has(record));
	returnedId = id;
	assert.deepEqual(await mock.run(), { tunnel_id: tunnelId, aud });
});

for (const [path, change] of /** @type {[string, Record<string, string>][]} */ ([
	[tunnel, { name: "other" }],
	[tunnel, { account_tag: "other" }],
	[tunnel, { config_src: "cloudflare" }],
	[app, { domain: "*.example.org" }],
	[app, { name: "other" }],
	[record, { comment: "other" }],
	[record, { content: `${appId}.cfargotunnel.com` }],
	[record, { name: "other.example.org" }],
])) {
	void test(`retire refuses changed ${Object.keys(change)[0]} on ${path}`, async (t) => {
		const mock = fixture(t);
		await mock.run();
		Object.assign(mock.state.get(path), change);
		await assert.rejects(mock.close(), /Unexpected Cloudflare/);
		assert.ok(mock.state.has(path));
		assert.ok(mock.state.has(app));
		if (path === tunnel) assert.ok(!mock.calls.some((c) => c.path === connections));
	});
}

void test("retire retries DNS independently and retains Access on a provider error", async (t) => {
	const mock = fixture(t);
	await mock.run();
	mock.intercept = (c) =>
		c.method === "DELETE" &&
		c.path === record &&
		Response.json({ success: false, errors: [{ message: env.CF_API_TOKEN }] });
	await assert.rejects(mock.close(), { message: "Cloudflare DELETE failed (HTTP 200)" });
	assert.deepEqual([...mock.state.keys()], [app, record]);
	mock.intercept = null;
	await mock.close();
	assert.equal(mock.state.size, 0);
});

void test("a DELETE 404 while DNS still exists keeps Access and the unsaved tunnel ID recoverable", async (t) => {
	const mock = fixture(t);
	await mock.run();
	mock.lease.resources = {};
	mock.intercept = (c) =>
		c.method === "DELETE" &&
		c.path === record &&
		Response.json({ success: false }, { status: 404 });
	await assert.rejects(mock.close(), /Incomplete deletion of dns_id/);
	assert.equal(mock.state.size, 3);
	assert.ok(mock.calls.some((c) => c.path === connections));
	mock.intercept = null;
	await mock.close();
	assert.equal(mock.state.size, 0);
});

void test("a failed disconnect leaves Access and the tunnel for retry", async (t) => {
	const mock = fixture(t);
	await mock.run();
	mock.intercept = (c) =>
		c.path === connections && Response.json({ success: false }, { status: 503 });
	await assert.rejects(mock.close(), /HTTP 503/);
	assert.deepEqual([...mock.state.keys()], [tunnel, app]);
	mock.intercept = null;
	await mock.close();
	assert.equal(mock.state.size, 0);
});

void test("retire recognizes soft-deleted tunnels and missing resources", async (t) => {
	const mock = fixture(t);
	await mock.close();
	await mock.run();
	mock.state.get(tunnel).deleted_at = "2026-01-01T00:00:00Z";
	await mock.close();
	assert.deepEqual([...mock.state.keys()], [tunnel]);
	assert.ok(!mock.calls.some((c) => c.path === connections));
});

void test("a stale saved ID does not authorize a same-name replacement", async (t) => {
	const mock = fixture(t);
	await mock.run();
	mock.lease.resources = { ...mock.lease.resources, tunnel_id: appId };
	await assert.rejects(mock.close(), /Unexpected Cloudflare tunnel_id/);
	assert.ok(!mock.calls.some((c) => c.method === "DELETE"));
});

void test("discovery checks ownership even without any checkpoints", async (t) => {
	const mock = fixture(t);
	await mock.run();
	mock.lease.resources = {};
	mock.state.get(tunnel).remote_config = true;
	await assert.rejects(mock.close(), /Unexpected Cloudflare tunnel_id/);
	assert.ok(!mock.calls.some((c) => c.method === "DELETE"));
	mock.state.get(tunnel).remote_config = false;
	await mock.close();
	assert.equal(mock.state.size, 0);
});

void test("ambiguous discovery and collection errors never count as absence", async (t) => {
	const mock = fixture(t);
	mock.intercept = () =>
		Response.json({ success: true, result: [], result_info: { total_pages: 2 } });
	await assert.rejects(mock.close(), /Ambiguous/);
	mock.intercept = () => Response.json({ success: true, result: [], result_info: { count: 1 } });
	await assert.rejects(mock.close(), /Ambiguous/);
	mock.intercept = () => Response.json({ success: false }, { status: 404 });
	await assert.rejects(mock.close(), /HTTP 404/);
	assert.ok(mock.calls.every((c) => c.method === "GET"));
});

void test("invalid credentials, hostnames and IDs are rejected without fetching", async (t) => {
	const { lease, calls, close } = fixture(t);
	for (const invalid of [secret.slice(0, -1), "a".repeat(32), secret.replaceAll("/", "_")]) {
		await assert.rejects(provision(env, lease, invalid, assert.fail));
	}
	await assert.rejects(provision({ ...env, CF_IDP_ID: "" }, lease, secret, assert.fail));
	await assert.rejects(
		provision(env, { ...lease, hostname: "*.example.org" }, secret, assert.fail),
	);
	lease.resources.tunnel_id = "../other";
	await assert.rejects(close(), /Invalid tunnel_id/);
	assert.equal(calls.length, 0);
});

void test("a tunnel lookup outage still withdraws checkpointed DNS while keeping Access", async (t) => {
	const mock = fixture(t);
	await mock.run();
	mock.intercept = ({ path }) => (path === tunnel ? new Response(null, { status: 503 }) : null);
	await assert.rejects(mock.close());
	assert.ok(!mock.state.has(record));
	assert.ok(mock.state.has(app));
});

void test("rejects malformed provider identifiers before making any request", async (t) => {
	const { lease, calls } = fixture(t);
	for (const key of ["CF_ACCOUNT_ID", "CF_ZONE_ID", "CF_IDP_ID"]) {
		for (const value of ["", " /test", "a".repeat(31), "z".repeat(32), "a".repeat(32) + "/extra"]) {
			const invalid = { ...env, [key]: value };
			await assert.rejects(provision(invalid, lease, secret, assert.fail));
			if (key !== "CF_IDP_ID") await assert.rejects(retire(invalid, lease));
		}
	}
	assert.equal(calls.length, 0);
});

void test("rejects a lease prefix that the Access login page would alter or show in every hostname", async (t) => {
	const { lease, calls } = fixture(t);
	const altered = ["", "acme", "Acme-", "a&b-", "-acme-", "a".repeat(32) + "-"];
	for (const LEASE_PREFIX of [...altered, "web-", "ssh-", "term-", "b-"]) {
		await assert.rejects(provision({ ...env, LEASE_PREFIX }, lease, secret, assert.fail), {
			message: "Invalid LEASE_PREFIX",
		});
	}
	assert.equal(calls.length, 0);
});

void test("broker refuses redirects before sending credentials to another host", async (t) => {
	const mock = fixture(t);
	mock.intercept = () => Response.redirect("https://elsewhere.example/", 307);
	await assert.rejects(mock.run(), { message: "Cloudflare GET failed" });
	assert.equal(mock.calls.length, 1);
	assert.equal(mock.calls[0].redirect, "manual");
});
