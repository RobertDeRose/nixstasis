/** @fileoverview Provisions and retires one Cloudflare route per Lite lease. */
import { dnsId, emailPattern, fqdn, leaseName, uuid } from "./constants.ts";

type Config = Pick<
	Env,
	"CF_ACCOUNT_ID" | "CF_ZONE_ID" | "CF_API_TOKEN" | "CF_IDP_ID" | "LEASE_PREFIX"
>;
type Resources = Partial<Record<"tunnel_id" | "app_id" | "dns_id", string>>;
/** Minimal lease data for provider calls. Checkpoints contain identifiers only. */
export interface BrokerLease {
	id: string;
	email: string;
	hostname: string;
	resources: Resources;
}
type Rule = { email?: { email: string }; login_method?: { id: string } };
interface Policy {
	id: string;
	include?: Rule[];
	require?: Rule[];
	decision?: string;
	reusable?: boolean;
	exclude?: unknown[];
}
interface ProviderObject {
	id: string;
	name?: string;
	config_src?: string;
	remote_config?: boolean;
	account_tag?: string;
	tun_type?: string;
	deleted_at?: string | null;
	destinations?: { type: string; uri: string; overrides?: unknown[] }[];
	self_hosted_domains?: string[];
	type?: string;
	domain?: string;
	comment?: string;
	zone_id?: string;
	content?: string;
	proxied?: boolean;
	policies?: Policy[];
	aud?: string;
	allowed_idps?: string[];
	allow_authenticate_via_warp?: boolean;
	options_preflight_bypass?: boolean;
}
interface Resource {
	key: keyof Resources;
	path: string;
	format: RegExp;
	filter: Record<string, string>;
	owns: (object: ProviderObject) => boolean;
}
interface Reply<T> {
	success?: boolean;
	errors?: unknown[];
	result: T;
	result_info?: { total_pages?: number; count?: number };
}
type Options = { method?: "GET" | "POST" | "DELETE"; body?: unknown; missingOK?: boolean };

