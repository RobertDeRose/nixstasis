import logo from "../server/priv/static/images/logo.svg?url";

const el = (id) => document.getElementById(id);
const dialog = el("decision");
const finder = el("finder");
const detail = el("detail");
const list = el("list");
el("brand").src = logo;

let model, poll, request, clock, decision, visitKey;
let found = new Set();
const tried = new Set();
const pending = new Set();
const completed = new Set();
const rows = new Map();

const name = (d) => d.label || d.name || d.mac;
const device = (id) => model.devices.find((d) => d.id === id);
const deviceHash = (d) => "#device/" + encodeURIComponent(d.id);
const now = () => model.now + (performance.now() - clock);
const pressed = (d) => d.pressedAt != null && now() - d.pressedAt < 60000;
const active = (d) => !!d.flash && d.flash.state !== "failed" && d.flash.expires > now();
const light = () => model.devices.find(active);

function age(timestamp) {
	const seconds = Math.max(0, Math.floor((now() - timestamp) / 1000));
	if (seconds < 60) return seconds + " sec ago";
	if (seconds < 3600) return Math.floor(seconds / 60) + " min ago";
	if (seconds < 86400) return Math.floor(seconds / 3600) + " hr ago";
	return new Date(timestamp).toLocaleDateString();
}

function message(id, text = "") {
	el(id).textContent = text;
	el(id).hidden = !text;
}

async function api(path = "", input, signal) {
	const options = {
		redirect: "error",
		cache: "no-store",
		credentials: "same-origin",
		referrerPolicy: "same-origin",
		signal: signal ?? AbortSignal.timeout(60000),
	};
	if (input)
		Object.assign(options, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Mini-Action": "1" },
			body: JSON.stringify(input),
		});
	const response = await fetch("/api/operator/devices" + path, options);
	const body = await response.json();
	if (!response.ok) throw new Error(body.error || "Service unavailable");
	return body.data;
}

function loadVisit(data) {
	const key = "mini.visit." + JSON.stringify([data.scope, data.email]);
	if (key === visitKey) return;
	dialog.close();
	visitKey = key;
	tried.clear();
	found = new Set();
	try {
		const saved = JSON.parse(sessionStorage.getItem(key));
		if (Array.isArray(saved)) found = new Set(saved.filter((id) => typeof id === "string"));
	} catch {
		// Storage can be unavailable in private browsing. Keep this visit in memory.
	}
}

function mark(d, add) {
	if (add) found.add(d.id);
	else found.delete(d.id);
	try {
		sessionStorage.setItem(visitKey, JSON.stringify([...found]));
	} catch {
		message("error", "This visit is only available until you reload the page.");
	}
	message("live", name(d) + (add ? " added to this visit." : " removed from this visit."));
	if (add && active(d) && d.flash.state !== "stopping") void stop(d);
	render();
}

function matchesLabel(d, value) {
	const normalized = value.trim().toLowerCase();
	const label = (d.label || d.name)?.toLowerCase();
	if (label === normalized || (/^\d{4}$/.test(normalized) && label === "ap-" + normalized))
		return true;
	const mac = (text) => text.toLowerCase().replace(/[:.\s-]/g, "");
	return mac(d.mac) === mac(normalized);
}

function ask(action, d) {
	const label = action === "label";
	const verify = action === "press";
	const pairing = !label && !verify && d.pending;
	const title = { approve: "Approve", reject: "Reject", revoke: "Revoke" }[action];
	decision = { action, d };
	el("confirm-form").reset();
	el("code").disabled = el("pair").hidden = !pairing;
	el("label").disabled = el("label-field").hidden = !label;
	el("confirm").disabled = false;
	message("problem");
	if (label) {
		el("title").textContent = d ? "Check " + name(d) : "Check a label";
		el("details").textContent =
			"Enter the four digits after AP, the full device label or its MAC address.";
		el("confirm").textContent = "Confirm label";
	} else if (verify) {
		el("title").textContent = "Is this " + name(d) + "?";
		el("details").textContent =
			"Match " + d.mac + " to the device you just pressed. This only adds it to your visit.";
		el("confirm").textContent = "Found it";
	} else {
		el("title").textContent = title + " " + name(d) + "?";
		el("details").textContent =
			action === "approve"
				? "Verify " +
					d.mac +
					" and enter the code from the device to add it to " +
					model.scope +
					"."
				: "This revokes the current credentials for " +
					d.mac +
					" and ends any remote session." +
					(pairing ? " Enter the code from the device." : "");
		el("confirm").textContent = title;
	}
	dialog.showModal();
	(label ? el("label") : pairing ? el("code") : el("cancel")).focus();
}

