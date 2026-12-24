import { afterEach, expect, it, vi } from "vite-plus/test";
import { loadPhoto } from "../dashboard/graph.js";
import type { Profile } from "../src/operator.ts";
import { graphPhoto, savedPhoto as fallback } from "./avatars.js";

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
function graphImage(jpeg = graphPhoto) {
	const bytes = Uint8Array.from(atob(jpeg), (c) => c.charCodeAt(0));
	return new Response(bytes, { headers: { "content-type": "image/jpeg" } });
}

function setup(avatarJpeg?: string) {
	vi.stubGlobal("location", { origin: "https://example.com" });
	const decode = vi.fn(async (src: string) => {
		if (src !== "data:image/jpeg;base64," + graphPhoto) throw new Error("Invalid JPEG");
	});
	vi.stubGlobal(
		"Image",
		class {
			src = "";
			decode() {
				return decode(this.src);
			}
		},
	);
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
	return { profile, button, display, load, decode };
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
	const { profile, load, decode } = setup(fallback);
	silent.mockResolvedValue({ tenantId, accessToken: "simulated" });
	const get = vi.fn();
	for (const photo of [new Response(null, { status: 404 }), graphImage("/9j/BBBB"), graphImage()]) {
		get
			.mockResolvedValueOnce(Response.json({ mail: email, displayName: "Graph Name" }))
			.mockResolvedValueOnce(photo);
	}
	vi.stubGlobal("fetch", get);
	await load();
	expect(profile.avatarJpeg).toBe(fallback);
	await load();
	expect(profile.avatarJpeg).toBe(fallback);
	expect(decode).toHaveBeenCalledWith("data:image/jpeg;base64,/9j/BBBB");
	await load();
	expect(profile.avatarJpeg).toBe(graphPhoto);
	expect(profile.fullName).toBe("Signed Name");
});

it("discards a photo when the operator changes during decoding", async () => {
	const { profile, load, display, decode } = setup(fallback);
	silent.mockResolvedValue({ tenantId, accessToken: "simulated" });
	let active = true;
	vi.stubGlobal("fetch", async (url: string) =>
		url.includes("photos") ? graphImage() : Response.json({ mail: email }),
	);
	decode.mockImplementationOnce(async () => {
		active = false;
	});
	await load(() => active);
	expect(active).toBe(false);
	expect(profile.avatarJpeg).toBe(fallback);
	expect(display).not.toHaveBeenCalled();
});
