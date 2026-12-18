import { check, type Operator } from "./common.ts";

const maxBytes = 16 * 1024;

/**
 * Check the fixed PNG envelope produced by the client. Accept only 8-bit RGB or
 * RGBA with no ancillary chunks, animation or trailing data. The browser decodes
 * the pixels and keeps the default illustration if decoding fails.
 * @param value Base64 reported by an enrolled device.
 * @return Bounded PNG bytes, or null for an unsupported report.
 */
function decodeIcon(value: unknown) {
	if (typeof value !== "string" || value.length > 4 * Math.ceil(maxBytes / 3)) return null;
	let bytes: Uint8Array<ArrayBuffer>;
	try {
		bytes = Uint8Array.fromBase64(value, { lastChunkHandling: "strict" });
	} catch {
		return null;
	}
	if (
		bytes.length < 58 ||
		bytes.length > maxBytes ||
		bytes.subarray(0, 25).toHex() !== "89504e470d0a1a0a0000000d49484452000000800000008008" ||
		(bytes[25] !== 2 && bytes[25] !== 6) ||
		bytes[26] ||
		bytes[27] ||
		bytes[28] ||
		bytes.slice(-12).toHex() !== "0000000049454e44ae426082"
	)
		return null;
	const view = new DataView(bytes.buffer);
	let offset = 33;
	while (offset + 12 <= bytes.length - 12) {
		if (view.getUint32(offset + 4) !== 0x49444154) return null; // IDAT
		offset += 12 + view.getUint32(offset);
	}
	return offset === bytes.length - 12 ? bytes : null;
}

/** Derive the opaque URL component from the exact PNG bytes being stored. */
async function digest(bytes: Uint8Array<ArrayBuffer>) {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}

type HeartbeatRow = { scope: string; active_id: string | null };

/**
 * Apply optional icon changes in the same transaction as the credential check.
 * The second statement relies on changes() from the device UPDATE immediately
 * before it. Omitted or malformed images leave the previous icon alone.
 * @param report Authenticated heartbeat UPDATE with a RETURNING clause.
 * @param id Enrollment targeted by that same statement.
 * @param value Default PNG. An empty string clears both images.
 * @param darkValue Optional dark PNG, replaced together with the default.
 * @return The updated enrollment, or null when authorization failed.
 */
export async function reportWithIcon(
	db: D1Database,
	report: D1PreparedStatement,
	id: string,
	value: unknown,
	darkValue: unknown,
) {
	const bytes = decodeIcon(value);
	if (!bytes && value !== "") return report.first<HeartbeatRow>();
	const dark = decodeIcon(darkValue);
	if (bytes && darkValue !== undefined && !dark) return report.first<HeartbeatRow>();
	const change = bytes
		? db
				.prepare(`INSERT INTO device_icons(device_id,digest,png,dark_digest,dark_png)
 SELECT ?,?,?,?,? WHERE changes()=1
 ON CONFLICT(device_id) DO UPDATE SET digest=excluded.digest,png=excluded.png,
   dark_digest=excluded.dark_digest,dark_png=excluded.dark_png
 WHERE digest!=excluded.digest OR dark_digest IS NOT excluded.dark_digest`)
				.bind(id, await digest(bytes), bytes, dark ? await digest(dark) : null, dark)
		: db.prepare("DELETE FROM device_icons WHERE device_id=? AND changes()=1").bind(id);
	const [result] = await db.batch<HeartbeatRow>([report, change]);
	return result.results[0] ?? null;
}

/** Serve only the current image of an approved device within the operator's scope. */
export async function deviceIcon(env: Env, user: Operator, id: string, digest: string) {
	const bytes =
		await env.DB.prepare(`SELECT CASE WHEN i.digest=?3 THEN i.png ELSE i.dark_png END AS png
 FROM device_icons i JOIN devices d ON i.device_id=d.id
 WHERE d.id=?1 AND d.status='approved' AND d.scope=?2 AND ?3 IN (i.digest,i.dark_digest)`)
			.bind(id, user.scope, digest)
			.first<ArrayBuffer>("png");
	check(bytes, 404, "Device icon unavailable");
	return new Response(new Uint8Array(bytes), {
		headers: {
			"Content-Type": "image/png",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "private, no-store",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Content-Security-Policy": "default-src 'none'; sandbox",
		},
	});
}
