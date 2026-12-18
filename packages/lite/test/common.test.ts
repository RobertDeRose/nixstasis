import { createExecutionContext } from "cloudflare:test";
import { it, expect, vi } from "vite-plus/test";
import { config, origin, registration } from "./fixtures.ts";
import { body } from "../src/common.ts";
import worker from "../src/index.ts";

it("accepts mixed-case JSON and returns safe API errors for invalid bodies", async () => {
	const request = (content: string, type = "application/json") =>
		new Request(origin + registration, {
			method: "POST",
			headers: { "content-type": type },
			body: content,
		});
	expect(await body(request("{}", "Application/JSON; charset=utf-8"))).toEqual({});
	for (const [req, status] of [
		[request("{}", "text/plain"), 415],
		[request("x".repeat(32769)), 413],
		[request("["), 400],
		[request("null"), 400],
		[request("[]"), 400],
	] as const) {
		const res = await worker.fetch(req, config, createExecutionContext());
		expect(res.status).toBe(status);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("cache-control")).toBe("no-store");
	}
});
it("cancels an oversized streamed body and releases its reader", async () => {
	const cancel = vi.fn();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(32769));
		},
		cancel,
	});
	const req = new Request(origin + registration, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: stream,
	});
	await expect(body(req)).rejects.toMatchObject({ status: 413 });
	expect(cancel).toHaveBeenCalledOnce();
	expect(req.body?.locked).toBe(false);
});