function validDecision() {
	const { action, d } = decision;
	if (!d) return true;
	const current = device(d.id);
	if (
		!current ||
		current.pending !== d.pending ||
		current.mac !== d.mac ||
		name(current) !== name(d) ||
		(!["press", "label"].includes(action) && !model.admin) ||
		(action === "revoke" && current.session)
	) {
		message("problem", "This device has changed. Close and check it again.");
	} else if (action === "press" && (!pressed(current) || current.pressedAt !== d.pressedAt)) {
		message("problem", "That button press expired or changed. Press again or check the label.");
	} else return true;
	el("confirm").disabled = true;
	return false;
}

el("cancel").onclick = () => dialog.close();
el("confirm-form").onsubmit = (event) => {
	event.preventDefault();
	if (!dialog.open || el("confirm").disabled || !validDecision()) return;
	const { action, d } = decision;
	if (action === "label" || action === "press") {
		let match = device(d?.id);
		if (action === "label") {
			const matches = model.devices.filter((item) => matchesLabel(item, el("label").value));
			if (matches.length > 1)
				return message("problem", "More than one match. Enter the full MAC address.");
			match = matches[0];
			if (!match || (d && match.id !== d.id))
				return message("problem", "No matching device. Check the label and try again.");
		}
		if (found.has(match.id)) return message("problem", "Already confirmed for this visit.");
		dialog.close();
		mark(match, true);
		return;
	}
	const input = d.pending ? { code: el("code").value } : {};
	dialog.close();
	void change(d, action === "approve" ? "approve" : "reject", input);
};

function readyUrl(session) {
	if (session?.state !== "ready" || !(session.expires > now())) return;
	try {
		const url = new URL(session.url);
		if (url.protocol === "https:" && !url.username && !url.password) return url.href;
	} catch {
		return;
	}
}

function accessStatus(d, url) {
	const s = d.session;
	if (!s) {
		if (pending.has("access:" + d.id)) return "Requesting access…";
		if (!d.online || !d.web || d.pending) return "Unavailable";
		return d.failed ? "Connection failed" : "";
	}
	if (s.state === "closing" || s.expires <= now()) return "Closing…";
	if (s.state === "busy") return "In use by another operator";
	if (s.state === "ready")
		return url ? "Ends " + new Date(s.expires).toLocaleTimeString() : "Link unavailable";
	if (d.failed) return "Connection failed";
	return s.state === "creating" ? "Preparing access…" : "Waiting for device…";
}

function updateAccess(root, d) {
	const web = root.querySelector(".web");
	const url = readyUrl(d.session);
	const link = web.querySelector("a");
	const open = web.querySelector('[data-action="open"]');
	const close = web.querySelector('[data-action="close"]');
	const busy = pending.has("access:" + d.id);
	const status = accessStatus(d, url);
	const available = d.online && d.web && !d.pending;
	open.hidden = !!d.session || !available || busy;
	link.hidden = !url;
	if (url) link.href = url;
	else link.removeAttribute("href");
	close.hidden = !d.session?.id || d.session.state === "closing";
	close.disabled = busy;
	const connection = web.querySelector(".connection");
	connection.textContent = status;
	connection.hidden =
		!status || (root !== detail && (!!url || (!available && !d.session && !busy)));
	web.hidden = root !== detail && open.hidden && link.hidden && connection.hidden && close.hidden;
}

