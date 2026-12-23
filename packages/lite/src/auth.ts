import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { check, hash, type Operator } from "./common.ts";
import { assertionName } from "./profile.ts";
import { emailPattern, uuid } from "./constants.ts";

/** Narrows a Lite credential to its unpadded base64url representation. */
export function credential(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9_-]{43}$/.test(value);
}

const scopePattern = /^[a-z0-9_-]{1,48}$/;

let jwks: { issuer: string; key: JWTVerifyGetKey } | undefined;

/** Effective permissions after validating the scope and explicit boolean flags. */
export type Role = Pick<Operator, "scope" | "admin" | "ssh">;

/**
 * Reads the role map without letting invalid configuration abort device polling.
 *
 * @return Valid scoped roles, or null if the map is unavailable.
 */
export function parseOperators(env: Env): Record<string, Role> | null {
	let data: unknown;
	try {
		data = JSON.parse(env.OPERATORS);
	} catch {
		return null;
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const roles: Record<string, Role> = Object.create(null);
	for (const [email, role] of Object.entries(data)) {
		if (
			!emailPattern.test(email) ||
			!role ||
			typeof role.scope !== "string" ||
			!scopePattern.test(role.scope)
		)
			continue;
		roles[email] = { scope: role.scope, admin: role.admin === true, ssh: role.ssh === true };
	}
	for (const [id, scope] of Object.entries(env.OPERATOR_GROUPS ?? {})) {
		if (uuid.test(id) && typeof scope === "string" && scopePattern.test(scope))
			roles["group:" + id] = { scope, admin: false, ssh: false };
	}
	return roles;
}

/**
 * Returns current operator permissions for lease and action checks, or null on invalid settings.
 *
 * @param email Normalized address recorded when the request was authorized.
 * @param group Original group ID, or null for an explicitly assigned role.
 * @return Effective permissions or null for an unavailable or unknown operator.
 */
export function roleFor(env: Env, email: string, group: string | null) {
	const roles = parseOperators(env);
	if (!roles) return null;
	if (group === null) return roles[email] ?? null;
	// A later explicit assignment supersedes the original group authorization.
	return roles[email] ? null : (roles["group:" + group] ?? null);
}

/**
 * Extracts a device bearer token and returns only its digest.
 *
 * @throws Problem with status 401 for an absent or malformed bearer token.
 */
export async function credentialHash(req: Request) {
	const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
	check(credential(token), 401, "Device credential required");
	return hash(token);
}

/**
 * Matches only exact directory IDs in a verified Access token. A user in more
 * than one configured group needs an explicit role to choose their scope.
 */
function groupRole(roles: Record<string, Role>, payload: Record<string, unknown>) {
	const custom = payload.custom as
		| { groups?: unknown; oidc_fields?: { groups?: unknown } }
		| undefined;
	const claim = custom?.groups ?? custom?.oidc_fields?.groups;
	const groups = typeof claim === "string" ? [claim] : claim;
	if (!Array.isArray(groups) || typeof payload.exp !== "number") return;
	const matches = new Set<string>();
	for (const id of groups) {
		if (typeof id === "string" && uuid.test(id) && roles["group:" + id]) matches.add(id);
	}
	if (matches.size !== 1) return;
	const [id] = matches;
	return { ...roles["group:" + id], group: { id, expires: payload.exp * 1000 } };
}

/**
 * Verifies Cloudflare Access claims and resolves the operator's current role.
 *
 * @return The verified identity and effective permissions.
 * @throws Problem with status 401 for invalid claims, 403 for missing access or 503 for unavailable configuration.
 */
export async function operator(req: Request, env: Env): Promise<Operator> {
	const token = req.headers.get("Cf-Access-Jwt-Assertion");
	check(token, 401, "Sign in through Cloudflare Access");
	check(
		/^[a-z0-9-]{1,63}$/.test(env.ACCESS_TEAM) && /^[a-f0-9]{64}$/.test(env.ACCESS_AUD),
		503,
		"Access configuration missing",
	);
	const issuer = "https://" + env.ACCESS_TEAM + ".cloudflareaccess.com";
	if (jwks?.issuer !== issuer)
		jwks = { issuer, key: createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs")) };
	const result = await jwtVerify(token, jwks.key, {
		algorithms: ["RS256"],
		issuer,
		audience: env.ACCESS_AUD,
		requiredClaims: ["exp", "sub", "email"],
	}).catch(() => null);
	check(result, 401, "Session invalid or expired");
	const { email, sub: subject, iat } = result.payload;
	check(
		typeof email === "string" &&
			typeof subject === "string" &&
			subject.length > 0 &&
			emailPattern.test(email),
		401,
		"Session invalid or expired",
	);
	const roles = parseOperators(env);
	check(roles, 503, "Operator configuration unavailable");
	const role = roles[email.toLowerCase()] ?? groupRole(roles, result.payload);
	check(role, 403, "Operator access is disabled");
	return {
		email: email.toLowerCase(),
		subject,
		...role,
		fullName: assertionName(result.payload),
		issuedAt: typeof iat === "number" && Number.isSafeInteger(iat) && iat > 0 ? iat : undefined,
	};
}
