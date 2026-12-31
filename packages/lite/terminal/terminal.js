/** @fileoverview Isolated SSH terminal. One foreground shell per authorized lease. */
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { child, el, pageTitle, text } from "../dashboard/dom.js";
import { postAction, postDevice } from "../dashboard/api.js";
import { uuid, leaseHost } from "../src/constants.ts";

const lease = location.hash.slice(1);
const screen = el("screen");
const stop = el("stop", HTMLButtonElement);
const retry = el("retry", HTMLButtonElement);
const status = el("status");
/**
 * Converts any CSS color to rgba(), because xterm.js ignores light-dark() and translucent colors such as oklch().
 * Mixing the color with itself makes the browser return "color(srgb <red> <green> <blue> / <alpha>)", where a value
 * can be "none", which means 0.
 * @param {string} token Color token from theme.css.
 */
function color(token) {
	screen.style.color = "color-mix(in srgb, var(" + token + "), var(" + token + "))";
	const mixed = getComputedStyle(screen).color.match(/none|-?\d*\.?\d+(e-?\d+)?/g) ?? [];
	screen.style.color = "";
	const [red, green, blue, alpha = 1] = mixed.map((value) => Math.min(1, Math.max(0, +value || 0)));
	const channels = [red, green, blue].map((value) => Math.round(value * 255));
	return "rgba(" + channels.join() + "," + alpha.toFixed(3) + ")";
}
const terminal = new Terminal({
	cursorBlink: true,
	fontSize: matchMedia("(max-width:540px)").matches ? 13 : 15,
	fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
	scrollback: 2500,
	allowProposedApi: false,
	theme: {
		background: color("--color-base-100"),
		foreground: color("--color-base-content"),
		cursor: color("--color-primary"),
		selectionBackground: color("--color-base-300"),
	},
});
const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open(screen);
/** @type {WebSocket|undefined} */
let socket;
/** @type {string|undefined} */
let device;
let ctrl = false,
	live = false;
const pad = child(document, "nav");
const control = child(pad, "[data-key=Ctrl]", HTMLButtonElement);
const keys = new Map(
	Object.entries({
		Esc: "\x1b",
		Tab: "\t",
		Left: "\x1b[D",
		Up: "\x1b[A",
		Down: "\x1b[B",
		Right: "\x1b[C",
	}),
);

/** @return {{cols:number,rows:number}} Bounded SSH PTY size. */
function size() {
	return { cols: Math.min(500, terminal.cols), rows: Math.min(300, terminal.rows) };
}
/**
 * Tracks socket changes during teardown without replacing the pending stop message.
 * @param {string} message Status visible to the operator.
 * @param {boolean=} connected Whether the shell is accepting input.
 */
function state(message, connected = false) {
	live = connected;
	if (!stop.disabled) showStatus(message, connected);
}
/**
 * @param {string} message Text for the terminal's live region.
 * @param {boolean=} active Whether to enable terminal input.
 */
function showStatus(message, active = false) {
	text(status, message);
	status.className = active ? "live" : retry.hidden || stop.disabled ? "" : "offline";
	for (const key of pad.querySelectorAll("button")) key.disabled = !active;
}
/** @param {string} data Input from xterm or the touch controls. */
function send(data) {
	if (stop.disabled || !live || socket?.readyState !== WebSocket.OPEN) return;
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
	if (!(event.target instanceof HTMLButtonElement)) return;
	const key = event.target.dataset.key;
	if (stop.disabled || !live || !key) return;
	if (key === "Ctrl") {
		ctrl = !ctrl;
		control.setAttribute("aria-pressed", String(ctrl));
	} else {
		const input = keys.get(key);
		if (input) send(input);
	}
	terminal.focus();
};
/** Fits to the visible area above the on-screen keyboard. */
function resize() {
	document.body.style.height = (window.visualViewport?.height ?? window.innerHeight) + "px";
	fit.fit();
}
new ResizeObserver(() => fit.fit()).observe(screen);
window.visualViewport?.addEventListener("resize", resize);
terminal.onResize(() => {
	if (live && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(size()));
});
resize();
/**
 * @param {any} data Owner's ticket reply.
 * @return {data is {name:string,host:string|null,device:string,hostname:string,ticket:string}} Whether this ticket targets the requested lease.
 */
function valid(data) {
	return (
		typeof data?.name === "string" &&
		(data.host === null || typeof data.host === "string") &&
		typeof data.device === "string" &&
		uuid.test(data.device) &&
		typeof data.hostname === "string" &&
		leaseHost(data.hostname, "term", lease) &&
		typeof data.ticket === "string" &&
		/^\d{13}\.[a-f0-9]{64}$/.test(data.ticket)
	);
}
/** Revalidates the role and host before each connection. Never persists a ticket. */
async function connect() {
	retry.hidden = true;
	state("Connecting…");
	try {
		if (!uuid.test(lease)) throw new Error("Invalid terminal link.");
		const join = await postDevice(lease, "ticket", {}, valid);
		device = join.device;
		const back = "/#device/" + device;
		el("device", HTMLAnchorElement).href = el("back", HTMLAnchorElement).href = back;
		text(el("name"), join.name);
		const policy = document.createElement("meta");
		policy.httpEquiv = "Content-Security-Policy";
		policy.content = "connect-src 'self' wss://" + join.hostname;
		document.head.append(policy);
		pageTitle(join.name + " · SSH");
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
			} else if (event.data instanceof ArrayBuffer) {
				terminal.write(new Uint8Array(event.data), () => {
					if (ws === socket && ws.readyState === WebSocket.OPEN) ws.send("ack");
				});
			}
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
	if (!device) return;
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
