/** @fileoverview Shared result labels for the device list, history and bulk review. */
const outcomes = {
	queued: "Waiting for device",
	sent: "Waiting for result",
	running: "Running",
	succeeded: "Completed",
	failed: "Failed",
	cancelled: "Cancelled",
	expired: "Expired before delivery",
	unconfirmed: "Result unknown. Check the device before retrying.",
};

/** @param {import("../src/operator.ts").ActionRun} run Current report.
 * @param {boolean} [menu] Synchronous menu entries can launch untracked jobs.
 * @return {string} A plain-text description, including only public job feedback.
 */
export function describeRun(run, menu = true) {
	const isMenu = run.type ? run.type === "menu" : menu;
	const state =
		isMenu && !run.tracked && run.state === "succeeded" ? "Request accepted" : outcomes[run.state];
	const code = run.exitCode ? "Exit " + run.exitCode : "";
	return [run.label, state, run.message, code].filter(Boolean).join(" · ");
}
