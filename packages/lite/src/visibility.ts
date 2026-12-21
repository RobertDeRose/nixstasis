import type { Operator } from "./common.ts";

/** Select approved devices in scope and, for administrators, pending candidates. */
export const visibleDevice =
	"((d.status='pending' AND ?=1) OR (d.status='approved' AND d.scope=?))";

/** Bind the placeholders in visibleDevice in query order. */
export function visibilityArgs(user: Operator) {
	return [Number(user.admin), user.scope] as const;
}
