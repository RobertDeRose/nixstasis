/** @fileoverview Confirm the public Access login before disclosing a new lease. */
import { fqdn, leaseName, uuid } from "./constants.ts";
import type { Lease } from "./common.ts";

/** Allow a local absolute path without ambiguous segments or URL components. */
function validPath(path: unknown): path is string {
	if (path === "/") return true;
	if (typeof path !== "string" || path.length > 1024 || !path.startsWith("/")) return false;
	const segments = path.slice(1).split("/");
	if (segments.at(-1) === "") segments.pop();
	return segments.every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part));
}

/**
 * Resolve a web launch path from deployment configuration.
 * @param paths Map of enrollment UUIDs to paths.
 * @param device Approved device UUID.
 * @return The configured path, the root for an unmapped device, or null for invalid configuration.
 */
export function webPath(paths: Env["WEB_PATHS"], device: string): string | null {
	if (!paths || typeof paths !== "object" || Array.isArray(paths)) return null;
	if (!Object.hasOwn(paths, device)) return "/";
	const path = paths[device];
	return validPath(path) ? path : null;
}

/** Stop reading after the bounded login page or the expected application name. */
async function namesApplication(response: Response, name: string) {
	if (!response.body) return false;
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let tail = "";
	let remaining = 128 * 1024;
	try {
		while (remaining > 0) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = tail + decoder.decode(value.subarray(0, remaining), { stream: true });
			if (chunk.includes(name)) return true;
			tail = chunk.slice(1 - name.length);
			remaining -= value.length;
		}
		return false;
	} finally {
		await reader.cancel();
	}
}

type Route = Pick<Lease, "id" | "kind" | "hostname" | "aud">;

/**
 * Check the unsigned browser route without forwarding request cookies or tokens.
 * A redirect alone can precede the Access application reaching the login service.
 * @param env Team and DNS zone for the deployment.
 * @param lease Existing reservation with the expected Access audience.
 * @param path Exact destination used by the dashboard or SSH client.
 * @return False on propagation delays, malformed redirects or network errors.
 */
export async function accessReady(
	env: Pick<Env, "ACCESS_TEAM" | "TUNNEL_ZONE">,
	lease: Route,
	path: string,
) {
	const { id, kind, hostname, aud } = lease;
	if (
		!uuid.test(id) ||
		!validPath(path) ||
		!aud ||
		!/^[a-f0-9]{64}$/i.test(aud) ||
		!fqdn.test(hostname) ||
		(hostname !== kind + "-" + id + "." + env.TUNNEL_ZONE &&
			!(kind === "ssh" && hostname === "term-" + id + "." + env.TUNNEL_ZONE)) ||
		!/^[a-z0-9-]+$/.test(env.ACCESS_TEAM)
	)
		return false;
	const login = "https://" + env.ACCESS_TEAM + ".cloudflareaccess.com";
	const options: RequestInit = {
		redirect: "manual",
		cache: "no-store",
		signal: AbortSignal.timeout(5000),
		headers: { Accept: "text/html" },
	};
	try {
		const edge = await fetch("https://" + hostname + path, options);
		await edge.body?.cancel();
		const location = edge.headers.get("location");
		if (edge.status !== 302 || !location) return false;
		const target = new URL(location);
		if (
			target.origin !== login ||
			target.username ||
			target.password ||
			target.hash ||
			target.pathname !== "/cdn-cgi/access/login/" + hostname ||
			target.searchParams.getAll("kid").length !== 1 ||
			target.searchParams.get("kid") !== aud ||
			target.searchParams.getAll("redirect_url").length !== 1 ||
			target.searchParams.get("redirect_url") !== path
		)
			return false;

		const page = await fetch(target, options);
		if (
			page.status !== 200 ||
			page.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/html"
		) {
			await page.body?.cancel();
			return false;
		}
		return await namesApplication(page, leaseName(id));
	} catch {
		return false;
	}
}
