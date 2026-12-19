/** @fileoverview Import-free values shared by the browser, Worker and Node broker tests. */

/** Maximum number of devices in one operator snapshot. */
export const deviceListLimit = 250;
/** One minute in milliseconds. */
export const minute = 60_000;
/** Retention and network digest rotation interval. */
export const day = 1440 * minute;
/** Maximum age for an actionable device heartbeat. */
export const onlineWindow = 6 * minute;
/** Heartbeat freshness required to present an active route. */
export const readyWindow = 30_000;
/** Colon-separated hardware address used for enrollment and pending lookup. */
export const macAddress = /^([a-f\d]{2}:){5}[a-f\d]{2}$/i;
/** Canonical lowercase identifier shared by Lite devices, leases and events. */
export const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
/** Stable Cloudflare resource name for provisioning, login checks and cleanup. */
export function leaseName(id: string) {
	return "nixstasis-lite-" + id;
}
/** Cloudflare account, zone and DNS record identifiers. */
export const dnsId = /^[\da-f]{32}$/i;
/** An individual Access principal without list or wildcard syntax. */
export const emailPattern = /^[^@\s*,]+@[^@\s*,]+$/;
/** Lowercase DNS name with at least two nonempty labels. */
export const fqdn = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/;