function lightStatus(d) {
	if (active(d)) {
		if (d.flash.state === "queued") return "Queued · Waiting for device";
		if (d.flash.state === "stopping") return "Stopping…";
		if (d.flash.state === "flashing")
			return "Flashing · " + Math.max(1, Math.ceil((d.flash.expires - now()) / 1000)) + "s";
	}
	if (d.flash?.state === "failed") return "Flash failed";
	return tried.has(d.id) ? "Light off" : "";
}

function updateUnit(root, d, current) {
	root.dataset.id = d.id;
	const on = active(d);
	const lit = on && d.flash.state === "flashing";
	const fresh = pressed(d);
	root.classList.toggle("lit", lit);
	root.classList.toggle("pressed", fresh);
	root.classList.toggle("online", d.online && !d.pending);
	root.querySelector(".host").textContent = d.host || d.mac;
	root.querySelector(".state").textContent = lightStatus(d);
	const flash = root.querySelector(".flash");
	flash.hidden = !on && (d.pending || !d.identify || !d.online);
	flash.disabled =
		pending.has("light") || (!!current && !on) || (on && d.flash.state === "stopping");
	flash.classList.toggle("stop", on);
	flash.querySelector("span").textContent = !on ? "Flash light" : lit ? "Stop flashing" : "Stop";
	const confirmed = found.has(d.id);
	const canMark = tried.has(d.id);
	const confirm = root.querySelector(".confirm");
	confirm.textContent = confirmed
		? "✓ Found · Undo"
		: fresh
			? "Confirm ID"
			: canMark
				? "Found it"
				: "Check label";
	confirm.classList.toggle("found", confirmed || (!fresh && canMark));
	for (const action of ["approve", "reject"]) {
		const button = root.querySelector('[data-action="' + action + '"]');
		button.hidden = !d.pending || !model.admin;
		button.disabled = pending.has("admin:" + d.id);
	}
	updateAccess(root, d);
}

function setupUnit(root) {
	root.querySelector(".illustration, .identity").prepend(el("lamp").content.cloneNode(true));
	root.querySelector(".actions").append(el("controls").content.cloneNode(true));
	if (root === detail) root.querySelector(".access").append(root.querySelector(".web"));
}

setupUnit(detail);

function showDetail(d, current) {
	updateUnit(detail, d, current);
	detail.querySelector("h1").textContent = name(d);
	detail.querySelector(".hint").textContent = pressed(d)
		? "Button pressed · " + age(d.pressedAt)
		: d.pending
			? "Waiting for pairing approval."
			: d.identify && d.online
				? "Identify this device by its light."
				: "Identify this device by its label.";
	detail.querySelector(".status").textContent = d.pending
		? "Pending"
		: d.online
			? "Online"
			: "Offline";
	detail.querySelector(".seen").textContent = age(d.lastSeen);
	detail.querySelector(".mac").textContent = d.mac;
	detail.querySelector(".name").textContent = d.name || d.mac;
	detail.querySelector(".name").parentElement.hidden = !d.name || d.name === name(d);
	detail.querySelector(".network").hidden = !d.sharedIp;
	detail.querySelector('[data-action="label"]').hidden =
		found.has(d.id) || (!pressed(d) && !tried.has(d.id));
	const revoke = detail.querySelector('[data-action="revoke"]');
	revoke.hidden = !model.admin || d.pending || !!d.session;
	revoke.disabled = pending.has("admin:" + d.id);
}

function row(d, current) {
	let item = rows.get(d.id);
	if (!item) {
		item = el("row").content.firstElementChild.cloneNode(true);
		setupUnit(item);
		rows.set(d.id, item);
	}
	updateUnit(item, d, current);
	const link = item.querySelector(".name");
	link.href = deviceHash(d);
	link.textContent = name(d);
	const match = item.querySelector(".matches");
	match.querySelector("span").textContent = pressed(d)
		? "Button pressed"
		: d.pending
			? "Pending"
			: !d.online
				? "Offline"
				: d.sharedIp
					? "Shared public IP"
					: "Online";
	match.querySelector("small").textContent = pressed(d)
		? age(d.pressedAt)
		: "Seen " + age(d.lastSeen);
	return item;
}

