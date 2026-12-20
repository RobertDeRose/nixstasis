/** @fileoverview Group public registrations and dispatch one independent request per device. */
import { canRun, lockKey, name } from "./state.js";

/** @import {Device} from "../src/operator.ts" */
/** @import {Pending, View} from "./state.js" */
/** @typedef {{id:string, label:string, devices:Device[]}} Group */
/** @typedef {{device:Device, reason:string}} Failure */

/**
 * Quick and menu are presentation choices. Match both the public ID and label,
 * never the revision, which belongs to one device process.
 * @param {Device[]} devices Visible devices.
 * @param {Pending} pending Local write locks.
 * @return {Map<string,Group>} Available actions and their eligible targets.
 */
export function groupActions(devices, pending) {
	/** @type {Map<string,Group>} */
	const groups = new Map();
	for (const d of devices) {
		if (!d.actions || !canRun(d) || pending.has(lockKey(d.id, "run"))) continue;
		for (const { id, label } of d.actions.items) {
			const key = JSON.stringify([id, label]);
			/** @type {Group} */
			const group = groups.get(key) ?? { id, label, devices: [] };
			group.devices.push(d);
			groups.set(key, group);
		}
	}
	return groups;
}

/**
 * @param {Device} original Checked row.
 * @param {Device|undefined} current Latest row.
 * @return {boolean} Whether the same device, displayed identity and catalog are still actionable.
 */
export function sameTarget(original, current) {
	return (
		!!current &&
		canRun(current) &&
		original.id === current.id &&
		original.mac === current.mac &&
		original.host === current.host &&
		name(original) === name(current) &&
		JSON.stringify(original.actions) === JSON.stringify(current.actions)
	);
}

/**
 * Bound concurrent writes across a large list. Never retry an ambiguous request.
 * @param {Device[]} targets Reviewed devices, each with its own catalog revision.
 * @param {string} action Public action ID.
 * @param {() => View|null} current Latest snapshot for the confirming operator, or null on change.
 * @param {typeof import("./api.js").postAction} send Single-device operator API.
 * @param {(device:Device,id:string)=>void} [track] Associate the acknowledgement with a specific run.
 * @return {Promise<Failure[]>} Unconfirmed or skipped requests, in selection order.
 */
export async function dispatch(targets, action, current, send, track) {
	/** @type {Failure[]} */
	const failures = [];
	let index = 0;
	async function worker() {
		while (index < targets.length) {
			const slot = index++;
			const device = targets[slot];
			const view = current();
			const latest = view?.model.devices.find((d) => d.id === device.id);
			if (
				!view?.fresh ||
				!sameTarget(device, latest) ||
				!device.actions?.items.some((item) => item.id === action)
			) {
				failures[slot] = { device, reason: "Device or session changed. Request skipped." };
				continue;
			}
			try {
				const ack = await send(device.id, "run", { action, revision: device.actions.revision });
				if (ack?.runId) track?.(device, ack.runId);
			} catch (error) {
				failures[slot] = {
					device,
					reason: error instanceof Error ? error.message : "No acknowledgement.",
				};
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(8, targets.length) }, worker));
	return failures.filter(Boolean);
}
