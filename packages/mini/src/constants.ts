/** One minute in milliseconds. */
export const minute = 60_000;
/** Retention and network digest rotation interval. */
export const day = 1440 * minute;
/** Maximum age for an actionable device heartbeat. */
export const onlineWindow = 6 * minute;
/** Heartbeat freshness required to present an active route. */
export const readyWindow = 30_000;
/** Canonical lowercase identifier shared by Mini devices, leases and events. */
export const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
/** Cloudflare account, zone and DNS record identifiers. */
export const dnsId = /^[\da-f]{32}$/i;
/** An individual Access principal without list or wildcard syntax. */
export const emailPattern = /^[^@\s*,]+@[^@\s*,]+$/;
/** Lowercase DNS name with at least two nonempty labels. */
export const fqdn = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/;
/** Narrows a Mini credential to its unpadded base64url representation. */
export function credential(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9_-]{43}$/.test(value);
}
