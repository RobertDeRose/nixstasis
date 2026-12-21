/** @fileoverview Shared operator API contract. Keep this module free of runtime dependencies. */

/** Supported access routes. */
export const SESSION_KINDS = ["web", "ssh"] as const;
/** Session states, including the per-viewer readiness and ownership decisions. */
export const SESSION_STATES = [
	"creating",
	"waiting",
	"checking",
	"ready",
	"closing",
	"busy",
] as const;

/** Public local choices for this generation of the device process. */
export type Catalog = {
	revision: string;
	items: { id: string; label: string; type: "quick" | "menu"; timeout?: number }[];
};

/** Outcomes that may appear in the device detail view. */
export const RUN_STATES = [
	"queued",
	"sent",
	"running",
	"succeeded",
	"failed",
	"cancelled",
	"unconfirmed",
	"expired",
] as const;
/** Public status without script content, output or actor identity. */
export type ActionRun = {
	id: string;
	label: string;
	state: (typeof RUN_STATES)[number];
	tracked?: boolean;
	type: "quick" | "menu";
	busy?: boolean;
	message?: string;
	exitCode?: number;
	percent?: number;
};

/** A device can measure zero before it has completed any work. */
export function validPercent(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

/** Retained requests per device, including the current slot. */
export const historyLimit = 10;

/** One request for the selected device in the current scope. */
export type HistoryEntry = ActionRun & {
	actor: string;
	queued: number;
	started: number | null;
	finished: number | null;
};

/** Maximum number of recent requests returned for a whole scope. */
export const activityLimit = 250;

/** History with current device identification for the Activity page. */
export type ActivityEntry = HistoryEntry & {
	deviceId: string;
	deviceName: string;
	mac: string;
};

/** A feed belongs to the same signed-in operator and scope as the device list. */
export type Activity = {
	email: string;
	scope: string;
	entries: ActivityEntry[];
};

/** Rejects local paths and unknown catalog fields in both the Worker and browser. */
export function validCatalog(value: unknown): value is Catalog {
	if (
		!value ||
		typeof value !== "object" ||
		Object.keys(value).length !== 2 ||
		!("revision" in value) ||
		!("items" in value)
	)
		return false;
	const { revision, items } = value;
	if (
		typeof revision !== "string" ||
		!/^[A-Z2-7]{26}$/.test(revision) ||
		!Array.isArray(items) ||
		!items.length ||
		items.length > 12
	)
		return false;
	const ids = new Set<string>(),
		labels = new Set<string>();
	let hasQuick = false;
	for (const item of items) {
		if (
			!item ||
			typeof item !== "object" ||
			Object.keys(item).length !== (item.timeout === undefined ? 3 : 4) ||
			(item.timeout !== undefined &&
				(!Number.isInteger(item.timeout) || item.timeout < 90 || item.timeout > 86400)) ||
			(item.type !== "menu" && item.type !== "quick") ||
			(item.type === "quick" && hasQuick) ||
			typeof item.id !== "string" ||
			typeof item.label !== "string" ||
			!/^[a-z][a-z0-9-]{0,31}$/.test(item.id) ||
			!/^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,47}$/.test(item.label) ||
			ids.has(item.id) ||
			labels.has(item.label)
		)
			return false;
		if (item.type === "quick") hasQuick = true;
		ids.add(item.id);
		labels.add(item.label);
	}
	return true;
}

/** Actions accepted by the operator API. */
export const ACTIONS = [
	"rename",
	"approve",
	"reject",
	"open",
	"close",
	"run",
	"pin-ssh",
	"ssh",
	"terminal",
] as const;
/** A device-specific operator request. */
export type Action = (typeof ACTIONS)[number];

/** Reported host identity and its relationship to the independently verified pin. */
export type HostKey = {
	fingerprint: string;
	pinned: boolean;
	changed: boolean;
	terminal?: boolean;
};
/** A reservation as disclosed to the viewer. Only its owner receives connection details. */
export type Session = {
	id: string | null;
	kind: (typeof SESSION_KINDS)[number];
	state: (typeof SESSION_STATES)[number];
	expires: number;
	url: string | null;
	sshConnection: { hostname: string; hostKey: string } | null;
	terminalUrl?: string;
};
/** Accepts a single line of display text without control or bidi override characters. */
export function validLabel(value: unknown, limit: number): value is string {
	return (
		typeof value === "string" &&
		value.length <= limit &&
		/[^\s\p{Cf}]/u.test(value) &&
		!/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(value)
	);
}

/** Device aliases have a shorter limit than directory names. */
export function validDisplayName(value: unknown): value is string {
	return validLabel(value, 64);
}

/** Dashboard device projection. Times are server epoch milliseconds. */
export type Device = {
	id: string;
	name: string;
	mac: string;
	label: string | null;
	displayName: string | null;
	iconHash: string | null;
	darkIconHash: string | null;
	host: string | null;
	lastSeen: number;
	pressedAt: number | null;
	pending: boolean;
	online: boolean;
	sharedIp: boolean;
	actions: Catalog | null;
	run: ActionRun | null;
	web: boolean;
	failed: boolean;
	ssh: HostKey | null;
	session: Session | null;
};
/** Limits an inline JPEG to 16 KiB, including base64 overhead. */
export function validAvatar(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= 16384 &&
		value.length % 4 === 0 &&
		/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(value)
	);
}

/** Public single-tenant SPA configuration. */
export type EntraPhotos = { tenantId: string; clientId: string };

/** Display-only directory fields bound to the current account and scope. */
export type Profile = {
	email: string;
	scope: string;
	fullName: string | null;
	scopeName: string | null;
	/** Optional base64 JPEG, served only to the account owner. */
	avatarJpeg?: string;
	/** When configured, fetch from this directory instead of the imported profile. */
	entraPhotos?: EntraPhotos;
};

/** Saved selections for a verified Access subject and scope. */
export type Review = { key: string; ids: string[] };

/** A bounded device list for one verified operator. */
export type Snapshot = {
	now: number;
	/** Issue time in Unix seconds. Only used to detect new Access sessions. */
	issuedAt?: number;
	email: string;
	scope: string;
	admin: boolean;
	ssh: boolean;
	limited: boolean;
	review: Review;
	devices: Device[];
};
