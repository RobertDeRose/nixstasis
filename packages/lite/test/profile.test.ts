import { afterEach, expect, it, vi } from "vite-plus/test";
import { admin, call, config, other, signed } from "./fixtures.ts";

const path = "/api/operator/profile";
afterEach(() => vi.unstubAllGlobals());

it("reads only the current user's name and matching scope after Access verification", async () => {
	const get = vi.fn().mockResolvedValue(
		Response.json({
			email: admin.toUpperCase(),
			name: "  Ada Lovelace  ",
			groups: [
				{ id: "other", name: "Unrelated" },
				{ id: "lab", name: "Lab team" },
			],
			extra: "private",
		}),
	);
	vi.stubGlobal("fetch", get);
	expect((await call(path)).status).toBe(401);
	expect((await call(path, undefined, "unknown@example.com")).status).toBe(403);
	expect(get).not.toHaveBeenCalled();
	const assertion = await signed(admin);
	const result = await call(path, undefined, undefined, { "Cf-Access-Jwt-Assertion": assertion });
	expect(get).toHaveBeenCalledWith(
		"https://testing.cloudflareaccess.com/cdn-cgi/access/get-identity",
		expect.objectContaining({
			headers: { cookie: "CF_Authorization=" + assertion },
			redirect: "error",
		}),
	);
	expect(await result.json()).toEqual({
		data: { email: admin, scope: "lab", fullName: "Ada Lovelace", scopeName: "Lab team" },
	});
	expect(result.headers.get("cache-control")).toContain("no-store");
});

it("supports a directory alias or a configured display name without changing scope", async () => {
	vi.stubGlobal("fetch", async () =>
		Response.json({
			email: admin,
			name: admin,
			oidc_fields: { name: "Jane Doe" },
			groups: [{ mailNickname: "LAB", displayName: "Laboratory" }],
		}),
	);
	expect(await (await call(path, undefined, admin)).json()).toMatchObject({
		data: { fullName: "Jane Doe", scopeName: "Laboratory", scope: "lab" },
	});
	config.SCOPE_NAMES = { lab: "Engineering" };
	expect(await (await call(path, undefined, admin)).json()).toMatchObject({
		data: { scopeName: "Engineering", scope: "lab" },
	});
});

it("keeps the verified account on missing, malformed, mismatched or unavailable profiles", async () => {
	const get = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({ email: other, name: "Another user", groups: [{ id: "lab", name: "Other" }] }),
		)
		.mockResolvedValueOnce(
			Response.json({ email: admin, name: " ", groups: [{ name: "Another department" }] }),
		)
		.mockResolvedValueOnce(Response.json({ email: admin, name: admin }))
		.mockResolvedValueOnce(new Response("no profile", { status: 503 }))
		.mockResolvedValueOnce(new Response("invalid json"))
		.mockRejectedValueOnce(new Error("unavailable"));
	vi.stubGlobal("fetch", get);
	for (let i = 0; i < 6; i++) {
		expect(await (await call(path, undefined, admin)).json()).toEqual({
			data: { email: admin, scope: "lab", fullName: null, scopeName: null },
		});
	}
});
