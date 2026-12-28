import type { NameSync, Session } from "./operator.ts";

/** An HTTP failure with a message safe for the caller. */
export class Problem extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** Throws a Problem when a request or configuration precondition fails. */
export function check(condition: unknown, status: number, reason: string): asserts condition {
	if (!condition) throw new Problem(status, reason);
}

/** Stored device row, including nullable identification and SSH reports. */
export type Device = {
	id: string;
	mac: string;
	name: string;
	status: "pending" | "approved" | "rejected";
	scope: string | null;
	proof_hash: string | null;
	proposed_hash: string | null;
	runtime_hash: string | null;
	/** Keyed digest of the enrollment key from the latest pending registration. */
	key_hash: string | null;
	last_seen: number;
	/** Capability flags from the latest heartbeat, encoded as 0 or 1. */
	web: number;
	action_catalog: string | null;
	label: string | null;
	display_name: string | null;
	name_sync: NameSync;
	name_revision: string | null;
	host: string | null;
	/** Daily egress digest and optional encrypted uplink, cleared after expiry. */
	network: string | null;
	/** Current reported SSH key, which can differ from the administrator's pin. */
	ssh_host: string | null;
	ssh_pin: string | null;
	terminal_key: string | null;
	/** Lease whose connector and, for SSH, authorized key the device confirmed. */
	active_id: string | null;
	/** Set to 1 when the last connection report included an error. */
	fault: number;
};

/** Verified Access identity and permissions in its assigned scope. */
export type Operator = {
	/** Group-based access ends with the verified Access assertion. */
	group?: { id: string; expires: number };
	/** Display only. Never used for access, ownership or audit. */
	fullName?: string | null;
	/** Access application token issue time in seconds, for profile refresh only. */
	issuedAt?: number;
	email: string;
	subject: string;
	scope: string;
	admin: boolean;
	ssh: boolean;
};

/** Binds Review edits and action requests to the operator across token renewals. */
export function operatorKey(user: Operator) {
	return hash(JSON.stringify([user.subject, user.scope, user.email]));
}

/** Active reservation, retained through provider cleanup. */
export type Lease = {
	/** The originating signed group grant, absent for explicit email roles. */
	access_group: string | null;
	group_expires: number | null;
	id: string;
	/** Null for a spare session that no device has taken yet. */
	device_id: string | null;
	kind: Session["kind"];
	ssh_key: string | null;
	email: string;
	subject: string;
	hostname: string;
	expires: number;
	/** Provisioning or cleanup lock deadline in epoch milliseconds. */
	busy_until: number;
	/** A value of 1 requires a second cleanup pass for delayed provider writes. */
	recheck: number;
	phase: "creating" | "waiting" | "closing";
	/** JSON with verified provider IDs, the provisioning time and the verified Access path. */
	resources: string;
	tunnel_id: string | null;
	aud: string | null;
};

/** Headers common to all Lite API responses, including errors. */
const apiHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/** Wraps successful API data in the client envelope. */
export function json(data: unknown, status = 200) {
	return Response.json({ data }, { status, headers: apiHeaders });
}

/**
 * Sends an expected API problem or a generic service failure.
 *
 * @param error Untrusted exception. Only Problem messages may reach the client.
 * @return A non-cacheable error response.
 */
export function problem(error: unknown) {
	const { status, ...message } = failure(error);
	return Response.json(message, { status, headers: apiHeaders });
}

/** Describes an exception without exposing the details of an unexpected one. */
export function failure(error: unknown) {
	if (error instanceof Problem) return { error: error.message, status: error.status };
	console.error("Lite request failed");
	return { error: "Service unavailable", status: 503 };
}

/**
 * Charges a registration, pairing or physical event against its own rate limit.
 *
 * @param key Source IP or purpose-prefixed identity.
 * @throws Problem with status 429 when the key has exhausted its allowance.
 */
export async function limit(env: Env, key: string) {
	check((await env.ENROLL.limit({ key })).success, 429, "Slow down");
}

/** Untrusted JSON object whose fields require endpoint validation. */
type Body = Record<string, unknown>;

/**
 * Reads one bounded JSON object, including requests without a Content-Length.
 *
 * @param req Incoming request. Consumes its stream and cancels oversized bodies.
 * @param max Maximum encoded body size in bytes.
 * @return A JSON object for endpoint-specific validation.
 * @throws Problem with status 400, 413 or 415 for an invalid request.
 */
export async function body(req: Request, max = 32 * 1024): Promise<Body> {
	check(
		req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json",
		415,
		"Expected JSON",
	);
	const declared = Number(req.headers.get("content-length"));
	const reader = req.body?.getReader();
	check(reader, 400, "Missing body");
	const decoder = new TextDecoder();
	let text = "",
		size = 0;
	try {
		check(declared <= max, 413, "Request too large");
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			check(size <= max, 413, "Request too large");
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		if (size > max || declared > max) await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	return parseObject(text + decoder.decode());
}

/** Parses one JSON object from an untrusted request or socket message. */
export function parseObject(text: string): Body {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Problem(400, "Invalid JSON");
	}
	check(data && typeof data === "object" && !Array.isArray(data), 400, "Expected object");
	return data;
}

/** Encodes UTF-8 before hashing or signing. */
export const encode = (s: string) => new TextEncoder().encode(s);
/** Returns the lowercase SHA-256 digest used to compare credentials. */
export const hash = async (s: string) =>
	new Uint8Array(await crypto.subtle.digest("SHA-256", encode(s))).toHex();

/**
 * Derives a domain-separated signature using the deployment's ASCII seed.
 *
 * @param seed Lowercase hex string used as ASCII key bytes.
 * @param message A purpose-prefixed input including the lease or day.
 * @return The raw 32-byte signature.
 * @throws Problem with status 503 if the deployment seed is invalid.
 */
export async function hmacSha256(seed: string, message: string) {
	check(/^[0-9a-f]{64}$/.test(seed), 503, "Tunnel seed missing");
	const key = await crypto.subtle.importKey(
		"raw",
		encode(seed),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return new Uint8Array(await crypto.subtle.sign("HMAC", key, encode(message)));
}

/**
 * Records a successful single-row mutation.
 * Place immediately after its mutation in the same D1 batch. SQLite changes()
 * refers to the previous statement, so a lost race produces no audit row.
 *
 * @return A prepared statement for that batch.
 */
export function audit(
	db: D1Database,
	id: string,
	actor: string,
	action: string,
	lease: string | null = null,
) {
	return db
		.prepare(
			"INSERT INTO audit(at,device_id,actor,action,lease_id) SELECT ?,?,?,?,? WHERE changes()=1",
		)
		.bind(Date.now(), id, actor, action, lease);
}
