/** @fileoverview Shared operator API contract. Keep this module free of runtime dependencies. */

/** Flash states visible to technicians. Delivery alone is still shown as queued. */
export const FLASH_STATES = ["queued", "flashing", "stopping", "failed"] as const;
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
export type Catalog = { revision: string; items: { id: string; label: string }[] };

/** Outcomes that may appear in the device detail view. */
export const RUN_STATES = [
	"queued",
	"sent",
	"succeeded",
	"failed",
	"cancelled",
	"unconfirmed",
	"expired",
] as const;
/** Public status without script content, output or actor identity. */
export type ActionRun = { label: string; state: (typeof RUN_STATES)[number] };

/** Validate registrations in both the Worker and browser. Reject paths and extra fields. */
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
	for (const item of items) {
		if (
			!item ||
			typeof item !== "object" ||
			Object.keys(item).length !== 2 ||
			typeof item.id !== "string" ||
			typeof item.label !== "string" ||
			!/^[a-z][a-z0-9-]{0,31}$/.test(item.id) ||
			!/^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,47}$/.test(item.label) ||
			ids.has(item.id) ||
			labels.has(item.label)
		)
			return false;
		ids.add(item.id);
		labels.add(item.label);
	}
	return true;
}

/** Actions accepted by the operator API. */
export const ACTIONS = [
	"approve",
	"reject",
	"open",
	"close",
	"flash",
	"stop",
	"run",
	"pin-ssh",
	"ssh",
] as const;
/** A device-specific operator request. */
export type Action = (typeof ACTIONS)[number];

/** Active or failed indication, visible to the device's scope. */
export type Flash = { id: string; state: (typeof FLASH_STATES)[number]; expires: number };
/** Reported host identity and its relationship to the independently verified pin. */
export type HostKey = { fingerprint: string; pinned: boolean; changed: boolean };
/** A reservation as disclosed to the viewer. Only its owner receives connection details. */
export type Session = {
	id: string | null;
	kind: (typeof SESSION_KINDS)[number];
	state: (typeof SESSION_STATES)[number];
	expires: number;
	url: string | null;
	sshConnection: string | null;
};
/** Dashboard device projection. Times are server epoch milliseconds. */
export type Device = {
	id: string;
	name: string;
	mac: string;
	label: string | null;
	host: string | null;
	lastSeen: number;
	pressedAt: number | null;
	pending: boolean;
	online: boolean;
	sharedIp: boolean;
	actions: Catalog | null;
	run: ActionRun | null;
	identify: boolean;
	web: boolean;
	failed: boolean;
	flash: Flash | null;
	ssh: HostKey | null;
	session: Session | null;
};
/** A bounded device list for one verified operator. */
export type Snapshot = {
	now: number;
	email: string;
	scope: string;
	admin: boolean;
	ssh: boolean;
	limited: boolean;
	devices: Device[];
};
