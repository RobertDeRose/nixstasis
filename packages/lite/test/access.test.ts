import { afterEach, expect, it, vi } from "vite-plus/test";
import { accessReady, webPath } from "../src/access.ts";

const id = "0d3823fd-b83d-4153-a320-53c244ac2308";
const env = { TUNNEL_ZONE: "example.org", ACCESS_TEAM: "lab", LEASE_PREFIX: "acme-fleet-" };
const lease = {
	kind: "web",
	id,
	hostname: "web-" + id + ".example.org",
	aud: "a".repeat(64),
	provisioned: 0,
} as const;
const path = "/cockpit/device-configuration";
const team = "https://lab.cloudflareaccess.com";
const login = team + "/cdn-cgi/access/login/" + lease.hostname;
const params = new URLSearchParams({ kid: lease.aud, redirect_url: path });
const target = login + "?" + params.toString();
const app = env.LEASE_PREFIX + id;

function html(body: string, status = 200) {
	return new Response(body, { status, headers: { "Content-Type": "text/html; charset=UTF-8" } });
}

afterEach(() => {
	vi.unstubAllGlobals();
});

it("uses only a configured absolute path for the selected device", () => {
	expect(webPath({ [id]: path }, id)).toBe(path);
	expect(webPath({ [id]: path }, "other")).toBe("/");
	expect(webPath({ [id]: "/app/ui.v1/" }, id)).toBe("/app/ui.v1/");
	for (const value of [
		"",
		"x",
		"https://other",
		"//other",
		"/x//y",
		"/..",
		"/x/./y",
		"/%2e",
		"/x?y",
		"/x#y",
		"/x\\y",
		"/x\n",
		"/x y",
		"/" + "x".repeat(1024),
	]) {
		expect(webPath({ [id]: value }, id)).toBeNull();
	}
});

it("checks the signed-out redirect and exact Access application without any credentials", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.redirect(target, 302))
		.mockResolvedValueOnce(html("<title>Sign in</title>" + app));
	vi.stubGlobal("fetch", request);
	expect(await accessReady(env, lease, path)).toBe(true);
	expect(request.mock.calls.map(([url]) => (url instanceof URL ? url.href : url))).toEqual([
		"https://" + lease.hostname + path,
		target,
	]);
	for (const [, opts] of request.mock.calls) {
		expect(opts?.redirect).toBe("manual");
		expect(opts?.headers).toEqual({ Accept: "text/html" });
		expect(opts?.signal).toBeDefined();
	}
});

it("leaves a new hostname alone until public DNS has it", async () => {
	const request = vi.fn<typeof fetch>().mockResolvedValue(html("", 530));
	vi.stubGlobal("fetch", request);
	const clock = vi.spyOn(Date, "now").mockReturnValue(9_999);
	try {
		expect(await accessReady(env, lease, path)).toBe(false);
		expect(request).not.toHaveBeenCalled();
		clock.mockReturnValue(10_000);
		expect(await accessReady(env, lease, path)).toBe(false);
		expect(request).toHaveBeenCalledOnce();
	} finally {
		clock.mockRestore();
	}
});

it("does not fetch an unexpected host or follow unrelated redirects", async () => {
	const request = vi.fn<typeof fetch>();
	vi.stubGlobal("fetch", request);
	expect(await accessReady(env, { ...lease, hostname: "other.example.org" }, path)).toBe(false);
	expect(await accessReady(env, lease, "@elsewhere.example/")).toBe(false);
	expect(request).not.toHaveBeenCalled();
	for (const url of [
		target.replace(team, team + ".invalid"),
		target.replace("https:", "http:"),
		target.replace(lease.hostname, "wrong.example.org"),
		target.replace(lease.aud, "b".repeat(64)),
		target.replace("redirect_url", "different"),
		target.replace("/login/", "/other/"),
		target + "&kid=" + lease.aud,
		target + "&redirect_url=/",
	]) {
		request.mockReset().mockResolvedValueOnce(Response.redirect(url, 302));
		expect(await accessReady(env, lease, path)).toBe(false);
		expect(request).toHaveBeenCalledTimes(1);
	}
});

it("hides routes through failed propagation and never follows an identity provider redirect", async () => {
	const request = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("DNS pending"));
	vi.stubGlobal("fetch", request);
	expect(await accessReady(env, lease, path)).toBe(false);
	for (const response of [
		html("Unable to find your Access application!"),
		html(env.LEASE_PREFIX + "other"),
		html(app, 503),
		new Response(app),
		Response.redirect("https://idp.example.org/", 302),
		html("x".repeat(128 * 1024) + app),
	]) {
		request
			.mockReset()
			.mockResolvedValueOnce(Response.redirect(target, 302))
			.mockResolvedValueOnce(response);
		expect(await accessReady(env, lease, path)).toBe(false);
		expect(request).toHaveBeenCalledTimes(2);
	}
});
