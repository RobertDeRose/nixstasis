/** @fileoverview Reaches a connected device from operator requests and scheduled cleanup. */
import { exports } from "cloudflare:workers";

/** Pauses before each retry, in milliseconds. The operator's request waits for them. */
const retries = [200, 800];

/**
 * Calls the device's object and repeats the call after a brief failure. Both calls can safely run twice.
 * The request behind them is already committed, so a lasting failure is only logged.
 */
async function push(id: string, call: "wake" | "refuse") {
	for (const pause of [0, ...retries]) {
		if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
		try {
			// A failure can break the stub, so each attempt needs a new one.
			return await exports.DeviceSocket.getByName(id)[call]();
		} catch {
			// The next attempt follows, if any.
		}
	}
	console.error("Lite push failed", call, id);
}

/**
 * Asks a connected device to check in now. The push carries no authority. The device's next
 * check-in goes through the usual permission checks. A device without a socket, or one that
 * the push did not reach, finds the change at that check-in.
 */
export function wake(id: string) {
	return push(id, "wake");
}

/**
 * Closes the socket of a revoked device, which makes the client stop access at once.
 * If this fails, the device is refused at its next check-in.
 */
export function disconnect(id: string) {
	return push(id, "refuse");
}
