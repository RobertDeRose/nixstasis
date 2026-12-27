/** @fileoverview Reaches a connected device from operator requests and scheduled cleanup. */
import { exports } from "cloudflare:workers";

/**
 * Asks a connected device to check in now. The push carries no authority. The device's next
 * check-in goes through the usual permission checks. Without a socket the device finds the
 * change when it polls, so a failed push must not fail the committed request.
 */
export async function wake(id: string) {
	try {
		await exports.DeviceSocket.getByName(id).wake();
	} catch {
		console.error("Lite push failed", id);
	}
}

/**
 * Closes the socket of a revoked device, which makes the client stop access at once.
 * If this fails, the device is refused at its next check-in.
 */
export async function disconnect(id: string) {
	try {
		await exports.DeviceSocket.getByName(id).refuse();
	} catch {
		console.error("Lite disconnect failed", id);
	}
}
