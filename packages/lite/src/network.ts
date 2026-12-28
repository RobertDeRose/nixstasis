/** @fileoverview Keep the device-reported uplink separate from the router match. */
import { encode, hmacSha256, type Device } from "./common.ts";
import { day, onlineWindow } from "./constants.ts";
import { ipLiteral, parseUplink } from "./operator.ts";

/** Compares public addresses by a daily digest without returning them to operators. */
export async function networkHint(env: Env, address: string | null) {
	const ip = ipLiteral(address);
	if (!ip || !env.TUNNEL_SEED) return null;
	return (
		await hmacSha256(env.TUNNEL_SEED, "lite:network:" + Math.floor(Date.now() / day) + ":" + ip)
	).toHex();
}

/** Derives an encryption key for uplinks that differs from every other use of the seed. */
export async function networkKey(env: Env) {
	if (!env.TUNNEL_SEED) return null;
	const bytes = await hmacSha256(env.TUNNEL_SEED, "lite:uplink:v1");
	return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Binds encrypted details to this heartbeat. Stores only the digest without an uplink. */
export async function sealNetwork(
	env: Env,
	id: string,
	seen: number,
	address: string | null,
	value: unknown,
) {
	const hint = await networkHint(env, address);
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

type StoredNetwork = Pick<Device, "network" | "last_seen" | "id">;

/** Splits a stored record. A rotated seed or damaged row has no readable uplink. */
async function openNetwork(d: StoredNetwork, key: CryptoKey | null) {
	const [hint, iv, data] = (d.network ?? "").split(".");
	if (!key || !iv || !data) return { hint, uplink: null };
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
		return { hint, uplink: parseUplink(JSON.parse(new TextDecoder().decode(plain))) };
	} catch {
		return { hint, uplink: null };
	}
}

/**
 * Compares a stored record with a new report. Sealing the report again always gives a different
 * record, so this compares the contents. The digest also changes once a day.
 */
export async function sameNetwork(
	env: Env,
	d: StoredNetwork,
	address: string | null,
	value: unknown,
) {
	const { hint, uplink } = await openNetwork(d, await networkKey(env));
	const next = parseUplink(value);
	return (
		hint === ((await networkHint(env, address)) ?? "") &&
		uplink?.ip === next?.ip &&
		uplink?.interface === next?.interface
	);
}

/** Reads only fresh approved devices after the list query enforces scope. Hints never grant access. */
export async function networkView(
	d: StoredNetwork & Pick<Device, "status">,
	key: CryptoKey | null,
	operatorHint: string | null,
	now: number,
) {
	if (d.status !== "approved" || !d.network || now - d.last_seen > onlineWindow)
		return { uplink: null, sharedIp: false };
	const { hint, uplink } = await openNetwork(d, key);
	return { uplink, sharedIp: !!operatorHint && operatorHint === hint };
}