/** Raises only fixed, secret-free provider diagnostics. */
function assertProvider(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

/** Accepts only unambiguous single-entry policy fields. */
function single<T>(items: T[] | undefined): T | undefined {
	return Array.isArray(items) && items.length === 1 ? items[0] : undefined;
}

/**
 * Strips request headers, response bodies and fetch errors from failures.
 *
 * @return Null only for explicitly tolerated missing resources.
 */
async function request<T>(
	token: string,
	path: string,
	{ method = "GET", body, missingOK = false }: Options = {},
): Promise<Reply<T> | null> {
	let response: Response, data: Reply<T>;
	try {
		response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
			method,
			// Never forward the management token to a redirect target.
			redirect: "manual",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			signal: AbortSignal.timeout(8000),
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			throw new Error("Cloudflare redirect refused");
		}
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
	assertProvider(
		response.ok &&
			(data?.success === true || dnsDelete) &&
			!data?.errors?.length &&
			data?.result !== undefined,
		`Cloudflare ${method} failed (HTTP ${response.status})`,
	);
	return data;
}

/** Binds resource searches and ownership predicates to one lease and account. */
function broker(env: Config, lease: BrokerLease) {
	const { CF_ACCOUNT_ID: account, CF_ZONE_ID: zone, CF_API_TOKEN: token } = env;
	const { id, resources } = lease;
	const hostname = lease.hostname.toLowerCase();
	assertProvider(
		dnsId.test(account) &&
			dnsId.test(zone) &&
			token &&
			uuid.test(id) &&
			hostname.length <= 253 &&
			fqdn.test(hostname),
		"Invalid Cloudflare configuration or lease",
	);
	const name = leaseName(env.LEASE_PREFIX, id);
	/** Requires a result unless the operation explicitly allows a missing resource. */
	function api<T = ProviderObject>(
		path: string,
		options: Options & { missingOK: true },
	): Promise<Reply<T> | null>;
	function api<T = ProviderObject>(
		path: string,
		options?: Options & { missingOK?: false },
	): Promise<Reply<T>>;
	function api<T>(path: string, options?: Options) {
		return request<T>(token, path, options);
	}
	const tunnel: Resource = {
		key: "tunnel_id",
		path: `/accounts/${account}/cfd_tunnel`,
		format: uuid,
		filter: { name, is_deleted: "false" },
		owns: (t) =>
			t.name === name &&
			t.config_src === "local" &&
			!t.remote_config &&
			(t.account_tag == null || t.account_tag === account) &&
			(t.tun_type == null || t.tun_type === "cfd_tunnel"),
	};
	const app: Resource = {
		key: "app_id",
		path: `/accounts/${account}/access/apps`,
		format: uuid,
		filter: { name, exact: "true" },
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
	const dns = (tunnelId: string | undefined): Resource => ({
		key: "dns_id",
		path: `/zones/${zone}/dns_records`,
		format: dnsId,
		filter: { name: hostname, type: "CNAME" },
		owns: (d) =>
			uuid.test(tunnelId ?? "") &&
			d.comment === name &&
			d.name === hostname &&
			(d.zone_id == null || d.zone_id === zone) &&
			d.type === "CNAME" &&
			d.content === `${tunnelId}.cfargotunnel.com` &&
			d.proxied === true,
	});

	/** Checks both provider identity and exact resource ownership before use. */
	function verify(resource: Resource, value: ProviderObject, expectedId?: string) {
		assertProvider(
			resource.format.test(value?.id) &&
				(!expectedId || value.id === expectedId) &&
				resource.owns(value),
			`Unexpected Cloudflare ${resource.key}`,
		);
		return value;
	}

	/**
	 * Recovers an unacknowledged creation only from a unique exact match.
	 * A saved ID locates a resource but cannot by itself authorize deletion.
	 */
	async function find(resource: Resource) {
		const { key, path, format, filter } = resource;
		const saved = resources[key];
		if (saved != null) {
			assertProvider(format.test(saved), `Invalid ${key}`);
			const data = await api(`${path}/${saved}`, { missingOK: true });
			if (data) {
				const value = verify(resource, data.result, saved);
				return resource === tunnel && value.deleted_at ? null : value;
			}
		}
		// Access requires at least five per page. Only count describes the
		// filtered page. total_count may include unrelated account resources.
		const query = new URLSearchParams({ ...filter, per_page: "5" });
		const { result, result_info: info } = await api<ProviderObject[]>(
			`${path}?${query.toString()}`,
		);
		assertProvider(
			Array.isArray(result) &&
				result.length <= 1 &&
				(info?.total_pages ?? 0) <= 1 &&
				(info?.count === undefined || info.count === result.length),
			`Ambiguous Cloudflare ${key}`,
		);
		if (!result.length) return null;
		const value = verify(resource, result[0], saved);
		assertProvider(resource !== tunnel || !value.deleted_at, "Unexpected deleted tunnel");
		return value;
	}

	return { api, name, hostname, tunnel, app, dns, find, verify };
}

/**
 * Verifies the effective Access policy before exposing the public route.
 *
 * @return Audience for the lease-bound connector.
 */
async function verifyAccess(
	api: ReturnType<typeof broker>["api"],
	path: string,
	app: ProviderObject,
	email: string,
	idp: string,
) {
	let policy = single(app.policies);
	// Some app responses identify the policy without expanding its rules.
	if (policy && uuid.test(policy.id) && policy.include == null) {
		const { result } = await api<Policy>(`${path}/${app.id}/policies/${policy.id}`);
		assertProvider(result?.id === policy.id, "Unexpected Cloudflare Access policy ID");
		policy = result;
	}
	const include = single(policy?.include);
	const required = single(policy?.require);
	assertProvider(
		typeof app.aud === "string" &&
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
	return app.aud;
}

/**
 * Ensures the tunnel, Access app and DNS record in publication order.
 *
 * @param secret Single-tunnel credential derived by the Worker.
 * @param save Persists the cumulative resource IDs before the next provider call.
 * @return The verified tunnel ID and Access audience.
 * @throws If provider resources cannot be verified or checkpointed.
 */
export async function provision(
	env: Config,
	lease: BrokerLease,
	secret: string,
	save: (resources: Resources) => Promise<void>,
) {
	const { email } = lease;
	const idp = env.CF_IDP_ID;
	assertProvider(
		typeof idp === "string" &&
			(uuid.test(idp) || dnsId.test(idp)) &&
			emailPattern.test(email) &&
			/^[a-zA-Z0-9+/]{43}=$/.test(secret) &&
			btoa(atob(secret)) === secret,
		"Invalid identity or tunnel secret",
	);
	const { api, name, hostname, tunnel, app, dns, find, verify } = broker(env, lease);
	let resources = lease.resources;

	/** Recovers or creates a resource and checkpoints its verified ID. */
	async function ensure(resource: Resource, body: unknown) {
		let value = await find(resource);
		if (!value) {
			assertProvider(resources[resource.key] == null, `Missing saved ${resource.key}`);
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
	const aud = await verifyAccess(api, app.path, access, email, idp);
	await ensure(dns(tunnelId), {
		type: "CNAME",
		name: hostname,
		content: `${tunnelId}.cfargotunnel.com`,
		proxied: true,
		ttl: 1,
		comment: name,
	});
	return { tunnel_id: tunnelId, aud };
}

/**
 * Removes DNS and disconnects the tunnel before releasing Access protection.
 * Can be retried after partial provisioning or retirement.
 *
 * @throws If ownership is ambiguous or cleanup needs a later retry.
 */
export async function retire(env: Config, lease: BrokerLease) {
	const { api, tunnel, app, dns, find } = broker(env, lease);
	let active, tunnelError;
	try {
		active = await find(tunnel);
	} catch (error) {
		if (!uuid.test(lease.resources.tunnel_id ?? "")) throw error;
		tunnelError = error;
	}
	const record = dns(active?.id ?? lease.resources.tunnel_id);
	const deletion = { method: "DELETE", missingOK: true } as const;

	/** Confirms an acknowledged deletion or verifies absence after a missing result. */
	async function remove(resource: Resource, value: ProviderObject | null) {
		if (!value) return;
		const data = await api(`${resource.path}/${value.id}`, deletion);
		const removed = data ? data.result?.id === value.id : !(await find(resource));
		assertProvider(removed, `Incomplete deletion of ${resource.key}`);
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
