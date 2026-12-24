/** @fileoverview Shared result labels for the device list, history and bulk review. */
/**
 * @param {import("../src/operator.ts").ActionRun} run Current report.
 * @return {boolean} Whether progress is pending. An unconfirmed job can still hold the slot.
 */
export function isPending(run) {
	return run.state === "queued" || run.state === "sent" || run.state === "running";
}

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

/**
 * @param {import("../src/operator.ts").ActionRun} run Current report.
 * @return {string} The outcome the device actually confirmed.
 */
export function outcomeLabel(run) {
	if (run.state === "running" && run.percent !== undefined) return "Running · " + run.percent + "%";
	return submissionOnly(run) ? "Request accepted" : outcomes[run.state];
}

/**
 * @param {import("../src/operator.ts").ActionRun} run Current report.
 * @return {boolean} Whether only the submission was acknowledged.
 */
export function submissionOnly(run) {
	return run.state === "succeeded" && !run.tracked;
}

/**
 * @param {import("../src/operator.ts").ActionRun} run Current report.
 * @return {string} Public job feedback without script output.
 */
export function feedback(run) {
	const code = run.exitCode !== undefined ? "Exit " + run.exitCode : "";
	return [run.message, code].filter(Boolean).join(" · ");
}

/**
 * @param {import("../src/operator.ts").ActionRun} run Current report.
 * @return {string} Action label, outcome and any public feedback.
 */
export function describeRun(run) {
	return [run.label, outcomeLabel(run), feedback(run)].filter(Boolean).join(" · ");
}

/**
 * @param {import("../src/operator.ts").HistoryEntry} run Retained request.
 * @return {string} Time from dispatch to the final report, if available.
 */
export function duration(run) {
	return run.finished != null && run.started != null
		? Math.max(0, Math.round((run.finished - run.started) / 1000)) + " sec"
		: "";
}

/**
 * @param {import("../src/operator.ts").ActivityEntry} run One request.
 * @param {string} query Text from the search field.
 * @param {string} filter Outcome group selected by the operator.
 * @return {boolean} Whether to include the request in the current view.
 */
export function matchesActivity(run, query, filter) {
	const term = query.trim().toLowerCase();
	const group = isPending(run) ? "pending" : submissionOnly(run) ? "accepted" : run.state;
	return (
		(!filter || group === filter) &&
		[run.deviceName, run.mac, run.label, run.actor, feedback(run)].some((value) =>
			value.toLowerCase().includes(term),
		)
	);
}
