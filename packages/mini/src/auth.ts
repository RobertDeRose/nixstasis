import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { check, type Operator } from "./common";

let jwks: { issuer: string; key: JWTVerifyGetKey } | undefined;

export function scopeFor(env: Env, email: string) {
	const roles = JSON.parse(env.OPERATORS);
	const role = Object.hasOwn(roles, email) ? roles[email] : null;
	if (!role || typeof role.scope !== "string" || !/^[a-z0-9_-]{1,48}$/.test(role.scope))
		return null;
	return { scope: role.scope, admin: role.admin === true, ssh: role.ssh === true };
}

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
	const email = result?.payload.email;
	const subject = result?.payload.sub;
	check(
		typeof email === "string" &&
			typeof subject === "string" &&
			subject.length > 0 &&
			/^[^\s@]+@[^\s@]+$/.test(email),
		401,
		"Session invalid or expired",
	);
	const role = scopeFor(env, email.toLowerCase());
	check(role, 403, "Operator access is disabled");
	return { email: email.toLowerCase(), subject, ...role };
}
