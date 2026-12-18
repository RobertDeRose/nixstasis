import type { Operator } from "./common.ts";
import type { Profile } from "./operator.ts";

/** Keep identity text on one line, including in narrow account menus. */
function label(value: unknown) {
	if (typeof value !== "string") return null;
	const text = value.trim();
	return text.length <= 128 &&
		/[^\s\p{Cf}]/u.test(text) &&
		!/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(text)
		? text
		: null;
}

/**
 * Use only directory entries matching the current scope, never an arbitrary
 * membership. A Lite scope need not correspond to a directory group.
 */
function groupName(groups: unknown, scope: string) {
	if (!Array.isArray(groups)) return null;
	for (const group of groups) {
		if (!group || typeof group !== "object") continue;
		if (
			[group.id, group.mailNickname, group.name, group.displayName].some(
				(key) => label(key)?.toLowerCase() === scope,
			)
		) {
			const name = label(group.displayName) ?? label(group.name);
			if (name) return name;
		}
	}
	return null;
}

/**
 * Look up presentation fields only after operator() verified the Access assertion
 * and resolved permissions. The team URL is pinned by the verified issuer.
 * @return Just the current operator's labels, even if Access is unavailable.
 */
export async function operatorProfile(req: Request, env: Env, user: Operator): Promise<Profile> {
	const { email, scope } = user;
	const profile: Profile = {
		email,
		scope,
		fullName: null,
		scopeName: label(env.SCOPE_NAMES?.[scope]),
	};
	const token = req.headers.get("Cf-Access-Jwt-Assertion");
	if (!token) return profile;
	try {
		const response = await fetch(
			"https://" + env.ACCESS_TEAM + ".cloudflareaccess.com/cdn-cgi/access/get-identity",
			{
				headers: { cookie: "CF_Authorization=" + token },
				redirect: "error",
				cache: "no-store",
				signal: AbortSignal.timeout(3000),
			},
		);
		if (!response.ok) return profile;
		const info = await response.json<{
			email?: string;
			name?: string;
			oidc_fields?: { name?: string };
			groups?: unknown;
		}>();
		if (typeof info?.email !== "string" || info.email.toLowerCase() !== email) return profile;
		for (const field of [info.name, info.oidc_fields?.name]) {
			const name = label(field);
			if (name && !name.includes("@")) {
				profile.fullName = name;
				break;
			}
		}
		profile.scopeName ??= groupName(info.groups, scope);
	} catch {
		// Profile availability must never block access to an authorized device list.
	}
	return profile;
}
