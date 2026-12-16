const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const dnsId = /^[\da-f]{32}$/i;
const fqdn = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;

function check(condition, message) {
	if (!condition) throw new Error(message);
}

function single(items) {
	return Array.isArray(items) && items.length === 1 ? items[0] : undefined;
}

// Never propagate response bodies, request headers or fetch errors to the caller.
async function request(token, path, { method = "GET", body, missingOK = false } = {}) {
	let response, data;
	try {
		response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
			method,
			redirect: "error",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			signal: AbortSignal.timeout(8000),
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (missingOK && response.status === 404) {
			await response.body?.cancel();
			return null;
		}
		data = await response.json();
	} catch {
		throw new Error(`Cloudflare ${method} failed`);
	}
	// DNS deletion can return just {result: {id}}.
	const dnsDelete =
		method === "DELETE" && path.startsWith("/zones/") && data?.success === undefined;
	check(
		response.ok &&
			(data?.success === true || dnsDelete) &&
			!data?.errors?.length &&
			data?.result !== undefined,
		`Cloudflare ${method} failed (HTTP ${response.status})`,
	);
	return data;
}

function broker(env, lease) {
	const { CF_ACCOUNT_ID: account, CF_ZONE_ID: zone, CF_API_TOKEN: token } = env;
	const { id, resources } = lease;
	const hostname = lease.hostname.toLowerCase();
	check(
		account && zone && token && uuid.test(id) && hostname.length <= 253 && fqdn.test(hostname),
		"Invalid Cloudflare configuration or lease",
	);
	const name = `nixstasis-mini-${id}`;
	const api = request.bind(null, token);
	const tunnel = {
		key: "tunnel_id",
		path: `/accounts/${account}/cfd_tunnel`,
		format: uuid,
		filter: { name, is_deleted: false },
		owns: (t) =>
			t.name === name &&
			t.config_src === "local" &&
			!t.remote_config &&
			(t.account_tag == null || t.account_tag === account) &&
			(t.tun_type == null || t.tun_type === "cfd_tunnel"),
	};
	const app = {
		key: "app_id",
		path: `/accounts/${account}/access/apps`,
		format: uuid,
		filter: { name, exact: true },
		owns(a) {
			const destination = single(a.destinations);
			return (
				a.name === name &&
				a.type === "self_hosted" &&
				a.domain === hostname &&
				(!a.self_hosted_domains?.length || single(a.self_hosted_domains) === hostname) &&
				(a.destinations == null || (destination?.type === "public" && destination.uri === hostname))
			);
		},
	};
	const dns = (tunnelId) => ({
		key: "dns_id",
		path: `/zones/${zone}/dns_records`,
		format: dnsId,
		filter: { name: hostname, type: "CNAME" },
		owns: (d) =>
			uuid.test(tunnelId) &&
			d.comment === name &&
			d.name === hostname &&
			(d.zone_id == null || d.zone_id === zone) &&
			d.type === "CNAME" &&
			d.content === `${tunnelId}.cfargotunnel.com` &&
			d.proxied === true,
	});

	function verify(resource, value, expectedId) {
		check(
			resource.format.test(value?.id) &&
				(!expectedId || value.id === expectedId) &&
				resource.owns(value),
			`Unexpected Cloudflare ${resource.key}`,
		);
		return value;
	}

	// Saved IDs locate resources but never authorize deletion. An unacknowledged
	// POST has no saved ID, so recover only a unique, exact lease match.
	async function find(resource) {
		const { key, path, format, filter } = resource;
		const saved = resources[key];
		if (saved != null) {
			check(format.test(saved), `Invalid ${key}`);
			const data = await api(`${path}/${saved}`, { missingOK: true });
			if (data) {
				const value = verify(resource, data.result, saved);
				return resource === tunnel && value.deleted_at ? null : value;
			}
		}
		const query = new URLSearchParams({ ...filter, per_page: 2 });
		const { result, result_info: info } = await api(`${path}?${query}`);
		check(
			Array.isArray(result) &&
				result.length <= 1 &&
				!(info?.total_pages > 1) &&
				!(info?.total_count > result.length),
			`Ambiguous Cloudflare ${key}`,
		);
		if (!result.length) return null;
		const value = verify(resource, result[0], saved);
		check(resource !== tunnel || !value.deleted_at, "Unexpected deleted tunnel");
		return value;
	}

	return { api, name, hostname, tunnel, app, dns, find, verify };
}

