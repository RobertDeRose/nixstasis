/** @fileoverview Isolated SSH terminal. One foreground shell per authorized lease. */
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { el, text } from "../dashboard/dom.js";
import { postAction, request } from "../dashboard/api.js";
import { uuid, fqdn } from "../src/constants.ts";

const lease = location.hash.slice(1);
const screen = el("screen");
const stop = el("stop", HTMLButtonElement);
const retry = el("retry", HTMLButtonElement);
const status = el("status");
const terminal = new Terminal({
	cursorBlink: true,
	fontSize: matchMedia("(max-width:540px)").matches ? 13 : 15,
	fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
	scrollback: 2500,
	allowProposedApi: false,
	theme: {
		background: "#061322",
		foreground: "#d8edf6",
		cursor: "#4bded1",
		selectionBackground: "#1d4c5a",
	},
});
const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open(screen);
let socket,
	device,
	ctrl = false,
	live = false;
const pad = document.querySelector("nav");
const control = pad.querySelector("[data-key=Ctrl]");
const keys = {
	Esc: "\x1b",
	Tab: "\t",
	Left: "\x1b[D",
	Up: "\x1b[A",
	Down: "\x1b[B",
	Right: "\x1b[C",
};

/** @return {{cols:number,rows:number}} Bounded SSH PTY size. */
function size() {
	return { cols: Math.min(500, terminal.cols), rows: Math.min(300, terminal.rows) };
}
/**
 * Track socket changes during teardown without replacing the pending stop message.
 * @param {string} message Status visible to the operator.
 * @param {boolean} [connected] Whether the shell is accepting input.
 */
function state(message, connected = false) {
	live = connected;
	if (!stop.disabled) showStatus(message, connected);
}
/**
 * @param {string} message Text for the terminal's live region.
 * @param {boolean} [active] Whether to enable terminal input.
 */
function showStatus(message, active = false) {
	text(status, message);
	status.className = active ? "live" : retry.hidden || stop.disabled ? "" : "offline";
	for (const key of pad.querySelectorAll("button")) key.disabled = !active;
}
/** @param {string} data Input from xterm or the touch controls. */
function send(data) {
	if (stop.disabled || !live || socket.readyState !== WebSocket.OPEN) return;
	if (ctrl && data.length === 1) {
		data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
		ctrl = false;
		control.setAttribute("aria-pressed", "false");
	}
	const bytes = new TextEncoder().encode(data);
	if (bytes.length + socket.bufferedAmount > 1024 * 1024) {
		state("Input too large. Paste a smaller block.", true);
		return;
	}
	for (let offset = 0; offset < bytes.length; offset += 16384)
		socket.send(bytes.subarray(offset, offset + 16384));
}
terminal.onData(send);
pad.addEventListener("pointerdown", (event) => event.preventDefault());
pad.onclick = (event) => {
	const key = event.target.dataset.key;
	if (stop.disabled || !live || !key) return;
	if (key === "Ctrl") {
		ctrl = !ctrl;
		control.setAttribute("aria-pressed", String(ctrl));
	} else send(keys[key]);
	terminal.focus();
};
/** Fit to the visible area above the on-screen keyboard. */
function resize() {
	document.body.style.height = (window.visualViewport?.height ?? window.innerHeight) + "px";
	fit.fit();
}
new ResizeObserver(() => fit.fit()).observe(screen);
window.visualViewport?.addEventListener("resize", resize);
terminal.onResize(() => {
	if (live && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(size()));
});
resize();
/** @param {any} data Owner's ticket reply. @return {boolean} Only a matching tunnel host is usable. */
function valid(data) {
	return (
		typeof data?.name === "string" &&
		uuid.test(data.device) &&
		typeof data.hostname === "string" &&
		fqdn.test(data.hostname) &&
		data.hostname.startsWith("term-" + lease + ".") &&
		/^\d{13}\.[a-f0-9]{64}$/.test(data.ticket)
	);
}
/** Revalidate the role and host before each connection. Never persist a ticket. */
async function connect() {
	retry.hidden = true;
	state("Connecting…");
	try {
		if (!uuid.test(lease)) throw new Error("Invalid terminal link.");
		const join = await request(
			"/devices/" + lease + "/ticket",
			{
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Lite-Action": "1" },
				body: "{}",
			},
			valid,
		);
		device = join.device;
		const back = "/#device/" + device;
		el("device", HTMLAnchorElement).href = el("back", HTMLAnchorElement).href = back;
		text(el("name"), join.name);
		const policy = document.createElement("meta");
		policy.httpEquiv = "Content-Security-Policy";
		policy.content = "connect-src 'self' wss://" + join.hostname;
		document.head.append(policy);
		document.title = join.name + " · SSH · Nixstasis Lite";
		text(el("identity"), "nixstasis-support" + (join.host ? " @ " + join.host : ""));
		stop.hidden = false;
		terminal.reset();
		resize();
		const ws = new WebSocket("wss://" + join.hostname + "/socket");
		socket = ws;
		ws.binaryType = "arraybuffer";
		const timeout = setTimeout(() => ws.close(), 20000);
		ws.onopen = () => ws.send(JSON.stringify({ ticket: join.ticket, size: size() }));
		ws.onmessage = (event) => {
			if (event.data === "ready") {
				clearTimeout(timeout);
				state("Connected", true);
				ws.send(JSON.stringify(size()));
				if (!stop.disabled) terminal.focus();
			} else if (event.data instanceof ArrayBuffer) terminal.write(new Uint8Array(event.data));
		};
		ws.onclose = (event) => {
			clearTimeout(timeout);
			if (ws !== socket) return;
			retry.hidden = false;
			state(
				event.code === 4009
					? "Terminal already open. Close the other tab and reconnect."
					: live
						? "Disconnected"
						: "Could not connect. Check access on the device page.",
			);
		};
	} catch (error) {
		retry.hidden = false;
		state(error instanceof Error ? error.message : "Terminal unavailable.");
	}
}
/** @param {boolean} busy Whether the stop request is awaiting confirmation. */
function setStopping(busy) {
	stop.disabled = retry.disabled = busy;
	stop.setAttribute("aria-busy", String(busy));
	text(stop, busy ? "Stopping…" : "Stop access");
}
retry.onclick = connect;
stop.onclick = async () => {
	setStopping(true);
	showStatus("Stopping access…");
	try {
		await postAction(device, "close", { lease });
		socket?.close();
		location.replace("/#device/" + device);
	} catch {
		setStopping(false);
		state("Could not confirm stop. Check the device page.", live);
	}
};
window.addEventListener("pagehide", () => {
	socket?.close();
	terminal.dispose();
});
window.addEventListener("pageshow", (event) => {
	if (event.persisted) location.reload();
});
void connect();
