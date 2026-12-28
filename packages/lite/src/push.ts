/** @fileoverview Reaches a connected device from operator requests and scheduled cleanup. */
import { exports, waitUntil } from "cloudflare:workers";

/** Pauses before each attempt, in milliseconds. */
const pauses = [0, 200, 800];
/** Longest wait for one attempt. All of them must fit into the 30 seconds that waitUntil allows. */
const attemptLimit = 5000;

/**
 * Calls the device's object and repeats the call after a failure or a stall. A stalled attempt can
 * still arrive later, and both calls tolerate duplicates. The request behind them is already
 * committed, so a lasting failure is only logged.
 */
async function push(id: string, call: "wake" | "refuse") {
	for (const pause of pauses) {
		if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
		try {
			// A failure can break the stub, so each attempt needs a new one.
			const reached = exports.DeviceSocket.getByName(id)[call]();
			// The platform does not limit how long this call can take.
			const expired = new Promise((_, reject) => setTimeout(reject, attemptLimit));
			return await Promise.race([reached, expired]);
		} catch {
			// The next attempt follows, if any.
		}
	}
	console.error("Lite push failed", call, id);
}

/**
 * Asks a connected device to check in now, without holding up the caller. The push carries no
 * authority. The device's next check-in goes through the usual permission checks. A device without
 * a socket, or one that the push did not reach, finds the change at that check-in.
 */
export function wake(id: string) {
	waitUntil(push(id, "wake"));
}

/**
 * Closes the socket of a revoked device, which makes the client stop access at once. The caller does
 * not wait for it. If this fails, the device is refused at its next check-in.
 */
export function disconnect(id: string) {
	waitUntil(push(id, "refuse"));
}