async function verifyAccess(api, path, app, email, idp) {
	let policy = single(app.policies);
	// Some app responses identify the policy without expanding its rules.
	if (uuid.test(policy?.id) && policy.include == null) {
		const { result } = await api(`${path}/${app.id}/policies/${policy.id}`);
		check(result?.id === policy.id, "Unexpected Cloudflare Access policy ID");
		policy = result;
	}
	const include = single(policy?.include);
	const required = single(policy?.require);
	check(
		/^[\da-f]{64}$/i.test(app.aud) &&
			single(app.allowed_idps) === idp &&
			!app.allow_authenticate_via_warp &&
			!app.options_preflight_bypass &&
			!single(app.destinations)?.overrides?.length &&
			policy?.decision === "allow" &&
			!policy.reusable &&
			!policy.exclude?.length &&
			include?.email?.email === email &&
			Object.keys(include).length === 1 &&
			required?.login_method?.id === idp &&
			Object.keys(required).length === 1,
		"Unexpected Cloudflare Access policy or audience",
	);
}

export async function provision(env, lease, secret, save) {
	const { email } = lease;
	const idp = env.CF_IDP_ID;
	check(
		typeof idp === "string" &&
			idp.trim() &&
			/^[^@\s*,]+@[^@\s*,]+$/.test(email) &&
			/^[a-zA-Z0-9+/]{43}=$/.test(secret) &&
			btoa(atob(secret)) === secret,
		"Invalid identity or tunnel secret",
	);
	const { api, name, hostname, tunnel, app, dns, find, verify } = broker(env, lease);
	let resources = lease.resources;

	async function ensure(resource, body) {
		let value = await find(resource);
		if (!value) {
			check(resources[resource.key] == null, `Missing saved ${resource.key}`);
			const { result } = await api(resource.path, { method: "POST", body });
			value = verify(resource, result);
		}
		resources = { ...resources, [resource.key]: value.id };
		await save(resources);
		return value.id;
	}

	const tunnelId = await ensure(tunnel, { name, config_src: "local", tunnel_secret: secret });
	const appId = await ensure(app, {
		name,
		type: "self_hosted",
		domain: hostname,
		destinations: [{ type: "public", uri: hostname }],
		allowed_idps: [idp],
		allow_authenticate_via_warp: false,
		options_preflight_bypass: false,
		app_launcher_visible: false,
		policies: [
			{
				name,
				precedence: 1,
				decision: "allow",
				include: [{ email: { email } }],
				require: [{ login_method: { id: idp } }],
			},
		],
	});
	// Read back the effective app before exposing a route, including on retries.
	const access = verify(app, (await api(`${app.path}/${appId}`)).result, appId);
	await verifyAccess(api, app.path, access, email, idp);
	await ensure(dns(tunnelId), {
		type: "CNAME",
		name: hostname,
		content: `${tunnelId}.cfargotunnel.com`,
		proxied: true,
		ttl: 1,
		comment: name,
	});
	return { tunnel_id: tunnelId, aud: access.aud };
}

export async function retire(env, lease) {
	const { api, tunnel, app, dns, find } = broker(env, lease);
	let active, tunnelError;
	try {
		active = await find(tunnel);
	} catch (error) {
		if (!uuid.test(lease.resources.tunnel_id)) throw error;
		tunnelError = error;
	}
	const record = dns(active?.id ?? lease.resources.tunnel_id);
	const deletion = { method: "DELETE", missingOK: true };

	async function remove(resource, value) {
		if (!value) return;
		const data = await api(`${resource.path}/${value.id}`, deletion);
		const removed = data ? data.result?.id === value.id : !(await find(resource));
		check(removed, `Incomplete deletion of ${resource.key}`);
	}

	// Still disconnect the origin if DNS removal fails. Keep Access in place
	// until both the public route and the tunnel have been retired.
	let dnsError;
	try {
		await remove(record, await find(record));
	} catch (error) {
		dnsError = error;
	}
	if (active) {
		await api(`${tunnel.path}/${active.id}/connections`, deletion);
		// Without a checkpoint this tunnel is our only proof of the CNAME target.
		if (dnsError && !lease.resources.tunnel_id) throw dnsError;
		await remove(tunnel, active);
	}
	if (tunnelError) throw tunnelError;
	if (dnsError) throw dnsError;
	await remove(app, await find(app));
}
