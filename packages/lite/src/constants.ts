/** @fileoverview Import-free values shared by the browser, Worker and Node broker tests. */

/** Maximum number of devices in one operator snapshot. */
export const deviceListLimit = 250;
/** One minute in milliseconds. */
export const minute = 60_000;
/** Retention interval for physical button events. */
export const day = 1440 * minute;
/** Maximum age for an actionable device heartbeat. */
export const onlineWindow = 6 * minute;
/** Heartbeat freshness required to present an active route. */
export const readyWindow = 30_000;
/** Colon-separated hardware address used for enrollment and pending lookup. */
export const macAddress = /^([a-f\d]{2}:){5}[a-f\d]{2}$/i;
/** Devices that each scope can pre-approve at once. */
export const expectedLimit = 250;
/** Printable ASCII secret shared by a device and the administrators who approve it. */
export const enrollmentKey = /^[!-~]{16,128}$/;
/** Start of a pending proof's digest, read on the device. The source also serves as an input pattern. */
export const pairingCode = /^[a-fA-F\d]{12}$/;
/** Canonical lowercase identifier shared by Lite devices, leases and events. */
export const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
/** Lowercase text that starts Cloudflare resource names and needs no escaping on the Access login page. */
const leasePrefix = /^[a-z\d][a-z\d-]{0,30}-$/;
/**
 * Checks that the login page shows a session's name only once its Access application exists. The page always shows
 * the hostname, such as web-<uuid>, so the hostname must not contain the name.
 */
export function validLeasePrefix(prefix: string) {
	return (
		leasePrefix.test(prefix) && !["web-", "ssh-", "term-"].some((route) => route.endsWith(prefix))
	);
}
/**
 * Stable Cloudflare resource name for provisioning, login checks and cleanup.
 * @param prefix The deployment's LEASE_PREFIX setting.
 * @throws When the prefix is invalid.
 */
export function leaseName(prefix: string, id: string) {
	if (!validLeasePrefix(prefix)) throw new Error("Invalid LEASE_PREFIX");
	return prefix + id;
}
/** Cloudflare account, zone and DNS record identifiers. */
export const dnsId = /^[\da-f]{32}$/i;
/** An individual Access principal without list or wildcard syntax. */
export const emailPattern = /^[^@\s*,]+@[^@\s*,]+$/;
/** Lowercase DNS name with at least two nonempty labels. */
export const fqdn = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/;
/** Longest zone in which the hostname of a browser terminal, `term-<uuid>.<zone>`, fits into 253 characters. */
export const maxTerminalZone = 211;

/** Checks a browser destination against its reservation when the deployment zone is unknown. */
export function leaseHost(hostname: string, route: "web" | "ssh" | "term", id: string) {
	const prefix = route + "-" + id + ".";
	return (
		uuid.test(id) &&
		hostname.length <= 253 &&
		hostname.startsWith(prefix) &&
		fqdn.test(hostname.slice(prefix.length))
	);
}

/** Allows a local absolute path without ambiguous segments or URL components. */
export function validPath(path: unknown): path is string {
	if (path === "/") return true;
	if (typeof path !== "string" || path.length > 1024 || !path.startsWith("/")) return false;
	const segments = path.slice(1).split("/");
	if (segments.at(-1) === "") segments.pop();
	return segments.every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part));
}
