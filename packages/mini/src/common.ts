export class Problem extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export function check(condition: unknown, status: number, reason: string): asserts condition {
	if (!condition) throw new Problem(status, reason);
}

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
	ssh_host: string | null;
	ssh_pin: string | null;
	active_id: string | null;
	fault: number;
};

export type Operator = {
	email: string;
	subject: string;
	scope: string;
	admin: boolean;
	ssh: boolean;
};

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

export function json(data: unknown, status = 200) {
	return Response.json({ data }, { status, headers: { "Cache-Control": "no-store" } });
}

export type Body = Record<string, unknown>;

export async function body(req: Request): Promise<Body> {
	check(
		req.headers.get("content-type")?.split(";")[0]?.trim() === "application/json",
		415,
		"Expected JSON",
	);
	const max = 32768;
	check(Number(req.headers.get("content-length")) <= max, 413, "Request too large");
	const reader = req.body?.getReader();
	check(reader, 400, "Missing body");
	const decoder = new TextDecoder();
	let text = "",
		size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		check(size <= max, 413, "Request too large");
		text += decoder.decode(value, { stream: true });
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

export const encode = (s: string) => new TextEncoder().encode(s);
export const hash = async (s: string) =>
	new Uint8Array(await crypto.subtle.digest("SHA-256", encode(s))).toHex();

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
