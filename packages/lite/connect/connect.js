/** @fileoverview Wait in the foreground tab for the exact reservation requested from the list. */
import { fetchDevices, postAction } from "../dashboard/api.js";
import { child, el, text } from "../dashboard/dom.js";
import { browserUrl, launchDevice, takeLaunch } from "../dashboard/launch.js";
import { accessStatus, name } from "../dashboard/state.js";
import { bindTheme } from "../dashboard/theme.js";
import { onlineWindow, uuid } from "../src/constants.ts";

const heading = child(document, "h1");
const progress = el("progress");
bindTheme();

/** @return {Promise<void>} Navigate once the owner has a validated destination. */
async function connect() {
	const job = takeLaunch();
	const controller = new AbortController();
	window.addEventListener("pagehide", () => controller.abort(), { once: true });
	const initial = await fetchDevices(controller.signal);
	const device = launchDevice(initial, job);
	const title = (job.action === "open" ? "Web UI" : "SSH terminal") + " · " + name(device);
	document.title = title + " · Nixstasis Lite";
	text(heading, title);
	text(progress, "Preparing access…");
	const { lease } = await postAction(job.id, job.action, {});
	if (!lease || !uuid.test(lease))
		throw new Error("Could not confirm the reservation. Check Devices.");
	const until = performance.now() + onlineWindow + 30_000;
	while (performance.now() < until && !controller.signal.aborted) {
		const sent = performance.now();
		const model = await fetchDevices(controller.signal);
		const now = model.now + (performance.now() - sent);
		const d = launchDevice(model, job, lease);
		const url = browserUrl(model, d, now);
		if (url) {
			location.replace(url);
			return;
		}
		if (d.session?.state === "ready") throw new Error("Connection unavailable. Check Devices.");
		text(progress, accessStatus(d, now, undefined, undefined, true));
		await new Promise((resolve) => setTimeout(resolve, 2500));
	}
	throw new Error(
		"Access is taking longer than expected. Open the device to resume or stop the existing reservation.",
	);
}
connect().catch((error) => {
	text(heading, "Could not connect");
	text(progress, error instanceof Error ? error.message : "Check access on the Devices page.");
	progress.classList.add("failed");
});
