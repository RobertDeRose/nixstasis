import { afterEach, expect, it, vi } from "vite-plus/test";
import { fetchProfile } from "../dashboard/api.js";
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

it("uses only verified display claims and skips a redundant Access lookup", async () => {
	config.SCOPE_NAMES = { lab: "Engineering" };
	const get = vi.fn();
	vi.stubGlobal("fetch", get);
	for (const claims of [
		{ custom: { name: "  Ada Lovelace  ", admin: false, scope: "other" } },
		{ custom: { oidc_fields: { name: "Ada Lovelace" } } },
		{ name: "Ada Lovelace" },
	]) {
		const assertion = await signed(admin, undefined, undefined, claims);
		const response = await call(path, undefined, undefined, {
			"Cf-Access-Jwt-Assertion": assertion,
		});
		expect(await response.json()).toEqual({
			data: { email: admin, scope: "lab", fullName: "Ada Lovelace", scopeName: "Engineering" },
		});
	}
	const wrongAudience = await signed(admin, "invalid", undefined, {
		custom: { name: "Ada Lovelace" },
	});
	expect(
		(await call(path, undefined, undefined, { "Cf-Access-Jwt-Assertion": wrongAudience })).status,
	).toBe(401);
	expect(get).not.toHaveBeenCalled();
});

it("keeps the signed name when looking up a directory group", async () => {
	vi.stubGlobal("fetch", async () =>
		Response.json({
			email: admin,
			name: "Other",
			groups: [{ id: "lab", displayName: "Lab team" }],
		}),
	);
	const assertion = await signed(admin, undefined, undefined, { custom: { name: "Ada Lovelace" } });
	expect(
		await (await call(path, undefined, undefined, { "Cf-Access-Jwt-Assertion": assertion })).json(),
	).toMatchObject({ data: { fullName: "Ada Lovelace", scopeName: "Lab team" } });
});

it("isolates the synced profile and rejects unsafe names and images", async () => {
	vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
	const jpeg = "/9j/AAAA";
	await config.DB.prepare("INSERT INTO operator_profiles VALUES (?, ?, ?)")
		.bind(admin, "Synced Name", jpeg)
		.run();
	const own = await call(path, undefined, admin);
	expect(own.headers.get("cache-control")).toContain("no-store");
	expect(await own.json()).toEqual({
		data: {
			email: admin,
			scope: "lab",
			fullName: "Synced Name",
			avatarJpeg: jpeg,
			scopeName: null,
		},
	});
	expect(await (await call(path + "?email=" + admin, undefined, other)).json()).toEqual({
		data: { email: other, scope: "store", fullName: null, scopeName: null },
	});
	const signedName = await signed(admin, undefined, undefined, { custom: { name: "New Name" } });
	expect(
		await (
			await call(path, undefined, undefined, { "Cf-Access-Jwt-Assertion": signedName })
		).json(),
	).toMatchObject({ data: { fullName: "New Name", avatarJpeg: jpeg } });
	await config.DB.prepare("UPDATE operator_profiles SET display_name=?, avatar_jpeg=?")
		.bind(admin, "https://example.com/photo")
		.run();
	for (const name of [admin, "\u202eExample", "X".repeat(129), ["untrusted"]]) {
		const assertion = await signed(admin, undefined, undefined, { custom: { name } });
		expect(
			await (
				await call(path, undefined, undefined, { "Cf-Access-Jwt-Assertion": assertion })
			).json(),
		).toEqual({ data: { email: admin, scope: "lab", scopeName: null, fullName: null } });
	}
});

it("exposes only the signed Access issue time as a profile refresh signal", async () => {
	const issued = Math.floor(Date.now() / 1000);
	for (const iat of [issued, issued - 90, 0, -1, 1.5, undefined]) {
		const assertion = await signed(admin, undefined, undefined, {
			iat,
			custom: { name: "Test User" },
		});
		const result = await call("/api/operator/devices", undefined, undefined, {
			"Cf-Access-Jwt-Assertion": assertion,
			"X-Session-Issued-At": "9999999999",
		});
		const { data } = await result.json<{ data: Record<string, unknown> }>();
		expect(data.issuedAt).toBe(iat === issued || iat === issued - 90 ? iat : undefined);
		expect(data).not.toHaveProperty("fullName");
		expect(data).not.toHaveProperty("avatarJpeg");
		expect(data).not.toHaveProperty("custom");
	}
});

it("returns only the verified operator photo alongside automatic lookup settings", async () => {
	const directory = {
		tenantId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
		clientId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
	};
	config.ENTRA_PHOTOS = directory;
	config.SCOPE_NAMES = { lab: "Lab" };
	await config.DB.prepare("INSERT INTO operator_profiles VALUES (?, ?, ?)")
		.bind(admin, "Imported name", "/9j/AAAA")
		.run();
	const assertion = await signed(admin, undefined, undefined, { custom: { name: "Ada Lovelace" } });
	const profile = () =>
		call(path, undefined, undefined, { "Cf-Access-Jwt-Assertion": assertion }).then((r) =>
			r.json(),
		);
	const fields = { email: admin, scope: "lab", scopeName: "Lab", fullName: "Ada Lovelace" };
	const expected = { ...fields, entraPhotos: directory, avatarJpeg: "/9j/AAAA" };
	expect(await profile()).toEqual({ data: expected });
	vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
	const stranger = await call(path + "?email=" + admin, undefined, other);
	expect(await stranger.json()).toEqual({
		data: { email: other, scope: "store", fullName: null, scopeName: null, entraPhotos: directory },
	});
	const own = await call(path, undefined, admin);
	expect(own.headers.get("cache-control")).toContain("no-store");
	expect(await own.json()).toEqual({ data: { ...expected, fullName: null } });
	await config.DB.prepare("UPDATE operator_profiles SET avatar_jpeg='invalid'").run();
	expect(await profile()).toEqual({ data: { ...fields, entraPhotos: directory } });
	await config.DB.prepare("UPDATE operator_profiles SET avatar_jpeg='/9j/AAAA'").run();
	config.ENTRA_PHOTOS = { ...directory, tenantId: "not-a-tenant" };
	expect(await profile()).toEqual({ data: fields });
});

it("validates the saved avatar and Graph settings independently", async () => {
	const entraPhotos = {
		tenantId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
		clientId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
	};
	const data = {
		email: admin,
		scope: "lab",
		fullName: null,
		scopeName: null,
		avatarJpeg: "/9j/AAAA",
		entraPhotos,
	};
	const get = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ data }))
		.mockResolvedValueOnce(Response.json({ data: { ...data, avatarJpeg: "invalid" } }))
		.mockResolvedValueOnce(
			Response.json({ data: { ...data, entraPhotos: { ...entraPhotos, clientId: "invalid" } } }),
		);
	vi.stubGlobal("fetch", get);
	expect(await fetchProfile()).toEqual(data);
	expect(await fetchProfile()).toBeNull();
	expect(await fetchProfile()).toBeNull();
});
