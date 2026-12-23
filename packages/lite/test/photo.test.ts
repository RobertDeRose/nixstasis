import { afterEach, expect, it, vi } from "vite-plus/test";
import { loadPhoto } from "../dashboard/graph.js";
import type { Profile } from "../src/operator.ts";

const silent = vi.hoisted(() => vi.fn());
vi.mock("@azure/msal-browser", () => ({
	ProtocolMode: { OIDC: "oidc" },
	PublicClientApplication: class {
		async initialize() {}
		ssoSilent = silent;
	},
}));

afterEach(() => {
	vi.unstubAllGlobals();
	silent.mockReset();
});

const tenantId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const email = "operator@example.com";
const fallback = "/9j/AAAA";

function graphImage() {
	const bytes = Uint8Array.from(atob("/9j/BBBB"), (c) => c.charCodeAt(0));
	return new Response(bytes, { headers: { "content-type": "image/jpeg" } });
}

function setup(avatarJpeg?: string) {
	vi.stubGlobal("location", { origin: "https://example.com" });
	const profile: Profile = {
		email,
		scope: "lab",
		fullName: "Signed Name",
		scopeName: null,
		avatarJpeg,
		entraPhotos: { tenantId, clientId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" },
	};
	const button = { hidden: true, onclick: null };
	const display = vi.fn();
	const load = (current = () => true) =>
		loadPhoto(profile, button as Parameters<typeof loadPhoto>[1], current, display);
	return { profile, button, display, load };
}

it("offers interactive sign-in after silent failure only when there is no saved photo", async () => {
	silent.mockRejectedValue(new Error("interaction required"));
	const saved = setup(fallback);
	await saved.load();
	expect(saved.profile.avatarJpeg).toBe(fallback);
	expect(saved.button).toEqual({ hidden: true, onclick: null });
	const missing = setup();
	await missing.load();
	expect(silent).toHaveBeenCalledTimes(2);
	expect(missing.button.hidden).toBe(false);
	expect(missing.button.onclick).toBeTypeOf("function");
});

it("keeps a saved photo through missing Graph images and only replaces it with a valid one", async () => {
	const { profile, load } = setup(fallback);
	silent.mockResolvedValue({ tenantId, accessToken: "simulated" });
	const get = vi.fn();
	for (const photo of [new Response(null, { status: 404 }), graphImage()]) {
		get
			.mockResolvedValueOnce(Response.json({ mail: email, displayName: "Graph Name" }))
			.mockResolvedValueOnce(photo);
	}
	vi.stubGlobal("fetch", get);
	await load();
	expect(profile.avatarJpeg).toBe(fallback);
	await load();
	expect(profile.avatarJpeg).toBe("/9j/BBBB");
	expect(profile.fullName).toBe("Signed Name");
});

it("discards an asynchronous result when the operator changes", async () => {
	const { profile, load, display } = setup(fallback);
	silent.mockResolvedValue({ tenantId, accessToken: "simulated" });
	let active = true;
	vi.stubGlobal("fetch", async (url: string) => {
		if (!url.includes("photos")) return Response.json({ mail: email });
		active = false;
		return graphImage();
	});
	await load(() => active);
	expect(active).toBe(false);
	expect(profile.avatarJpeg).toBe(fallback);
	expect(display).not.toHaveBeenCalled();
});
