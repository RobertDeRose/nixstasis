/** @fileoverview Keep the device-reported uplink separate from the router match. */
import { encode, hmacSha256, type Device } from "./common.ts";
import { day, onlineWindow } from "./constants.ts";
import { ipLiteral, parseUplink } from "./operator.ts";

/** Compare public addresses by a daily digest without returning them to operators. */
export async function networkHint(req: Request, env: Env) {
	const ip = ipLiteral(req.headers.get("CF-Connecting-IP"));
	if (!ip || !env.TUNNEL_SEED) return null;
	return (
		await hmacSha256(env.TUNNEL_SEED, "lite:network:" + Math.floor(Date.now() / day) + ":" + ip)
	).toHex();
}

/** Derive a separate encryption key once per heartbeat or list request. */
export async function networkKey(env: Env) {
	if (!env.TUNNEL_SEED) return null;
	const bytes = await hmacSha256(env.TUNNEL_SEED, "lite:uplink:v1");
	return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Store only the digest for clients without an uplink. Bind encrypted details to this heartbeat. */
export async function sealNetwork(
	req: Request,
	env: Env,
	id: string,
	seen: number,
	value: unknown,
) {
	const hint = await networkHint(req, env);
	const uplink = parseUplink(value);
	if (!uplink) return hint;
	const key = await networkKey(env);
	if (!key) return hint;
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const data = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: encode(id + ":" + seen) },
		key,
		encode(JSON.stringify(uplink)),
	);
	return (hint ?? "") + "." + iv.toBase64() + "." + new Uint8Array(data).toBase64();
}

/** Read only fresh approved devices after the list query enforces scope. Hints never grant access. */
export async function networkView(
	d: Pick<Device, "network" | "status" | "last_seen" | "id">,
	key: CryptoKey | null,
	operatorHint: string | null,
	now: number,
) {
	if (d.status !== "approved" || !d.network || now - d.last_seen > onlineWindow)
		return { uplink: null, sharedIp: false };
	const [hint, iv, data] = d.network.split(".");
	const sharedIp = !!operatorHint && operatorHint === hint;
	if (!key || !iv || !data) return { uplink: null, sharedIp };
	try {
		const plain = await crypto.subtle.decrypt(
			{
				name: "AES-GCM",
				iv: Uint8Array.fromBase64(iv),
				additionalData: encode(d.id + ":" + d.last_seen),
			},
			key,
			Uint8Array.fromBase64(data),
		);
		return { uplink: parseUplink(JSON.parse(new TextDecoder().decode(plain))), sharedIp };
	} catch {
		// A rotated seed or damaged row must not prevent the rest of the list from loading.
		return { uplink: null, sharedIp };
	}
}