function matchesFilter(d) {
	const query = el("search").value.trim().toLowerCase();
	const filter = el("filter").value;
	return (
		[d.name, d.mac, d.label, d.host].some((v) => v?.toLowerCase().includes(query)) &&
		(filter === "all" ||
			(filter === "online" && d.online && !d.pending) ||
			(filter === "pending" && d.pending) ||
			(filter === "sessions" && d.session))
	);
}

function showList(review, current, count) {
	finder.querySelector(".back").hidden = !review;
	finder.querySelector("h1").textContent = review ? "Review visit" : "Find a device";
	finder.querySelector(".heading p").textContent = review
		? "Devices you confirmed in this browser tab."
		: "Flash a light for 10 seconds to see which device is in front of you.";
	el("review").hidden = review || !count;
	el("review").textContent = "Review visit (" + count + ")";
	el("help").hidden = review;
	el("filter-toggle").hidden = review;
	el("filters").hidden = review || el("filter-toggle").getAttribute("aria-expanded") !== "true";

	const devices = model.devices.filter((d) => (review ? found.has(d.id) : matchesFilter(d)));
	const online = devices.filter((d) => d.online && !d.pending).length;
	const waiting = devices.filter((d) => d.pending).length;
	el("count").textContent = review
		? count + " found"
		: online +
			(online === 1 ? " device" : " devices") +
			" online" +
			(waiting ? " · " + waiting + " pending" : "");
	el("count").classList.toggle("online", online > 0);
	el("light-info").textContent = current
		? name(current) + " " + current.flash.state
		: "One light at a time";
	const rank = (d) => (pressed(d) ? d.pressedAt : d.sharedIp && d.online ? 1 : 0);
	devices.sort((a, b) => rank(b) - rank(a));
	// Keep live controls mounted during polls so focus and clicks survive updates.
	const visible = new Set(devices.map((d) => d.id));
	for (const [id, item] of rows) {
		if (!visible.has(id)) {
			item.remove();
			rows.delete(id);
		}
	}
	devices.forEach((d, index) => {
		const item = row(d, current);
		if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
	});
	message(
		"empty",
		devices.length
			? ""
			: review
				? "No devices confirmed for this visit."
				: model.devices.length
					? "No matches. Try another name or filter."
					: "No devices have checked in yet.",
	);
}

function render() {
	if (!model) return;
	if (dialog.open) validDecision();
	const selected = model.devices.find((d) => deviceHash(d) === location.hash);
	const count = model.devices.filter((d) => found.has(d.id)).length;
	const current = light();
	finder.hidden = !!selected;
	detail.hidden = !selected;
	detail.querySelector(".review").hidden = !count;
	el("filter-toggle").hidden = !!selected;
	if (selected) showDetail(selected, current);
	else showList(location.hash === "#review", current, count);
}

async function change(d, action, input) {
	const key =
		action === "flash" || action === "stop"
			? "light"
			: (action === "open" || action === "close" ? "access:" : "admin:") + d.id;
	if (pending.has(key)) return;
	pending.add(key);
	message("error");
	render();
	try {
		await api("/" + encodeURIComponent(d.id) + "/" + action, input);
	} catch (error) {
		message(
			"error",
			error instanceof TypeError
				? "Connection interrupted. Check the device before retrying."
				: error.message,
		);
	} finally {
		completed.add(key);
		await refresh();
	}
}

function stop(d) {
	return change(d, "stop", { flash: d.flash.id });
}

