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
	last_seen: number;
	web: number;
	identify: number;
	label: string | null;
	host: string | null;
	network: string | null;
	ssh_host: string | null;
	ssh_pin: string | null;
	active_id: string | null;
	fault: number;
};

/** Verified Access identity and permissions in its assigned scope. */
export type Operator = {
	email: string;
	subject: string;
	scope: string;
	admin: boolean;
	ssh: boolean;
};

/** Active reservation, retained through provider cleanup. */
export type Lease = {
	id: string;
	device_id: string;
	kind: "web" | "ssh";
	ssh_key: string | null;
	email: string;
	subject: string;
	hostname: string;
	expires: number;
	busy_until: number;
	recheck: number;
	phase: "creating" | "waiting" | "closing";
	resources: string;
	tunnel_id: string | null;
	aud: string | null;
};

/** Headers common to all Mini API responses, including errors. */
export const apiHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/** Wraps successful API data in the client envelope. */
export function json(data: unknown, status = 200) {
	return Response.json({ data }, { status, headers: apiHeaders });
}

/** Untrusted JSON object whose fields require endpoint validation. */
export type Body = Record<string, unknown>;

/** Reads one bounded JSON object, including requests without a Content-Length. */
export async function body(req: Request): Promise<Body> {
	check(
		req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json",
		415,
		"Expected JSON",
	);
	const max = 32768;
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
	let data;
	try {
		data = JSON.parse(text + decoder.decode());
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

/** Derives a domain-separated signature using the deployment's ASCII seed.
 * @param message A purpose-prefixed input including the lease or day.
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

/** Records a successful single-row mutation.
 * Place immediately after its mutation in the same D1 batch. SQLite changes()
 * refers to the previous statement, so a lost race produces no audit row.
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
