/** @fileoverview Holds each device's outbound WebSocket and answers the check-ins it carries. */
import { DurableObject, exports } from "cloudflare:workers";
import { credentialHash } from "./auth.ts";
import { checkIn, refreshAge, reportLimit, type Reporter } from "./checkin.ts";
import { check, encode, failure, parseObject } from "./common.ts";

/** Close code for a device that is not approved. The client handles it like HTTP status 403. */
const refused = 4403;

/** Carries the verified Reporter from connect() to the device's object. */
const reporterHeader = "X-Lite-Reporter";

/**
 * Upgrades an approved device's connection. The socket itself grants nothing. Every check-in
 * that it carries is authenticated again.
 *
 * @throws Problem for a missing upgrade or credential, or a device that is not approved.
 */
export async function connect(req: Request, env: Env, id: string) {
	check(req.headers.get("Upgrade")?.toLowerCase() === "websocket", 426, "Expected a WebSocket");
	const token = await credentialHash(req);
	const device = await env.DB.prepare(
		"SELECT id FROM devices WHERE id=? AND status='approved' AND runtime_hash=?",
	)
		.bind(id, token)
		.first();
	check(device, 403, "Device is not approved");
	const from: Reporter = { id, token, ip: req.headers.get("CF-Connecting-IP") };
	const headers = new Headers(req.headers);
	// Replaces any value that the client sent. The object needs only the digest.
	headers.set(reporterHeader, JSON.stringify(from));
	headers.delete("Authorization");
	return exports.DeviceSocket.getByName(id).fetch(new Request(req, { headers }));
}

/**
 * One object per device, addressed by the device ID. It uses no storage. The socket's attachment
 * survives hibernation and disappears with the connection.
 */
export class DeviceSocket extends DurableObject<Env> {
	/** Accepts a connection that connect() has authenticated, replacing any earlier one. */
	fetch(req: Request) {
		const from: Reporter = JSON.parse(req.headers.get(reporterHeader)!);
		for (const previous of this.open()) previous.close(1000, "Replaced");
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment(from);
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Answers one report. The device sends the next only after this reply. */
	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
		let reply: object;
		try {
			check(typeof message === "string", 400, "Expected text");
			// The character count bounds the copy that counts bytes.
			const fits = message.length <= reportLimit && encode(message).length <= reportLimit;
			check(fits, 413, "Request too large");
			const from = ws.deserializeAttachment() as Reporter;
			const data = parseObject(message);
			reply = { data: await checkIn(this.env, this.ctx, from, data, refreshAge.socket) };
		} catch (error) {
			const problem = failure(error);
			if (problem.status === 403) return ws.close(refused, problem.error);
			reply = problem;
		}
		// A revocation or a newer connection can close this socket during the check-in.
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
	}

	/** Completes the closing handshake. */
	webSocketClose(ws: WebSocket) {
		ws.close();
	}

	/** Asks the device to check in now. */
	wake() {
		for (const ws of this.open()) ws.send('{"wake":true}');
	}

	/** Ends the connection of a device that lost its approval. */
	refuse() {
		for (const ws of this.open()) ws.close(refused, "Device is not approved");
	}

	/** A replaced socket stays listed until its peer answers the close, which a lost peer never does. */
	private open() {
		return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
	}
}