document.querySelector("main").addEventListener("click", (event) => {
	const button = event.target.closest("button[data-action]");
	if (!button || button.disabled || !model) return;
	const d = device(button.closest("[data-id]").dataset.id);
	if (!d) return;
	const action = button.dataset.action;
	switch (action) {
		case "flash":
			if (active(d)) void stop(d);
			else if (!light()) void change(d, "flash", {});
			break;
		case "open":
			location.hash = deviceHash(d);
			void change(d, "open", {});
			break;
		case "close":
			void change(d, "close", { lease: d.session.id });
			break;
		case "confirm":
			if (found.has(d.id)) mark(d, false);
			else if (pressed(d)) ask("press", d);
			else if (tried.has(d.id)) mark(d, true);
			else ask("label", d);
			break;
		default:
			ask(action, d);
	}
});

// A completed write supersedes older reads. Release its controls only after a
// fresh snapshot, even when another write or a manual refresh cancels this read.
async function refresh() {
	clearTimeout(poll);
	request?.abort();
	const controller = new AbortController();
	request = controller;
	try {
		const data = await api(
			"",
			undefined,
			AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
		);
		if (controller.signal.aborted) return;
		for (const key of completed) pending.delete(key);
		completed.clear();
		loadVisit(data);
		model = data;
		clock = performance.now();
		for (const d of model.devices) {
			if (active(d) && d.flash.state === "flashing") tried.add(d.id);
		}
		el("operator").textContent = [model.email, model.admin ? "Admin" : "Operator"].join(" · ");
		el("avatar").textContent = model.email.slice(0, 2).toUpperCase();
		el("scope").textContent = model.scope + (model.limited ? " (first 250)" : "");
		el("loading").hidden = true;
		render();
	} catch (error) {
		if (controller.signal.aborted) return;
		model = null;
		dialog.close();
		detail.hidden = finder.hidden = el("filter-toggle").hidden = true;
		el("operator").textContent = el("avatar").textContent = el("scope").textContent = "";
		message(
			"loading",
			error instanceof TypeError
				? "Check your connection or reload to sign in."
				: "Device list unavailable. " + error.message,
		);
	} finally {
		if (!controller.signal.aborted && !document.hidden) {
			poll = setTimeout(refresh, model && light() ? 1000 : 5000);
		}
	}
}

el("refresh").onclick = () => {
	message("error");
	void refresh();
};
el("check").onclick = () => ask("label");
el("filter-toggle").onclick = () => {
	const show = el("filters").hidden;
	el("filter-toggle").setAttribute("aria-expanded", String(show));
	if (!show) el("filters").reset();
	render();
	if (show) el("search").focus();
};
el("filters").onsubmit = (event) => event.preventDefault();
el("filters").oninput = render;
el("filters").onreset = () => queueMicrotask(render);
window.addEventListener("hashchange", () => {
	dialog.close();
	render();
	document.querySelector("section:not([hidden]) h1")?.focus();
	window.scrollTo(0, 0);
});
document.addEventListener("visibilitychange", () => {
	if (document.hidden) {
		clearTimeout(poll);
		return;
	}
	render();
	void refresh();
});
// Keep countdowns and press expiry running between heartbeats, even on slow networks.
setInterval(() => {
	if (document.hidden || !model) return;
	for (const d of model.devices) {
		if (
			(d.flash && d.flash.state !== "failed" && !active(d)) ||
			(d.pressedAt != null && model.now - d.pressedAt < 60000 && !pressed(d)) ||
			(d.session?.state === "ready" && d.session.expires <= now())
		) {
			render();
			return;
		}
		const root = detail.hidden ? rows.get(d.id) : detail.dataset.id === d.id ? detail : null;
		if (!root) continue;
		if (d.flash?.state === "flashing") root.querySelector(".state").textContent = lightStatus(d);
		if (pressed(d)) {
			if (root === detail)
				root.querySelector(".hint").textContent = "Button pressed · " + age(d.pressedAt);
			else root.querySelector(".matches small").textContent = age(d.pressedAt);
		}
	}
}, 1000);
void refresh();
