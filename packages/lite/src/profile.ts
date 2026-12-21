import { uuid } from "./constants.ts";
import type { Operator } from "./common.ts";
import { type Profile, validAvatar, validLabel } from "./operator.ts";

/** Keep identity text on one line, including in narrow account menus. */
function label(value: unknown) {
	if (typeof value !== "string") return null;
	const text = value.trim();
	return validLabel(text, 128) ? text : null;
}

/** Ignore addresses returned in place of display names. */
function displayName(value: unknown) {
	const text = label(value);
	return text && !text.includes("@") ? text : null;
}

/** Read only display labels from a verified Access JWT. */
export function assertionName(payload: Record<string, unknown>) {
	const custom = payload.custom as { name?: unknown; oidc_fields?: { name?: unknown } } | undefined;
	return (
		displayName(custom?.name) ?? displayName(custom?.oidc_fields?.name) ?? displayName(payload.name)
	);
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
		fullName: user.fullName ?? null,
		scopeName: label(env.SCOPE_NAMES?.[scope]),
	};
	const directory = env.ENTRA_PHOTOS;
	if (directory?.tenantId || directory?.clientId) {
		// Never fall back to an imported photo from a different directory.
		if (uuid.test(directory.tenantId) && uuid.test(directory.clientId))
			profile.entraPhotos = { tenantId: directory.tenantId, clientId: directory.clientId };
	} else {
		// The caller cannot select another email. A missing sync or unavailable
		// database must never suppress a verified name or affect authorization.
		try {
			const saved = await env.DB.prepare(
				"SELECT display_name, avatar_jpeg FROM operator_profiles WHERE email = ?",
			)
				.bind(email)
				.first<{ display_name: string; avatar_jpeg: string | null }>();
			profile.fullName ??= displayName(saved?.display_name);
			if (validAvatar(saved?.avatar_jpeg)) profile.avatarJpeg = saved.avatar_jpeg;
		} catch {
			// An operator can use Lite even before the optional photo is available.
		}
	}
	if (profile.fullName && profile.scopeName) return profile;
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
		profile.fullName ??= displayName(info.oidc_fields?.name) ?? displayName(info.name);
		profile.scopeName ??= groupName(info.groups, scope);
	} catch {
		// Profile availability must never block access to an authorized device list.
	}
	return profile;
}
